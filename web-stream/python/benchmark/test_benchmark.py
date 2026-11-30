"""Accounting and failure-path tests; no performance thresholds on local hosts."""

import asyncio
from contextlib import asynccontextmanager, redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from runner import CpuMeter, DeadlineTimer, client, cpu_between, paced
from report import summarize
from gke import resources


class Echo:
    async def exchange(self, payload):
        return payload


class Broken:
    async def exchange(self, payload):
        raise ConnectionError("broken")


class Stalled:
    async def exchange(self, payload):
        await asyncio.Future()


class BenchmarkTests(unittest.IsolatedAsyncioTestCase):
    async def test_common_start_warms_up_near_measurement(self):
        exchanges = []

        class RecordingEcho:
            async def exchange(self, payload):
                exchanges.append(time.time())
                return payload

        @asynccontextmanager
        async def connect(target):
            yield RecordingEcho()

        adapter = SimpleNamespace(connect=connect, metadata=lambda: {"transport": "test"})
        meter = CpuMeter("process", 1, "/unused")

        async def telemetry(target):
            return dict(cpu=meter.sample(), server={"transport": "test"})

        start = time.time() + .4
        args = SimpleNamespace(payload_bytes=16, streams=1, target="unused", control="unused",
                               timeout=1, rate=100, warmup=.1, duration=.05, start_at=start,
                               run_id="test", client_id="0", repetition=1, output=None,
                               adapter=Path(__file__), pacing="spin")
        with patch("runner.snapshot", new=AsyncMock(side_effect=telemetry)), redirect_stdout(io.StringIO()):
            self.assertEqual(await client(args, adapter), 0)
        # The first exchange primes the stream. Warmup must wait for the
        # shared measurement window instead of running at connection time.
        self.assertGreaterEqual(exchanges[1], start - args.warmup - .11)
        self.assertTrue(any(start - .11 <= timestamp < start for timestamp in exchanges))

    async def test_offered_arrivals_account_for_busy_stream(self):
        result = await paced([Stalled()], b"x", 200, .05, .1)
        await asyncio.gather(*result[-1])
        counts = result[0]
        self.assertEqual(counts["offered"], counts["sent"] +
                         counts["missed_schedule"] + counts["missed_concurrency"])
        self.assertGreater(counts["missed_concurrency"], 0)
        self.assertEqual(counts["errors"], 1)
        self.assertEqual(counts["completed_in_window"], 0)

    async def test_failed_stream_is_retired(self):
        result = await paced([Broken()], b"x", 100, .05, .1)
        await asyncio.gather(*result[-1])
        self.assertEqual(result[0]["sent"], 1)
        self.assertEqual(result[0]["errors"], 1)

    async def test_echo_counts_completions(self):
        result = await paced([Echo()], b"x", 100, .05, .1)
        await asyncio.gather(*result[-1])
        counts = result[0]
        self.assertGreater(counts["completed_in_window"], 0)
        self.assertEqual(counts["completed"], counts["sent"])
        self.assertEqual(counts["errors"], 0)

    async def test_late_arrivals_are_counted_without_unbounded_catchup(self):
        class BlockingEcho:
            async def exchange(self, payload):
                time.sleep(.03)  # Simulate an overloaded client event loop.
                return payload
        result = await paced([BlockingEcho()], b"x", 200, .06, .1)
        await asyncio.gather(*result[-1])
        counts = result[0]
        self.assertGreater(counts["missed_schedule"], 0)
        self.assertEqual(counts["offered"], counts["sent"] +
                         counts["missed_schedule"] + counts["missed_concurrency"])

    @unittest.skipUnless(hasattr(os, "timerfd_create"), "Linux/Python 3.13+ required")
    async def test_timerfd_preserves_accounting_and_retirement(self):
        class BlockingEcho:
            async def exchange(self, payload):
                time.sleep(.03)
                return payload

        for stream in (Echo(), Broken(), Stalled(), BlockingEcho()):
            with self.subTest(stream=type(stream).__name__):
                data = await paced([stream], b"x", 200, .06, .1, pacing="timerfd")
                await asyncio.gather(*data[-1])
                counts = data[0]
                self.assertEqual(counts["offered"], counts["sent"] +
                                 counts["missed_schedule"] + counts["missed_concurrency"])
                self.assertEqual(counts["completed"] + counts["errors"], counts["sent"])
                if isinstance(stream, Broken):
                    self.assertEqual(counts["sent"], 1)
                if isinstance(stream, BlockingEcho):
                    self.assertGreater(counts["missed_schedule"], 0)

    @unittest.skipUnless(hasattr(os, "timerfd_create"), "Linux/Python 3.13+ required")
    async def test_timerfd_cancellation_closes_descriptor(self):
        loop = asyncio.get_running_loop()
        timer = DeadlineTimer(loop)
        task = asyncio.create_task(timer.wait(loop.time() + 60))
        await asyncio.sleep(0)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        timer.close()
        with self.assertRaises(OSError):
            os.fstat(timer.fd)

    @unittest.skipUnless(hasattr(os, "timerfd_create"), "Linux/Python 3.13+ required")
    async def test_paced_cancellation_drains_tasks_and_closes_timer(self):
        entered, cancelled = asyncio.Event(), asyncio.Event()
        class Cancellable:
            async def exchange(self, payload):
                entered.set()
                try:
                    await asyncio.Future()
                finally:
                    cancelled.set()
        descriptors = []
        create = os.timerfd_create
        def record_descriptor(*args, **kwargs):
            fd = create(*args, **kwargs)
            descriptors.append(fd)
            return fd
        with patch("runner.os.timerfd_create", side_effect=record_descriptor):
            task = asyncio.create_task(paced([Cancellable()], b"x", 100, 60, 60,
                                             pacing="timerfd"))
            await asyncio.wait_for(entered.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(cancelled.is_set())
        self.assertEqual(len(descriptors), 1)
        with self.assertRaises(OSError):
            os.fstat(descriptors[0])

    def test_gke_preserves_server_quota_and_total_offered_rate(self):
        objects = resources("experiment", "image@sha256:abc", 5, 1000, 16,
                            60, 10, time.time() + 120, "point", 1)
        server = objects[1]["spec"]["template"]["spec"]
        client = objects[3]["spec"]["template"]["spec"]
        self.assertEqual(server["nodeSelector"], {"benchmark-role": "server"})
        self.assertEqual(client["nodeSelector"], {"benchmark-role": "client"})
        self.assertEqual(server["containers"][0]["resources"]["limits"]["cpu"], "1")
        self.assertNotIn("cpu", client["containers"][0]["resources"]["limits"])
        arguments = client["containers"][0]["args"]
        self.assertEqual(float(arguments[arguments.index("--rate") + 1]) * 5, 1000)
        self.assertEqual(objects[3]["spec"]["parallelism"], 5)
        self.assertTrue(client["affinity"]["podAntiAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"])

    def test_gke_can_change_client_pacing_without_changing_server(self):
        objects = resources("experiment", "server@sha256:abc", 1, 1850, 16,
                            60, 10, time.time() + 120, "point", 1,
                            client_image="client@sha256:def", pacing="timerfd")
        server = objects[1]["spec"]["template"]["spec"]["containers"][0]
        client = objects[3]["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual(server["image"], "server@sha256:abc")
        self.assertEqual(client["image"], "client@sha256:def")
        self.assertNotIn("--pacing", server["args"])
        self.assertEqual(client["args"][-2:], ["--pacing", "timerfd"])

    def test_cpu_uses_container_counter_and_denominator(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "cpu.max").write_text("200000 100000")
            (root / "cpu.stat").write_text("usage_usec 400000\nthrottled_usec 1000\n")
            meter = CpuMeter("container", 2, root)
            before = meter.sample()
            after = dict(before, monotonic=before["monotonic"] + 1, cpu_seconds=.8)
            self.assertAlmostEqual(cpu_between(before, after)["utilization_percent"], 20)
            with self.assertRaises(ValueError):
                CpuMeter("container", 1, root)
            with self.assertRaises(ValueError):
                cpu_between(before, dict(after, instance="restarted"))

    def test_report_rejects_missing_and_duplicate_clients(self):
        minimal = dict(schema=1, run_id="run", client_id="0")
        with self.assertRaises(ValueError):
            summarize([minimal], 5)
        with self.assertRaises(ValueError):
            summarize([minimal, minimal], 2)

    def test_report_does_not_add_server_cpu_per_client(self):
        sample = dict(instance="server", scope="container", cpus=1,
                      monotonic=10., cpu_seconds=1., throttled_seconds=0.)
        result = dict(schema=1, run_id="run", client_id="0", server={}, adapter={"transport": "test"},
                      runner_sha256="a", adapter_sha256="b", payload_bytes=1024, streams=16,
                      duration_seconds=1, warmup_seconds=1, timeout_seconds=1, repetition=1,
                      target_qps=10, start_epoch=100,
                      server_cpu_before=sample,
                      server_cpu_after=dict(sample, monotonic=11., cpu_seconds=1.2),
                      counts=dict(offered=10, sent=10, completed=10, completed_in_window=10,
                                  missed_schedule=0, missed_concurrency=0, errors=0),
                      actual_qps=10, client_cpu_seconds=.1, client_elapsed_seconds=1,
                      rtt_ms=dict(p50=1, p99=2), scheduled_response_ms=dict(p99=3))
        second = json.loads(json.dumps(result))
        second["client_id"] = "1"
        second["pacing"] = "timerfd"
        with self.assertRaises(ValueError):
            summarize([result, second], 2)
        second["pacing"] = "spin"
        row = summarize([result, second], 2)[0]
        self.assertEqual(row["actual_qps"], 20)
        self.assertAlmostEqual(row["server_cpu"]["utilization_percent"], 20)
        self.assertTrue(row["cpu20_observation"])
        result["counts"]["missed_schedule"] = 2
        self.assertFalse(summarize([result], 1)[0]["cpu20_observation"])
        result["counts"]["missed_schedule"] = 0
        result["server_cpu_before"]["scope"] = "process"
        result["server_cpu_after"]["scope"] = "process"
        row = summarize([result], 1)[0]
        self.assertFalse(row["cpu20_observation"])


if __name__ == "__main__":
    unittest.main()
