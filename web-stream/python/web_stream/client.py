import asyncio
import os
import random
import re
import ssl
from collections.abc import Mapping
from urllib.parse import urlparse
from typing import Optional

from .connection import (
    Connection, WEB_STREAM_OPCODE_TEXT, WEB_STREAM_OPCODE_BINARY,
    WEB_STREAM_OPCODE_METADATA,
)
from .runtime import (
    Limits, Runtime, WebStreamError, _UNSET, acquire_runtime, finish_cleanup,
    resolve_limits, validate_http_version,
)


def _normalize_headers(headers):
    """Copy and validate application headers before allocating a Runtime."""
    if headers is None:
        return ()
    if hasattr(headers, "raw_items"):
        headers = headers.raw_items()
    elif isinstance(headers, Mapping):
        headers = headers.items()
    fields = []
    reserved = {"host", "content-type", "content-length", "transfer-encoding",
                "content-encoding", "connection", "upgrade", "keep-alive",
                "proxy-connection", "te", "trailer", "expect", "web-stream-extensions"}
    for name, value in headers:
        if not isinstance(name, str) or not isinstance(value, str):
            raise TypeError("additional_headers names and values must be str")
        if re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name) is None:
            raise ValueError("Invalid HTTP header name")
        if any((ord(c) < 32 and c != "\t") or ord(c) == 127 for c in value):
            raise ValueError("Invalid HTTP header value")
        name = name.lower()
        if name in reserved:
            raise ValueError(f"HTTP header {name!r} is managed by web-stream")
        fields.append((name.encode("ascii"), value.encode("latin-1")))
    return tuple(fields)


