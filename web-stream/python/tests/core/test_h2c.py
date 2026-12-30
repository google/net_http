"""HTTP/2 prior knowledge must preserve the asyncio stream contracts."""

import asyncio
import socket
import unittest

from web_stream import (
    ConnectionClosedError, ConnectionClosedOK, Limits, Message, Runtime,
    WebStreamServer, connect, serve,
)


async def echo(conn):
    async for message in conn:
        await conn.send(message)


class TestH2C(unittest.IsolatedAsyncioTestCase):
    async def test_ordinary_close_does_not_report_handler_failure(self):
        loop = asyncio.get_running_loop()
        previous = loop.get_exception_handler()
        errors = []
        loop.set_exception_handler(lambda loop, context: errors.append(context))
        try:
            async with serve(echo, "127.0.0.1", 0, http_version="2") as server:
                for _ in range(50):
                    async with connect(f"webstream://127.0.0.1:{server.port}",
                                       http_version="2") as conn:
                        await conn.send("hello")
                        self.assertEqual(await conn.recv(), "hello")
            async with Runtime() as client_runtime:
                async with serve(echo, "127.0.0.1", 0, http_version="2") as server:
                    for _ in range(50):
                        async with connect(f"webstream://127.0.0.1:{server.port}",
                                           http_version="2", runtime=client_runtime) as conn:
                            await conn.send("hello")
                            self.assertEqual(await conn.recv(), "hello")
            self.assertEqual(errors, [], errors)
        finally:
            loop.set_exception_handler(previous)

    async def test_peer_close_retains_paused_data_before_eof(self):
        consume = asyncio.Event()
        accepted = asyncio.Event()
        finished = asyncio.get_running_loop().create_future()
        messages = [str(i).encode().ljust(1024, b"x") for i in range(256)]

        async def receive(conn):
            accepted.set()
            await consume.wait()
            try:
                received = [message async for message in conn]
                self.assertEqual(received, messages)
            except BaseException as error:
                finished.set_exception(error)
                raise
            else:
                finished.set_result(None)

        async with Runtime() as runtime:
            async with serve(receive, "127.0.0.1", 0, http_version="2",
                             max_queue=1) as server:
                async with connect(f"webstream://127.0.0.1:{server.port}",
                                   runtime=runtime, http_version="2") as conn:
                    await accepted.wait()
                    for payload in messages:
                        await conn.send_binary(payload)
                    await conn.close()
                    await asyncio.sleep(.03)
                    consume.set()
                    await asyncio.wait_for(finished, 3)

    async def test_ipv6_loopback_when_available(self):
        try:
            with socket.socket(socket.AF_INET6) as probe:
                probe.bind(("::1", 0))
        except OSError:
            self.skipTest("IPv6 loopback is unavailable")
        async with serve(echo, "::1", 0, http_version="2") as server:
            async with connect(f"webstream://[::1]:{server.port}", http_version="2") as conn:
                await conn.send_binary(b"IPv6")
                self.assertEqual(await asyncio.wait_for(conn.recv(), 2), b"IPv6")

    async def test_invalid_version_and_tls_fail_before_connecting(self):
        for version in ("", "3", 2, None):
            with self.subTest(version=version):
                with self.assertRaises(ValueError):
                    WebStreamServer(0, http_version=version)
                with self.assertRaises(ValueError):
                    await connect("webstream://127.0.0.1:1", http_version=version)
        with self.assertRaisesRegex(ValueError, "plaintext"):
            WebStreamServer(0, tls=True, http_version="2")
        with self.assertRaisesRegex(ValueError, "plaintext"):
            await connect("webstreams://127.0.0.1:1", http_version="2")

    async def test_prior_knowledge_preface_and_cancelled_or_timed_out_handshake(self):
        for timeout in (False, True):
            with self.subTest(timeout=timeout):
                request = asyncio.get_running_loop().create_future()
                disconnected = asyncio.Event()

                async def silent_peer(reader, writer):
                    try:
                        request.set_result(await reader.readexactly(24))
                        await reader.read()
                    finally:
                        writer.close()
                        await writer.wait_closed()
                        disconnected.set()

                async with await asyncio.start_server(silent_peer, "127.0.0.1", 0) as server:
                    port = server.sockets[0].getsockname()[1]
                    connector = connect(f"webstream://127.0.0.1:{port}",
                                        http_version="2", open_timeout=.2 if timeout else 5)
                    task = asyncio.create_task(connector.__aenter__())
                    try:
                        self.assertEqual(await asyncio.wait_for(request, 2),
                                         b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
                        worker = connector.conn._runtime._thread
                        if timeout:
                            with self.assertRaises(asyncio.TimeoutError):
                                await task
                        else:
                            task.cancel()
                            with self.assertRaises(asyncio.CancelledError):
                                await task
                        self.assertTrue(connector.conn._released)
                        self.assertFalse(worker.is_alive())
                        await asyncio.wait_for(disconnected.wait(), 2)
                    finally:
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                        if connector.conn is not None:
                            await connector.conn.close()

    async def test_message_types_path_and_large_message_crossing_http2_windows(self):
        async def preserve_opcode(conn):
            self.assertEqual(conn.path, "/echo?key=%E6%97%A5")
            try:
                while True:
                    message = await conn.recv_message()
                    await {1: conn.send_text, 2: conn.send_binary,
                           3: conn.send_metadata}[message.opcode](
                        message.data.decode() if message.opcode == 1 else message.data)
            except ConnectionClosedOK:
                pass

        async with Runtime() as server_runtime, Runtime() as client_runtime:
            async with serve(preserve_opcode, "127.0.0.1", 0, runtime=server_runtime,
                             http_version="2", max_size=4 * 1024**2) as server:
                async with connect(f"webstream://127.0.0.1:{server.port}/echo?key=%E6%97%A5",
                                   runtime=client_runtime, http_version="2",
                                   max_size=4 * 1024**2) as conn:
                    for message in (Message(1, "text\x00日本語".encode()),
                                    Message(2, b""), Message(3, b"metadata\x00"),
                                    Message(2, b"x" * (3 * 1024**2))):
                        await asyncio.wait_for(
                            {1: conn.send_text, 2: conn.send_binary,
                             3: conn.send_metadata}[message.opcode](
                                message.data.decode() if message.opcode == 1 else message.data), 5)
                        self.assertEqual(await asyncio.wait_for(conn.recv_message(), 5), message)
            self.assertFalse(server_runtime._futures)
            self.assertFalse(client_runtime._futures)

    async def test_request_eof_keeps_response_direction_and_flushes_final_response(self):
        async def respond_after_eof(conn):
            self.assertEqual(await conn.recv(), b"request")
            with self.assertRaises(ConnectionClosedOK):
                await conn.recv()
            await conn.send_binary(b"final response")

        async with serve(respond_after_eof, "127.0.0.1", 0, http_version="2") as server:
            async with connect(f"webstream://127.0.0.1:{server.port}", http_version="2") as conn:
                await conn.send_binary(b"request")
                await conn.write_eof()
                await conn.write_eof()
                with self.assertRaises(ConnectionClosedOK):
                    await conn.send_binary(b"after EOF")
                self.assertEqual(await asyncio.wait_for(conn.recv(), 2), b"final response")
                with self.assertRaises(ConnectionClosedOK):
                    await asyncio.wait_for(conn.recv(), 2)
                await asyncio.wait_for(conn.wait_closed(), 2)

    async def test_receive_pause_bounds_backlog_and_resumes_across_window_updates(self):
        limits = Limits(max_message_size=8192, receive_buffer_limit=4096,
                        write_buffer_limit=16384)
        accepted = asyncio.get_running_loop().create_future()
        consume = asyncio.Event()
        finished = asyncio.get_running_loop().create_future()
        data = [str(i).encode().ljust(4096, b"x") for i in range(512)]

        async def receive(conn):
            accepted.set_result(conn)
            await consume.wait()
            try:
                for payload in data:
                    self.assertEqual(await conn.recv(), payload)
                finished.set_result(None)
                async for _ in conn:
                    pass
            except BaseException as error:
                if not finished.done():
                    finished.set_exception(error)
                raise

        async with serve(receive, "127.0.0.1", 0, http_version="2", limits=limits) as server:
            async with connect(f"webstream://127.0.0.1:{server.port}",
                               http_version="2", limits=limits) as conn:
                peer = await accepted

                async def send():
                    for payload in data:
                        await conn.send_binary(payload)

                sending = asyncio.create_task(send())
                try:
                    await asyncio.sleep(.1)
                    self.assertGreater(peer._recv_queue.qsize(), 0)
                    self.assertLess(peer._recv_queue.qsize(), 16)
                    self.assertFalse(sending.done())
                    consume.set()
                    await asyncio.wait_for(sending, 10)
                    await asyncio.wait_for(finished, 3)
                finally:
                    consume.set()
                    sending.cancel()
                    await asyncio.gather(sending, return_exceptions=True)

    async def test_size_limit_fails_transport_and_cleans_up(self):
        failed = asyncio.Event()

        async def receive(conn):
            with self.assertRaises(ConnectionClosedError):
                await conn.recv()
            failed.set()

        async with serve(receive, "127.0.0.1", 0, http_version="2", max_size=64) as server:
            async with connect(f"webstream://127.0.0.1:{server.port}", http_version="2") as conn:
                await conn.send_binary(b"x" * 1024)
                with self.assertRaises(ConnectionClosedError):
                    await asyncio.wait_for(conn.recv(), 2)
                await asyncio.wait_for(failed.wait(), 2)

    async def test_stop_accepting_preserves_active_connection(self):
        server = await serve(echo, "127.0.0.1", 0, http_version="2")
        try:
            async with connect(f"webstream://127.0.0.1:{server.port}", http_version="2") as conn:
                server.close(close_connections=False)
                await asyncio.sleep(.02)
                waiting = asyncio.create_task(server.wait_closed())
                await conn.send_binary(b"still connected")
                self.assertEqual(await asyncio.wait_for(conn.recv(), 2), b"still connected")
                self.assertFalse(waiting.done())
                await conn.close()
                await asyncio.wait_for(waiting, 2)
        finally:
            await server.stop()

    async def test_stopping_listener_closes_pending_tcp_handshake(self):
        server = await serve(echo, "127.0.0.1", 0, http_version="2")
        reader, writer = await asyncio.open_connection("127.0.0.1", server.port)
        try:
            await asyncio.wait_for(server.stop(), 2)
            # The server may already have sent its HTTP/2 SETTINGS preface.
            # An unfinished TCP handshake may end with either FIN or reset.
            try:
                await asyncio.wait_for(reader.read(), 2)
            except ConnectionResetError:
                pass
            else:
                self.assertTrue(reader.at_eof())
            self.assertFalse(server._runtime._thread.is_alive())
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionResetError:
                pass
            await server.stop()

    async def test_http1_and_h2c_share_one_explicit_runtime(self):
        async with Runtime() as runtime:
            async with serve(echo, "127.0.0.1", 0, runtime=runtime) as http1:
                async with serve(echo, "127.0.0.1", 0, runtime=runtime,
                                 http_version="2") as h2c:
                    for server, version in ((http1, "1.1"), (h2c, "2")):
                        async with connect(f"webstream://127.0.0.1:{server.port}",
                                           runtime=runtime, http_version=version) as conn:
                            await conn.send_binary(b"same runtime")
                            self.assertEqual(await asyncio.wait_for(conn.recv(), 2), b"same runtime")
            self.assertTrue(runtime.is_running)
            self.assertFalse(runtime._objects)
            self.assertFalse(runtime._futures)

    async def test_cancelled_backpressured_send_can_be_aborted(self):
        loop = asyncio.get_running_loop()
        errors = []
        self.addCleanup(loop.set_exception_handler, loop.get_exception_handler())
        loop.set_exception_handler(lambda loop, context: errors.append(context))
        accepted = loop.create_future()

        async def stalled(conn):
            accepted.set_result(conn)
            await conn.wait_closed()

        async with Runtime() as runtime:
            async with serve(stalled, "127.0.0.1", 0, http_version="2", max_queue=1,
                             max_size=8 * 1024**2) as server:
                async with connect(f"webstream://127.0.0.1:{server.port}", runtime=runtime,
                                   http_version="2", max_size=8 * 1024**2,
                                   write_limit=16384) as conn:
                    peer = await accepted
                    await conn.send_binary(b"fill the receive queue")
                    await asyncio.sleep(.03)
                    sending = asyncio.create_task(conn.send_binary(b"x" * (4 * 1024**2)))
                    try:
                        await asyncio.sleep(.1)
                        self.assertFalse(sending.done())
                        sending.cancel()
                        with self.assertRaises(asyncio.CancelledError):
                            await sending
                        await asyncio.wait_for(conn.abort(), 2)
                        await asyncio.wait_for(conn.wait_closed(), 2)
                        self.assertFalse(runtime._futures)
                        self.assertFalse(conn._writes)
                        # Local abort can finish before the server sees the reset.
                        # Stopping the server then would race its EOF flush against
                        # the reset and report a transport error from handler cleanup.
                        await asyncio.wait_for(peer.wait_closed(), 2)
                    finally:
                        sending.cancel()
                        await asyncio.gather(sending, return_exceptions=True)
        self.assertEqual(errors, [])

    async def test_bidirectional_messages_on_independent_workers(self):
        messages = [str(i).encode().ljust(16384, b"x") for i in range(128)]
        finished = asyncio.get_running_loop().create_future()

        async def exchange(conn):
            async def send():
                for payload in messages:
                    await conn.send_binary(payload)
                await conn.write_eof()

            async def receive():
                for payload in messages:
                    self.assertEqual(await conn.recv(), payload)
                with self.assertRaises(ConnectionClosedOK):
                    await conn.recv()

            await asyncio.gather(send(), receive())

        async def handler(conn):
            try:
                await exchange(conn)
            except BaseException as error:
                finished.set_exception(error)
            else:
                finished.set_result(None)

        async with Runtime() as server_runtime, Runtime() as client_runtime:
            async with serve(handler, "127.0.0.1", 0, http_version="2",
                             runtime=server_runtime, max_queue=4, write_limit=32768) as server:
                async with connect(f"webstream://127.0.0.1:{server.port}", http_version="2",
                                   runtime=client_runtime, max_queue=4, write_limit=32768) as conn:
                    await asyncio.wait_for(exchange(conn), 10)
                    await asyncio.wait_for(finished, 2)
