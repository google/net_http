"""Application request headers survive native transports without losing fields."""

import asyncio
from pathlib import Path
import unittest

from web_stream import connect, serve
from web_stream.client import WebStreamConnection


CERTS = Path(__file__).resolve().parents[3] / "cpp" / "certs"


class TestHeaders(unittest.IsolatedAsyncioTestCase):
    async def test_headers_over_http1_tls_and_h2c(self):
        for version, tls in (("1.1", False), ("1.1", True), ("2", False)):
            with self.subTest(version=version, tls=tls):
                received = []

                async def handler(conn):
                    received.extend(conn.request_headers)
                    await conn.send("ready")

                server_tls = dict(require_client_cert=True, ca_file=str(CERTS / "ca.crt"),
                                  cert_file=str(CERTS / "server.crt"),
                                  key_file=str(CERTS / "server.key")) if tls else {}
                client_tls = dict(ca_file=str(CERTS / "ca.crt"),
                                  cert_file=str(CERTS / "client.crt"),
                                  key_file=str(CERTS / "client.key")) if tls else {}
                fields = [("Authorization", "Bearer trial"), ("Cookie", "session=trial"),
                          ("X-Repeat", "one"), ("x-repeat", "two"),
                          ("X-Latin", "caf\xe9"), ("X-Empty", "")]
                async with serve(handler, "127.0.0.1", 0, tls=tls,
                                 http_version=version, **server_tls) as server:
                    scheme = "webstreams" if tls else "webstream"
                    async with connect(f"{scheme}://127.0.0.1:{server.port}",
                                       http_version=version, additional_headers=fields,
                                       **client_tls) as client:
                        self.assertEqual(await asyncio.wait_for(client.recv(), 2), "ready")
                    self.assertEqual([field for field in received if field[0] != b"host"
                                      and field[0] not in (b"content-type", b"transfer-encoding")],
                                     [(n.lower().encode(), v.encode("latin-1")) for n, v in fields])
                    self.assertIn((b"host", f"127.0.0.1:{server.port}".encode()), received)

    async def test_snapshot_mapping_and_one_shot_iterator_across_connections(self):
        class RawHeaders:
            def raw_items(self):
                return iter([("Authorization", "original")])

        for headers in ({"Authorization": "original"},
                        iter([("Authorization", "original")]), RawHeaders()):
            received = []

            async def handler(conn):
                received.append(dict(conn.request_headers)[b"authorization"])
                await conn.send("ready")

            async with serve(handler, "127.0.0.1", 0) as server:
                connector = connect(f"webstream://127.0.0.1:{server.port}", additional_headers=headers)
                if isinstance(headers, dict):
                    headers["Authorization"] = "changed"
                sessions = connector.__aiter__()
                try:
                    for _ in range(2):
                        conn = await asyncio.wait_for(sessions.__anext__(), 2)
                        self.assertEqual(await asyncio.wait_for(conn.recv(), 2), "ready")
                finally:
                    await sessions.aclose()
                self.assertEqual(received, [b"original", b"original"])

    async def test_direct_connection_accepts_headers(self):
        async def handler(conn):
            await conn.send(dict(conn.request_headers)[b"authorization"])

        async with serve(handler, "127.0.0.1", 0) as server:
            conn = WebStreamConnection("127.0.0.1", server.port, False,
                                       additional_headers={"Authorization": "direct"})
            try:
                await conn.connect()
                self.assertEqual(await asyncio.wait_for(conn.recv(), 2), b"direct")
            finally:
                await conn.close()

    def test_invalid_headers_fail_before_opening(self):
        invalid = [("Bad\r\nName", "x"), ("Bad Name", "x"), ("", "x"),
                   ("X-Test", "ok\r\nInjected: yes"), ("X-Test", "\x00"),
                   ("X-Test", "\x7f"), ("X-Test", "\u2603")]
        for name in ("Host", "Content-Type", "Content-Length", "Transfer-Encoding",
                     "Content-Encoding", "Connection", "Upgrade", "Keep-Alive",
                     "Proxy-Connection", "TE", "Trailer", "Expect", "Web-Stream-Extensions"):
            invalid.append((name, "anything"))
        for field in invalid:
            with self.subTest(name=field[0]), self.assertRaises(ValueError):
                connect("webstream://127.0.0.1:1", additional_headers=[field])
        for field in ((b"X-Test", "value"), ("X-Test", b"value"), ("X-Test", 1)):
            with self.subTest(field=field), self.assertRaises(TypeError):
                connect("webstream://127.0.0.1:1", additional_headers=[field])
