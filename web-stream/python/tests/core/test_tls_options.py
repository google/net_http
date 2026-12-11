"""TLS client authentication, default-trust loading, and cleanup contracts."""

import asyncio
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from web_stream import connect, serve, WebStreamServer


CERTS = Path(__file__).resolve().parents[3] / "cpp" / "certs"
SERVER = dict(tls=True, cert_file=str(CERTS / "server.crt"),
              key_file=str(CERTS / "server.key"))
CLIENT_CERT = dict(cert_file=str(CERTS / "client.crt"),
                   key_file=str(CERTS / "client.key"))


async def greet(conn):
    await conn.send("verified")


class TestTLSOptions(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.untrusted_certificate = Path(cls.temp.name) / "untrusted-client.pem"
        subprocess.run([
            "openssl", "req", "-new", "-x509", "-key", str(CERTS / "client.key"),
            "-subj", "/CN=untrusted-client", "-days", "1",
            "-out", str(cls.untrusted_certificate),
        ], check=True, capture_output=True)

    async def test_explicit_mtls_rejects_missing_and_untrusted_certificates(self):
        async with serve(greet, "127.0.0.1", 0, require_client_cert=True,
                         ca_file=str(CERTS / "ca.crt"), **SERVER) as server:
            self.assertTrue(server.require_client_cert)
            uri = f"webstreams://127.0.0.1:{server.port}"
            # The server's identity is verified in every case. Only client identity varies.
            for identity in ({}, dict(cert_file=str(self.untrusted_certificate),
                                      key_file=str(CERTS / "client.key"))):
                with self.subTest(identity=bool(identity)), self.assertRaises(ConnectionError):
                    async with connect(uri, ca_file=str(CERTS / "ca.crt"), **identity):
                        self.fail("mTLS accepted an absent or unsuitable client certificate")
            async with connect(uri, ca_file=str(CERTS / "ca.crt"), **CLIENT_CERT) as client:
                self.assertEqual(await asyncio.wait_for(client.recv(), 2), "verified")

    async def test_normal_tls_server_needs_no_client_ca_or_certificate(self):
        async with serve(greet, "127.0.0.1", 0, **SERVER) as server:
            self.assertFalse(server.require_client_cert)
            async with connect(f"webstreams://127.0.0.1:{server.port}",
                               ca_file=str(CERTS / "ca.crt")) as client:
                self.assertEqual(await asyncio.wait_for(client.recv(), 2), "verified")

    async def test_server_ca_file_does_not_implicitly_enable_mtls(self):
        async with serve(greet, "127.0.0.1", 0, ca_file=str(CERTS / "ca.crt"), **SERVER) as server:
            self.assertFalse(server.require_client_cert)
            async with connect(f"webstreams://127.0.0.1:{server.port}",
                               ca_file=str(CERTS / "ca.crt")) as client:
                self.assertEqual(await asyncio.wait_for(client.recv(), 2), "verified")

    async def test_plain_and_explicit_ca_do_not_load_default_roots(self):
        with patch("web_stream.client._default_trust", side_effect=AssertionError("unexpected defaults")):
            async with serve(greet, "127.0.0.1", 0) as server:
                async with connect(f"webstream://127.0.0.1:{server.port}") as client:
                    self.assertEqual(await asyncio.wait_for(client.recv(), 2), "verified")
            async with serve(greet, "127.0.0.1", 0, require_client_cert=False, **SERVER) as server:
                async with connect(f"webstreams://127.0.0.1:{server.port}",
                                   ca_file=str(CERTS / "ca.crt")) as client:
                    self.assertEqual(await asyncio.wait_for(client.recv(), 2), "verified")

    async def test_default_root_load_failure_has_no_native_client(self):
        connector = connect("webstreams://127.0.0.1:1")
        with patch("web_stream.client._default_trust", side_effect=ssl.SSLError("CA load failed")):
            with self.assertRaisesRegex(ssl.SSLError, "CA load failed"):
                await connector
        self.assertIsNone(connector.conn._runtime)
        self.assertTrue(connector.conn._released)

    async def test_default_root_load_is_cancellable_and_inside_open_timeout(self):
        for timeout in (False, True):
            entered = asyncio.Event()
            release, finished = threading.Event(), threading.Event()
            loop = asyncio.get_running_loop()

            def load():
                loop.call_soon_threadsafe(entered.set)
                try:
                    if not release.wait(5):
                        raise RuntimeError("test did not release default-root loader")
                    return (), ""
                finally:
                    finished.set()

            connector = connect("webstreams://127.0.0.1:1", open_timeout=0.1 if timeout else 5)
            with patch("web_stream.client._default_trust", side_effect=load):
                task = asyncio.create_task(connector.__aenter__())
                try:
                    await asyncio.wait_for(entered.wait(), 2)
                    if not timeout:
                        task.cancel()
                    with self.assertRaises(asyncio.TimeoutError if timeout else asyncio.CancelledError):
                        await asyncio.wait_for(task, 2)
                    self.assertIsNone(connector.conn._runtime)
                    self.assertTrue(connector.conn._released)
                finally:
                    release.set()
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    self.assertTrue(await asyncio.to_thread(finished.wait, 2))

    def test_client_certificate_option_requires_bool(self):
        for value in (None, 0, 1, "false"):
            with self.subTest(value=value), self.assertRaises(TypeError):
                WebStreamServer(0, require_client_cert=value)
