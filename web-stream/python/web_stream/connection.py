"""Shared asyncio message, flow-control, and connection lifecycle contracts."""

import asyncio
from collections.abc import AsyncIterable, Iterable, Mapping
from dataclasses import dataclass
from typing import AsyncIterator, Optional, Union

from .runtime import WebStreamError, finish_cleanup, release_runtime, resolve_limits
from .exceptions import (
    ConnectionClosed, ConnectionClosedOK, ConnectionClosedError, ConcurrencyError,
)

WEB_STREAM_OPCODE_TEXT = 1
WEB_STREAM_OPCODE_BINARY = 2
WEB_STREAM_OPCODE_METADATA = 3


@dataclass(frozen=True)
class Message:
    """Immutable opcode and raw payload; metadata remains distinct from binary."""

    opcode: int
    data: bytes


class Connection:
    """Track receive termination, outbound EOF, and transport cleanup separately."""

    def _initialize(self, runtime=None, identifier=None, path="/", limits=None,
                    close_timeout=5.0):
        if close_timeout is not None and close_timeout <= 0:
            raise ValueError("close_timeout must be positive")
        self._loop = asyncio.get_running_loop()
        self._runtime = runtime
        self._identifier = identifier
        self._owned_runtime = False
        self.path = path or "/"
        self.request_headers = []
        self.http_version = "1.1"
        self.limits = resolve_limits(limits)
        self.close_timeout = close_timeout
        self._recv_queue = asyncio.Queue()
        self._transport_failed = False
        # A terminal receive reason does not prevent a final outbound response.
        self._recv_terminal = None
        # Set when the EOF operation starts, before its output has drained.
        self._send_eof_started = False
        self._send_eof_task = None
        self._released = False
        self._closing = False
        self._close_task = None
        self._release_task = None
        self._transport_closed = self._loop.create_future()
        self._write_lock = asyncio.Lock()
        self._writes = set()
        self._receiving = False

    def _check_loop(self):
        if asyncio.get_running_loop() is not self._loop:
            raise RuntimeError("Connection must be used from its owning asyncio loop")

    def _feed_message(self, opcode, data):
        if self._recv_terminal is None:
            self._recv_queue.put_nowait(Message(opcode, data))

    def _terminate_recv(self, error):
        """End message delivery once, retaining buffered messages and the first reason."""
        if self._recv_terminal is not None:
            return
        if not isinstance(error, ConnectionClosed):
            if isinstance(error, ConnectionAbortedError):
                error = ConnectionClosedOK(*error.args)
            else:
                error = ConnectionClosedError(
                    getattr(error, "code", "transport"),
                    getattr(error, "detail", str(error)))
        self._recv_terminal = (type(error), error.args)
        self._recv_queue.put_nowait(None)

    def _mark_transport_closed(self):
        """Record completed teardown without changing receive or send EOF state."""
        if not self._transport_closed.done():
            self._transport_closed.set_result(None)

    def _runtime_stopped(self):
        self._transport_failed = True
        self._terminate_recv(WebStreamError("runtime", "Runtime stopped"))
        self._mark_transport_closed()

    def _ensure_open(self):
        self._check_loop()
        if self._transport_failed or self._closing or self._released or self._identifier is None:
            self._raise_closed()
        if self._send_eof_started:
            raise ConnectionClosedOK("Outbound EOF already sent")

    def _raise_closed(self):
        if self._recv_terminal is not None:
            error_type, args = self._recv_terminal
            raise error_type(*args)
        if self._transport_failed:
            raise ConnectionClosedError("transport", "Connection is closed")
        raise ConnectionClosedOK("Connection is closed or not open")

    def _write_task(self, coroutine):
        task = self._loop.create_task(coroutine)
        self._writes.add(task)

        def completed(task):
            self._writes.discard(task)
            if not task.cancelled():
                task.exception()  # Observe failures if its caller was cancelled.
        task.add_done_callback(completed)
        return task

    async def _send(self, opcode, data):
        self._ensure_open()
        send_limit = self.limits.send_limit
        if send_limit is not None and len(data) > send_limit:
            raise ValueError("Message exceeds max_message_size")
        send = self._send_serialized(opcode, data)
        if self._writes:
            # Earlier writes (including drain and EOF) may be scheduled but
            # not yet waiting on the lock. Queue behind them in loop order.
            await self._write_task(send)
        else:
            await send

    async def _send_serialized(self, opcode, data):
        # Cancelling while acquiring the lock drops the send. Once submitted,
        # only the native result may release the lock, even on cancellation.
        await self._write_lock.acquire()
        operation = None
        try:
            if self._transport_failed or self._released or self._send_eof_started:
                self._raise_closed()
            operation = self._runtime._request("operation", self._identifier, opcode, data)
            self._writes.add(operation)
            await asyncio.shield(operation)
        except WebStreamError as error:
            if error.code == "limit":
                raise
            self._terminate_recv(error)
            self._raise_closed()
        finally:
            if operation is None:
                self._write_lock.release()
            elif operation.done():
                self._finish_send(operation)
            else:
                operation.add_done_callback(self._finish_send)

    def _finish_send(self, operation):
        self._writes.discard(operation)
        self._write_lock.release()
        # Cancellation can race an already delivered failure. The waiter may
        # never see it, but receivers must still observe the terminal error.
        if not operation.cancelled():
            error = operation.exception()
            if isinstance(error, WebStreamError) and error.code != "limit":
                self._terminate_recv(error)

    async def send_text(self, text: str) -> None:
        """Send one UTF-8 text message; completion is not peer acknowledgement."""
        if not isinstance(text, str):
            raise TypeError("send_text expects str")
        await self._send(WEB_STREAM_OPCODE_TEXT, text.encode("utf-8"))

    async def send_binary(self, data: Union[bytes, bytearray, memoryview]) -> None:
        """Send one bytes-like binary message using connection flow control."""
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("send_binary expects bytes-like data")
        await self._send(WEB_STREAM_OPCODE_BINARY, bytes(data))

    async def send_metadata(self, data: Union[bytes, bytearray, memoryview]) -> None:
        """Send bytes-like metadata; use recv_message() to preserve its opcode."""
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("send_metadata expects bytes-like data")
        await self._send(WEB_STREAM_OPCODE_METADATA, bytes(data))

    async def send(self, data: object, *, text: Optional[bool] = None) -> None:
        """Send text/bytes, or collect same-kind iterable parts into one message.

        str selects text; bytes-like data selects binary. text overrides the
        opcode, with UTF-8 validation for text. Empty iterables send nothing;
        mappings and mixed text/binary parts raise TypeError. Iterable input is
        fully buffered before submission, not streamed incrementally.

        Sends serialize. Cancelling before native submission drops the send;
        after submission bytes may still be sent. Completion follows output
        watermarks, not peer receipt. See docs/asyncio-api.md for limits and
        cancellation; use drain() to wait for zero native output.
        """
        def encode(item):
            if isinstance(item, str):
                return True, item.encode("utf-8")
            if isinstance(item, (bytes, bytearray, memoryview)):
                return False, bytes(item)
            raise TypeError("send expects str, bytes-like data, or an iterable of them")

        if isinstance(data, (str, bytes, bytearray, memoryview)):
            is_text, payload = encode(data)
        else:
            if isinstance(data, Mapping) or not isinstance(data, (Iterable, AsyncIterable)):
                raise TypeError("send expects str, bytes-like data, or an iterable of them")
            parts = []
            is_text = None
            size = 0

            def append(item):
                nonlocal is_text, size
                kind, part = encode(item)
                if is_text is not None and kind != is_text:
                    raise TypeError("All message parts must have the same type")
                is_text = kind
                size += len(part)
                limit = self.limits.send_limit
                if limit is not None and size > limit:
                    raise ValueError("Message exceeds max_message_size")
                parts.append(part)

            if isinstance(data, AsyncIterable):
                async for item in data:
                    append(item)
            else:
                for item in data:
                    append(item)
            if is_text is None:
                return
            payload = b"".join(parts)
        opcode = (WEB_STREAM_OPCODE_TEXT if (is_text if text is None else text)
                  else WEB_STREAM_OPCODE_BINARY)
        if opcode == WEB_STREAM_OPCODE_TEXT:
            payload.decode("utf-8")
        await self._send(opcode, payload)

    async def recv_message(self) -> Message:
        """Receive Message(opcode, bytes), retaining metadata identity.

        Only one receive may wait; another raises ConcurrencyError. Cancelling
        a waiting receive consumes nothing. Queued messages precede the first
        terminal error, which persists after cleanup. See docs/asyncio-api.md.
        """
        self._check_loop()
        if self._receiving:
            raise ConcurrencyError("Another coroutine is already receiving")
        self._receiving = True
        try:
            message = await self._recv_queue.get()
        finally:
            self._receiving = False
        if message is None:
            self._recv_queue.put_nowait(None)
            error_type, args = self._recv_terminal
            raise error_type(*args)
        if self._runtime is not None and not self._released:
            try:
                self._runtime._native.consume(self._identifier, len(message.data) + 64)
            except (RuntimeError, AttributeError):
                pass  # Buffered messages remain readable after native shutdown.
        return message

    async def recv(self, decode: Optional[bool] = None) -> Union[str, bytes]:
        """Receive str for text, bytes for binary/metadata; discard the opcode.

        decode=True forces UTF-8 decoding; False returns bytes for any opcode.
        Invalid UTF-8 raises UnicodeDecodeError after consuming that message.
        Shares recv_message()'s concurrency, cancellation, and EOF behavior.
        """
        message = await self.recv_message()
        if decode is None:
            decode = message.opcode == WEB_STREAM_OPCODE_TEXT
        return message.data.decode("utf-8") if decode else message.data

    async def _flush(self, eof):
        async with self._write_lock:
            if self._runtime is None or self._identifier is None:
                raise RuntimeError("Connection is not open")
            if self._transport_failed or self._released:
                if self._recv_terminal is not None:
                    error_type, args = self._recv_terminal
                    raise error_type(*args)
                raise RuntimeError("Connection is closed")
            if eof:
                if self._send_eof_started:
                    return
                self._send_eof_started = True
            await self._runtime._request("operation", self._identifier,
                                         -1 if eof else 0, b"")

    async def write_eof(self) -> None:
        """Flush outbound EOF, retaining receiving; repeated calls share a task.

        No built-in timeout. Cancelling a waiter does not cancel the flush.
        Use close() afterwards to release resources. See docs/asyncio-api.md.
        """
        self._check_loop()
        if self._send_eof_task is None:
            self._send_eof_task = self._write_task(self._flush(True))
        await asyncio.shield(self._send_eof_task)

    async def drain(self) -> None:
        """Wait for zero native output after preceding writes, not peer receipt.

        No built-in timeout; cancelling the waiter does not cancel the drain.
        """
        self._check_loop()
        await asyncio.shield(self._write_task(self._flush(False)))

    async def wait_closed(self) -> None:
        """Wait for native teardown without initiating close; EOF alone may wait.

        Cancellation stops this wait without cancelling transport teardown.
        """
        self._check_loop()
        await asyncio.shield(self._transport_closed)

    async def close(self) -> None:
        """Flush EOF within close_timeout, then release native resources.

        Cleanup finishes despite caller cancellation; flush failure or timeout
        is reported after release. Buffered receive messages remain readable.
        Repeated calls join the same close task. See docs/asyncio-api.md.
        """
        self._check_loop()
        if self._close_task is None:
            self._closing = True
            self._close_task = self._loop.create_task(self._close())
        await finish_cleanup(self._close_task)

    async def _close(self):
        failure = None
        try:
            if self._runtime is not None and self._identifier is not None and not self._transport_failed:
                try:
                    await asyncio.wait_for(self.write_eof(), self.close_timeout)
                except ConnectionAbortedError:
                    pass  # Peer EOF raced with a successfully flushed local EOF.
                except (ConnectionError, RuntimeError, asyncio.TimeoutError) as error:
                    if not isinstance(error, WebStreamError) or error.code != "closed":
                        failure = error
        finally:
            self._terminate_recv(ConnectionAbortedError("Connection closed locally"))
            await self._release()
        if failure is not None:
            raise failure

    async def _release(self):
        if self._release_task is None:
            self._release_task = self._loop.create_task(self._release_impl())
        await asyncio.shield(self._release_task)

    async def _release_impl(self):
        # Block native operations as soon as release starts, before it completes.
        self._released = True
        runtime = self._runtime
        if runtime is None:
            self._mark_transport_closed()
            return
        try:
            if self._identifier is not None:
                try:
                    await runtime._request("release", self._identifier)
                except WebStreamError as error:
                    if error.code != "runtime":
                        raise
                finally:
                    runtime._objects.pop(self._identifier, None)
            if self._writes:
                await asyncio.gather(*list(self._writes), return_exceptions=True)
        finally:
            await release_runtime(runtime, self._owned_runtime)
            self._owned_runtime = False
            self._mark_transport_closed()

    async def abort(self) -> None:
        """Release without flushing pending output; finish despite cancellation.

        Buffered receives still precede the first terminal error.
        """
        self._check_loop()
        self._closing = True
        self._terminate_recv(ConnectionAbortedError("Connection aborted locally"))
        await finish_cleanup(self._loop.create_task(self._release()))

    async def _close_from_runtime(self, caller):
        await self.close()

    async def __aiter__(self) -> AsyncIterator[Union[str, bytes]]:
        try:
            while True:
                yield await self.recv()
        except ConnectionAbortedError:
            return
