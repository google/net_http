"""TLS peer identity checks using certificates signed by the trusted test CA."""

import asyncio
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from web_stream import connect, WebStreamServer


CERTS_DIR = Path(__file__).resolve().parents[3] / "cpp" / "certs"


class TestTlsIdentity(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which("openssl"):
            raise FileNotFoundError("openssl is required to generate test certificates")
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.certificates = {}
        # Deliberately vary CN independently of SAN to catch CN fallback and
        # treating a numeric dNSName as an iPAddress identity.
        variants = {
            "dns": ("wrong.example", "DNS:localhost"),
            "ip": ("wrong.example", "IP:127.0.0.1"),
            "wrong_dns": ("localhost", "DNS:other.example"),
            "wrong_ip": ("127.0.0.1", "IP:127.0.0.2,DNS:127.0.0.1"),
            "cn_dns": ("localhost", None),
            "cn_ip": ("127.0.0.1", None),
        }
        for serial, (name, (cn, san)) in enumerate(variants.items(), 1):
            base = Path(cls.temp.name) / name
            csr, cert, extensions = (base.with_suffix(s) for s in (".csr", ".crt", ".ext"))
            extensions.write_text(
                "basicConstraints=critical,CA:FALSE\n"
                "extendedKeyUsage=serverAuth\n"
                + (f"subjectAltName={san}\n" if san else "")
            )
            subprocess.run([
                "openssl", "req", "-new", "-key", str(CERTS_DIR / "server.key"),
                "-subj", f"/CN={cn}", "-out", str(csr),
            ], check=True, capture_output=True)
            subprocess.run([
                "openssl", "x509", "-req", "-in", str(csr),
                "-CA", str(CERTS_DIR / "ca.crt"),
                "-CAkey", str(CERTS_DIR / "ca.key"),
                "-set_serial", str(serial), "-days", "1", "-sha256",
                "-extfile", str(extensions), "-out", str(cert),
            ], check=True, capture_output=True)
            cls.certificates[name] = str(cert)

        intermediate = Path(cls.temp.name) / "intermediate"
        intermediate.with_suffix(".ext").write_text(
            "basicConstraints=critical,CA:TRUE,pathlen:0\n"
            "keyUsage=critical,keyCertSign,cRLSign\n"
        )
        subprocess.run([
            "openssl", "req", "-new", "-key", str(CERTS_DIR / "client.key"),
            "-subj", "/CN=intermediate", "-out", str(intermediate.with_suffix(".csr")),
        ], check=True, capture_output=True)
        subprocess.run([
            "openssl", "x509", "-req", "-in", str(intermediate.with_suffix(".csr")),
            "-CA", str(CERTS_DIR / "ca.crt"), "-CAkey", str(CERTS_DIR / "ca.key"),
            "-set_serial", "100", "-days", "1", "-sha256",
            "-extfile", str(intermediate.with_suffix(".ext")),
            "-out", str(intermediate.with_suffix(".crt")),
        ], check=True, capture_output=True)
        leaf = Path(cls.temp.name) / "chained-server.crt"
        subprocess.run([
            "openssl", "x509", "-req", "-in", str(Path(cls.temp.name) / "dns.csr"),
            "-CA", str(intermediate.with_suffix(".crt")), "-CAkey", str(CERTS_DIR / "client.key"),
            "-set_serial", "101", "-days", "1", "-sha256",
            "-extfile", str(Path(cls.temp.name) / "dns.ext"), "-out", str(leaf),
        ], check=True, capture_output=True)
        chain = Path(cls.temp.name) / "fullchain.pem"
        chain.write_bytes(leaf.read_bytes() + intermediate.with_suffix(".crt").read_bytes())
        cls.certificates["fullchain"] = str(chain)
        cls.certificates["missing_intermediate"] = str(leaf)

    async def check_identity(self, host, certificate, *, accepted, trusted=True,
                             client_auth=True, default_trust=False):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        server = WebStreamServer(
            port, tls=True, ca_file=str(CERTS_DIR / "ca.crt"),
            cert_file=self.certificates[certificate],
            key_file=str(CERTS_DIR / "server.key"),
            require_client_cert=client_auth,
        )
        opened = []

        async def echo(conn):
            opened.append(conn)
            async for message in conn:
                await conn.send(message)

        server.set_stream_handler(echo)
        await server.start()
        context = connect(
            f"webstreams://{host}:{port}",
            ca_file="" if default_trust else str(CERTS_DIR / ("ca.crt" if trusted else "client.crt")),
            cert_file=str(CERTS_DIR / "client.crt") if client_auth else "",
            key_file=str(CERTS_DIR / "client.key") if client_auth else "",
        )
        async def exchange():
            async with context as client:
                if not accepted:
                    self.fail("TLS accepted a certificate for the wrong peer")
                await client.send("verified peer")
                self.assertEqual(await client.recv(), "verified peer")

        try:
            if accepted:
                await asyncio.wait_for(exchange(), 5)
                self.assertEqual(len(opened), 1)
            else:
                with self.assertRaises(ConnectionError):
                    await asyncio.wait_for(exchange(), 5)
                self.assertEqual(opened, [])
            self.assertTrue(context.conn._released)
            self.assertNotIn(context.conn._identifier, server._runtime._objects)
        finally:
            await server.stop()

    async def test_matching_dns_san(self):
        await self.check_identity("localhost", "dns", accepted=True)

    async def test_matching_ip_san(self):
        await self.check_identity("127.0.0.1", "ip", accepted=True)

    async def test_wrong_dns_san_rejected(self):
        await self.check_identity("localhost", "wrong_dns", accepted=False)

    async def test_wrong_ip_san_rejected_even_with_matching_dns_san(self):
        await self.check_identity("127.0.0.1", "wrong_ip", accepted=False)

    async def test_common_name_alone_rejected(self):
        for host, certificate in (("localhost", "cn_dns"), ("127.0.0.1", "cn_ip")):
            with self.subTest(host=host):
                await self.check_identity(host, certificate, accepted=False)

    async def test_untrusted_certificate_rejected(self):
        await self.check_identity("localhost", "dns", accepted=False, trusted=False)

    async def test_normal_tls_without_client_certificate(self):
        await self.check_identity("localhost", "dns", accepted=True, client_auth=False)

    async def test_normal_tls_sends_intermediate_chain(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "SSL_CERT_FILE": str(CERTS_DIR / "ca.crt"), "SSL_CERT_DIR": directory,
        }):
            for certificate, accepted in (("fullchain", True), ("missing_intermediate", False)):
                with self.subTest(certificate=certificate):
                    await self.check_identity("localhost", certificate, accepted=accepted,
                                              client_auth=False, default_trust=True)

    async def test_default_ca_file_and_host_verification(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "SSL_CERT_FILE": str(CERTS_DIR / "ca.crt"), "SSL_CERT_DIR": directory,
        }):
            for host, certificate, accepted in (
                ("localhost", "dns", True), ("127.0.0.1", "ip", True),
                ("localhost", "wrong_dns", False), ("127.0.0.1", "wrong_ip", False),
                ("localhost", "cn_dns", False),
            ):
                with self.subTest(host=host, certificate=certificate):
                    await self.check_identity(host, certificate, accepted=accepted,
                                              client_auth=False, default_trust=True)

    async def test_explicit_ca_replaces_default_roots(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "SSL_CERT_FILE": str(CERTS_DIR / "ca.crt"), "SSL_CERT_DIR": directory,
        }):
            await self.check_identity("localhost", "dns", accepted=False,
                                      trusted=False, client_auth=False)

    async def test_empty_default_store_does_not_disable_verification(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "SSL_CERT_FILE": str(Path(directory) / "missing.pem"), "SSL_CERT_DIR": directory,
        }):
            await self.check_identity("localhost", "dns", accepted=False,
                                      client_auth=False, default_trust=True)

    async def test_default_ca_directory_is_loaded_lazily(self):
        with tempfile.TemporaryDirectory() as directory:
            shutil.copy(CERTS_DIR / "ca.crt", Path(directory) / "root.pem")
            subprocess.run(["openssl", "rehash", directory], check=True, capture_output=True)
            # Also test an OpenSSL path list, where DefaultVerifyPaths.capath is None.
            for path in (directory, directory + os.pathsep + str(Path(directory) / "other")):
                with self.subTest(path=path), patch.dict(os.environ, {
                    "SSL_CERT_FILE": str(Path(directory) / "missing.pem"), "SSL_CERT_DIR": path,
                }):
                    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                    context.load_default_certs()
                    self.assertEqual(context.get_ca_certs(), [])
                    await self.check_identity("localhost", "dns", accepted=True,
                                              client_auth=False, default_trust=True)

    async def test_in_memory_platform_roots(self):
        roots = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        roots.load_verify_locations(cafile=str(CERTS_DIR / "ca.crt"))
        # Simulate roots supplied by a platform store without a CA file/directory.
        with patch("web_stream.client._default_trust", return_value=(
                tuple(roots.get_ca_certs(binary_form=True)), "")):
            await self.check_identity("localhost", "dns", accepted=True,
                                      client_auth=False, default_trust=True)

    async def test_sni_for_dns_only(self):
        for host, expected in (("localhost", "localhost"), ("127.0.0.1", None)):
            with self.subTest(host=host):
                names = []
                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                tls.load_cert_chain(CERTS_DIR / "server.crt", CERTS_DIR / "server.key")
                tls.set_servername_callback(lambda sock, name, ctx: names.append(name))

                async def close_peer(reader, writer):
                    await reader.readuntil(b"\r\n\r\n")
                    writer.close()
                    await writer.wait_closed()

                async with await asyncio.start_server(
                    close_peer, "127.0.0.1", 0, ssl=tls,
                ) as server:
                    port = server.sockets[0].getsockname()[1]
                    # This peer only speaks TLS, so the WebStream handshake fails
                    # after TLS has recorded the ClientHello's SNI extension.
                    async def attempt():
                        async with connect(
                            f"webstreams://{host}:{port}",
                            ca_file=str(CERTS_DIR / "ca.crt"),
                        ):
                            self.fail("peer does not implement WebStream")

                    with self.assertRaises(ConnectionError):
                        await asyncio.wait_for(attempt(), 5)
                self.assertEqual(names, [expected])
