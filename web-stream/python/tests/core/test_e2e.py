import asyncio
import os
import subprocess
import socket
import tempfile
import sys
import unittest
import web_stream

# Project root based on known directory structure (web-stream/python/tests/core/test_e2e.py)
TEST_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.abspath(os.path.join(TEST_DIR, "..", "..", ".."))

SERVER_BIN = os.environ.get(
    "WEB_STREAM_TLS_ECHO_SERVER",
    os.path.join(PROJECT_ROOT, "cpp", "build", "examples", "tls_echo_server"),
)
SERVER_PLAIN_BIN = os.environ.get(
    "WEB_STREAM_PLAIN_ECHO_SERVER",
    os.path.join(PROJECT_ROOT, "cpp", "build", "examples", "plain_echo_server"),
)
CERTS_DIR = os.path.join(PROJECT_ROOT, "cpp", "certs")

def get_free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port

class TestWebStreamClientE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.path.exists(SERVER_BIN):
            raise FileNotFoundError(f"Required echo server not found at {SERVER_BIN}. Run the check-python CMake target.")
            
        cls.port = get_free_port()
        
        cmd = [
            SERVER_BIN,
            f"--port={cls.port}",
            f"--ca_cert={os.path.join(CERTS_DIR, 'ca.crt')}",
            f"--server_cert={os.path.join(CERTS_DIR, 'server.crt')}",
            f"--server_key={os.path.join(CERTS_DIR, 'server.key')}",
            "--require_client_cert=true",
        ]
        
        # Start server in background
        cls.server_proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
        
    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, 'server_proc'):
            cls.server_proc.terminate()
            try:
                cls.server_proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                cls.server_proc.kill()

    def test_echo(self):
        async def run():
            # Allow the server more time to start up to avoid Connection reset
            await asyncio.sleep(1.0)
            
            uri = f"webstreams://127.0.0.1:{self.port}"
            
            async with web_stream.connect(
                uri,
                ca_file=os.path.join(CERTS_DIR, "ca.crt"),
                cert_file=os.path.join(CERTS_DIR, "client.crt"),
                key_file=os.path.join(CERTS_DIR, "client.key"),
            ) as ws:
                test_msg = "Hello E2E from Python over TLS!"
                await ws.send(test_msg)
                
                # Wait for response
                msg = await asyncio.wait_for(ws.recv(), timeout=2.0)
                self.assertEqual(msg, test_msg)
                
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        loop.run_until_complete(run())


