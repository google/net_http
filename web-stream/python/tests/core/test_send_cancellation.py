"""Exercise send ordering with explicit control over native completion."""

import asyncio
import unittest
from unittest.mock import Mock, patch

from web_stream import (
    ConnectionClosedError, ConnectionClosedOK, Runtime, WebStreamError,
    WebStreamServerConnection,
)


class TestSendCancellation(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.loop = asyncio.get_running_loop()
        self.runtime = Runtime()
        self.runtime._loop = self.loop
        self.runtime._stopped = self.loop.create_future()
        self.runtime._native = Mock()
        self.submissions = asyncio.Queue()

        def submit(_, op, opcode, data):
            self.submissions.put_nowait((op, opcode, data))

        self.runtime._native.operation.side_effect = submit
        self.conn = WebStreamServerConnection(self.runtime, 1)

    async def submitted(self, opcode, data):
        op, code, payload = await asyncio.wait_for(self.submissions.get(), 1)
        self.assertEqual((code, payload), (opcode, data))
        return op

    def complete(self, op, error=""):
        self.runtime._dispatch("result", op, int(bool(error)), error)

    async def test_uncontended_send_does_not_spawn_a_task(self):
        def complete_later(_, op, opcode, data):
            self.loop.call_soon(self.complete, op)

        self.runtime._native.operation.side_effect = complete_later
        with patch.object(self.loop, "create_task", wraps=self.loop.create_task) as create:
            await self.conn.send_binary(b"first")
            await self.conn.send_text("second")
            await self.conn.send_metadata(b"third")
        create.assert_not_called()
        self.assertEqual(self.runtime._native.operation.call_count, 3)
        self.assertFalse(self.conn._writes)

    async def test_cancelled_send_keeps_its_place_until_completion(self):
        first = asyncio.create_task(self.conn.send_binary(b"first"))
        op = await self.submitted(2, b"first")
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first

        second = asyncio.create_task(self.conn.send_binary(b"second"))
        dropped = asyncio.create_task(self.conn.send_binary(b"dropped"))
        eof = asyncio.create_task(self.conn.write_eof())
        await asyncio.sleep(0)
        dropped.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await dropped
        self.assertTrue(self.submissions.empty())

        self.complete(op)
        self.complete(await self.submitted(2, b"second"))
        self.complete(await self.submitted(-1, b""))
        await asyncio.wait_for(asyncio.gather(second, eof), 1)
        self.assertFalse(self.runtime._futures)
        self.assertFalse(self.conn._writes)

    async def test_failed_send_after_cancellation_still_terminates_receive(self):
        sending = asyncio.create_task(self.conn.send_binary(b"first"))
        op = await self.submitted(2, b"first")
        sending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await sending
        self.complete(op, "send: rejected")
        with self.assertRaisesRegex(ConnectionClosedError, "rejected"):
            await asyncio.wait_for(self.conn.recv(), 1)
        await asyncio.sleep(0)  # Let completion callbacks run.
        self.assertFalse(self.conn._write_lock.locked())
        self.assertFalse(self.conn._writes)

    async def test_cancellation_can_race_an_already_delivered_failure(self):
        sending = asyncio.create_task(self.conn.send_binary(b"first"))
        op = await self.submitted(2, b"first")
        # Complete the native Future but cancel before the sender runs again.
        self.complete(op, "transport: disconnected")
        sending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await sending
        with self.assertRaisesRegex(ConnectionClosedError, "disconnected"):
            await asyncio.wait_for(self.conn.recv(), 1)
        self.assertFalse(self.conn._writes)

    async def test_submission_failure_releases_lock(self):
        self.runtime._native.operation.side_effect = RuntimeError("worker exited")
        with self.assertRaisesRegex(ConnectionClosedError, "worker exited"):
            await self.conn.send_binary(b"first")
        self.assertFalse(self.runtime._futures)
        self.assertFalse(self.conn._write_lock.locked())

    async def test_limit_error_does_not_end_the_connection(self):
        first = asyncio.create_task(self.conn.send_binary(b"first"))
        self.complete(await self.submitted(2, b"first"), "limit: too large")
        with self.assertRaisesRegex(WebStreamError, "too large"):
            await first
        second = asyncio.create_task(self.conn.send_binary(b"second"))
        self.complete(await self.submitted(2, b"second"))
        await asyncio.wait_for(second, 1)
        self.assertIsNone(self.conn._recv_terminal)

    async def test_send_cannot_overtake_scheduled_eof(self):
        eof = asyncio.create_task(self.conn.write_eof())
        late = asyncio.create_task(self.conn.send_binary(b"too late"))
        self.complete(await self.submitted(-1, b""))
        await asyncio.wait_for(eof, 1)
        with self.assertRaises(ConnectionClosedOK):
            await asyncio.wait_for(late, 1)
        self.assertTrue(self.submissions.empty())