def _default_trust():
    """Load Python's platform CA roots; hashed directories remain lazy."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs(ssl.Purpose.SERVER_AUTH)
    roots = tuple(context.get_ca_certs(binary_form=True))
    paths = ssl.get_default_verify_paths()
    # Keep raw paths too: SSL_CERT_DIR may be a list of hashed directories,
    # which get_default_verify_paths().capath reports as None.
    directory = os.environ.get(paths.openssl_capath_env, paths.openssl_capath) or ""
    return roots, directory


class WebStreamConnection(Connection):
    """Client connection; prefer ``async with web_stream.connect(uri)``.

    Direct construction requires a running asyncio loop. Await connect() once
    and close in finally. Public options are documented in docs/asyncio-api.md.
    """

    def __init__(self, host, port, tls, ca_file="", cert_file="", key_file="",
                 path="/", *, runtime=None, limits=None, close_timeout=5.0,
                 open_timeout=10.0, max_size=_UNSET, max_queue=_UNSET,
                 write_limit=_UNSET, http_version="1.1", additional_headers=None):
        if open_timeout is not None and open_timeout <= 0:
            raise ValueError("open_timeout must be positive or None")
        h2 = validate_http_version(http_version, tls)
        self._additional_headers = _normalize_headers(additional_headers)
        self.open_timeout = open_timeout
        self._initialize(path=path, limits=resolve_limits(
            limits, max_size=max_size, max_queue=max_queue, write_limit=write_limit),
            close_timeout=close_timeout)
        self._requested_runtime = runtime
        self.http_version = http_version
        self._options = (host, port, tls, ca_file, cert_file, key_file, self.path, h2)
        self._connect_started = False

    async def connect(self) -> "WebStreamConnection":
        """Open once, returning self; failed/cancelled opens finish cleanup."""
        self._check_loop()
        if self._connect_started or self._closing or self._released:
            raise RuntimeError("Connection can only be opened once")
        self._connect_started = True
        try:
            await asyncio.wait_for(self._open(), self.open_timeout)
        except BaseException:
            await finish_cleanup(self._loop.create_task(self.abort()), propagate_cancel=False)
            raise
        return self

    async def _open(self):
        # Load files/platform stores off-loop, within open_timeout, and before
        # creating a native client. Explicit CA files replace default trust.
        default_trust = ()
        if self._options[2] and not self._options[3]:
            default_trust = await asyncio.to_thread(_default_trust)
        self._runtime, self._owned_runtime = await acquire_runtime(self._requested_runtime)
        self._identifier = next(self._runtime._ids)
        self._runtime._objects[self._identifier] = self
        await self._runtime._request(
            "connect", self._identifier, *self._options, self.limits._native(),
            self._additional_headers, default_trust)


def process_exception(error):
    """Retry connection-stage failures; propagate application/configuration errors."""
    if isinstance(error, (OSError, asyncio.TimeoutError)):
        if not isinstance(error, WebStreamError) or error.code == "connect":
            return None
    return error


def backoff():
    """Yield retry delays with initial jitter and a sixty-second cap."""
    yield random.uniform(0, 5)
    delay = 3.0
    while True:
        yield delay
        delay = min(delay * 1.6, 60.0)


class _ConnectContextManager:
    def __init__(self, uri, ca_file="", cert_file="", key_file="", *,
                 process_exception=process_exception, reconnect_delays=backoff,
                 additional_headers=None, **options):
        parsed = urlparse(uri)
        if parsed.scheme not in ("webstream", "webstreams", "http", "https"):
            raise ValueError("Unsupported web-stream URI scheme")
        if not parsed.hostname or parsed.username is not None or parsed.fragment:
            raise ValueError("URI must have a host, without userinfo or fragment")
        tls = parsed.scheme in ("webstreams", "https")
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query
        self._options = (parsed.hostname, parsed.port or (443 if tls else 80),
                         tls, ca_file, cert_file, key_file, path)
        self._keywords = options
        # Snapshot iterators and mutable mappings once, including across retries.
        self._headers = _normalize_headers(additional_headers)
        self.conn = None
        self.process_exception = process_exception
        self.reconnect_delays = reconnect_delays

    def __await__(self):
        return self._connect().__await__()

    async def _connect(self):
        if self.conn is not None and not self.conn._released:
            raise RuntimeError("This connector already has an active connection")
        self.conn = WebStreamConnection(*self._options, **self._keywords)
        self.conn._additional_headers = self._headers
        return await self.conn.connect()

    async def __aenter__(self):
        return await self

    async def __aexit__(self, *_):
        await self.conn.close()

    async def __aiter__(self):
        delays = None
        while True:
            try:
                conn = await self
            except Exception as error:
                fatal = self.process_exception(error)
                if fatal is not None:
                    if fatal is error:
                        raise
                    raise fatal from error
                if delays is None:
                    delays = iter(self.reconnect_delays())
                await asyncio.sleep(next(delays))
                continue
            delays = None
            try:
                yield conn
            finally:
                await conn.close()


def connect(uri: str, ca_file: str = "", cert_file: str = "", key_file: str = "", *,
            runtime: Optional[Runtime] = None, limits: Optional[Limits] = None,
            close_timeout: Optional[float] = 5.0, open_timeout: Optional[float] = 10.0,
            max_size=_UNSET, max_queue=_UNSET, write_limit=_UNSET,
            process_exception=process_exception, reconnect_delays=backoff,
            http_version="1.1", additional_headers=None) -> _ConnectContextManager:
    """Create an awaitable, async context manager, or retrying async iterator.

    Prefer ``async with connect(uri) as conn`` for automatic close. Direct await
    transfers cleanup to the caller. Retry iteration handles opening failures;
    application errors in its body need an application decision. Explicitly
    close its async generator when exiting iteration early.

    URI schemes webstream/http select plain transport; webstreams/https select
    TLS. http_version="2" selects plaintext HTTP/2 prior knowledge (h2c);
    "1.1" is the default. The peer must speak web-stream. An empty ca_file uses
    Python's default CA trust; supply ca_file for a private CA and cert_file/key_file
    for mutual TLS. runtime=None shares a default worker per asyncio loop.
    additional_headers accepts a string mapping or iterable of pairs; fields
    are validated and copied now, preserving duplicates across reconnects.

    Use either limits=Limits(...) or individual max_size/max_queue/write_limit
    options: supplying any individual option selects different queue/write
    defaults and removes the outgoing size cap. See docs/asyncio-api.md for
    defaults, retry hooks, TLS, deadlines, cancellation, and resource ownership.
    """
    resolved = resolve_limits(
        limits, max_size=max_size, max_queue=max_queue, write_limit=write_limit)
    return _ConnectContextManager(
        uri, ca_file, cert_file, key_file, runtime=runtime,
        limits=resolved, close_timeout=close_timeout, open_timeout=open_timeout,
        http_version=http_version, additional_headers=additional_headers,
        process_exception=process_exception, reconnect_delays=reconnect_delays)