class TestWebStreamClientPlainE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.path.exists(SERVER_PLAIN_BIN):
            raise FileNotFoundError(f"Required echo server not found at {SERVER_PLAIN_BIN}. Run the check-python CMake target.")
            
        cls.port = get_free_port()
        
        cmd = [
            SERVER_PLAIN_BIN,
            f"--port={cls.port}",
        ]
        
        # Start server in background
        cls.server_proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
        
    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, 'server_proc'):
            cls.server_proc.terminate()
            try:
                cls.server_proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                cls.server_proc.kill()

    def test_echo_plain(self):
        async def run():
            # Allow the server more time to start up to avoid Connection reset
            await asyncio.sleep(1.0)
            
            uri = f"webstream://127.0.0.1:{self.port}"
            
            async with web_stream.connect(uri) as ws:
                test_msg = "Hello E2E from Python over plain TCP!"
                await ws.send(test_msg)
                
                # Wait for response
                msg = await asyncio.wait_for(ws.recv(), timeout=2.0)
                self.assertEqual(msg, test_msg)
                
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        loop.run_until_complete(run())

    def test_recv_decode_options(self):
        async def run():
            # Allow the server more time to start up to avoid Connection reset
            await asyncio.sleep(1.0)
            
            uri = f"webstream://127.0.0.1:{self.port}"
            
            async with web_stream.connect(uri) as ws:
                # 1. Test sending string and receiving with decode=False (returns bytes)
                await ws.send("hello")
                msg_bytes = await asyncio.wait_for(ws.recv(decode=False), timeout=2.0)
                self.assertEqual(msg_bytes, b"hello")
                self.assertIsInstance(msg_bytes, bytes)
                
                # 2. Test sending string and receiving with decode=True (returns str)
                await ws.send("world")
                msg_str = await asyncio.wait_for(ws.recv(decode=True), timeout=2.0)
                self.assertEqual(msg_str, "world")
                self.assertIsInstance(msg_str, str)
                
                # 3. Test sending bytes (which will be echoed as binary) and receiving with decode=True (returns str)
                await ws.send(b"binary-text")
                msg_str_from_bin = await asyncio.wait_for(ws.recv(decode=True), timeout=2.0)
                self.assertEqual(msg_str_from_bin, "binary-text")
                self.assertIsInstance(msg_str_from_bin, str)
                
                # 4. Test sending bytes and receiving with default decode=None (returns bytes for binary)
                await ws.send(b"binary-bytes")
                msg_bytes_from_bin = await asyncio.wait_for(ws.recv(decode=None), timeout=2.0)
                self.assertEqual(msg_bytes_from_bin, b"binary-bytes")
                self.assertIsInstance(msg_bytes_from_bin, bytes)
                
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        loop.run_until_complete(run())

    def test_recv_metadata(self):
        async def run():
            # Allow the server more time to start up to avoid Connection reset
            await asyncio.sleep(1.0)
            
            uri = f"webstream://127.0.0.1:{self.port}"
            
            async with web_stream.connect(uri) as ws:
                # We can manually put a metadata message into ws._recv_queue
                await ws.send_metadata(b"meta-data-val")
                
                # Default decode=None: should return bytes
                msg = await ws.recv(decode=None)
                self.assertEqual(msg, b"meta-data-val")
                self.assertIsInstance(msg, bytes)
                
                # Put another one and test decode=True: should return str
                await ws.send_metadata(b"meta-data-val2")
                msg_str = await ws.recv(decode=True)
                self.assertEqual(msg_str, "meta-data-val2")
                self.assertIsInstance(msg_str, str)

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        loop.run_until_complete(run())

    def test_iterator_break(self):
        async def run():
            # Allow the server more time to start up to avoid Connection reset
            await asyncio.sleep(1.0)
            
            uri = f"webstream://127.0.0.1:{self.port}"
            
            async with web_stream.connect(uri) as ws:
                await ws.send("hello")
                await ws.send("world")
                
                received = []
                async for msg in ws:
                    received.append(msg)
                    if len(received) == 2:
                        break
                
                self.assertEqual(received, ["hello", "world"])
                
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(run())
        finally:
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.close()

    def test_iterator_close(self):
        async def run():
            # Allow the server more time to start up to avoid Connection reset
            await asyncio.sleep(1.0)
            
            uri = f"webstream://127.0.0.1:{self.port}"
            
            async with web_stream.connect(uri) as ws:
                async def close_later():
                    await asyncio.sleep(0.5)
                    await ws.close()
                    
                close_task = asyncio.create_task(close_later())
                
                messages = []
                async for msg in ws:
                    messages.append(msg)
                
                self.assertEqual(messages, [])
                await close_task
                
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(run())
        finally:
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.close()

    def test_server_disconnect_detect(self):
        port = get_free_port()
        cmd = [
            SERVER_PLAIN_BIN,
            f"--port={port}",
        ]
        server_proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
        
        async def run():
            await asyncio.sleep(1.0)
            uri = f"webstream://127.0.0.1:{port}"
            async with web_stream.connect(uri) as ws:
                # Terminate server to force disconnect
                server_proc.terminate()
                server_proc.wait()
                
                # Every recv must report the disconnect, including after the
                # original notification has already been consumed.
                for _ in range(3):
                    with self.assertRaises(ConnectionError):
                        await asyncio.wait_for(ws.recv(), timeout=5.0)
                
        try:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            loop.run_until_complete(run())
        finally:
            server_proc.terminate()
            server_proc.wait()


if __name__ == "__main__":
    result = unittest.main(exit=False).result
    os._exit(0 if result.wasSuccessful() else 1)
