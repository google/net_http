"""Paced streaming echo benchmark; default pacing requires Linux/Python 3.13+."""

import argparse
import asyncio
from collections import deque
from contextlib import AsyncExitStack
from array import array
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import signal
import sys
import time
import uuid


def load_adapter(path):
    spec = importlib.util.spec_from_file_location("benchmark_transport", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class CpuMeter:
    def __init__(self, scope, cpus, directory):
        self.scope, self.cpus, self.directory = scope, cpus, Path(directory)
        if scope == "container":
            quota, period = (self.directory / "cpu.max").read_text().split()
            if quota == "max" or not math.isclose(int(quota) / int(period), cpus):
                raise ValueError("container CPU quota must match --server-cpus")
        self.instance = str(uuid.uuid4())

    def sample(self):
        sample = dict(instance=self.instance, scope=self.scope, cpus=self.cpus,
                      monotonic=time.monotonic(), epoch=time.time(),
                      cpu_seconds=time.process_time(), throttled_seconds=None)
        if self.scope == "container":
            counters = dict(line.split() for line in
                            (self.directory / "cpu.stat").read_text().splitlines())
            sample["cpu_seconds"] = int(counters["usage_usec"]) / 1e6
            sample["throttled_seconds"] = int(counters["throttled_usec"]) / 1e6
        return sample


def cpu_between(before, after):
    if (before["instance"], before["scope"], before["cpus"]) != (
            after["instance"], after["scope"], after["cpus"]):
        raise ValueError("server restarted or CPU accounting changed")
    elapsed = after["monotonic"] - before["monotonic"]
    used = after["cpu_seconds"] - before["cpu_seconds"]
    if elapsed <= 0 or used < 0:
        raise ValueError("invalid CPU counter interval")
    throttled = None
    if before["throttled_seconds"] is not None:
        throttled = after["throttled_seconds"] - before["throttled_seconds"]
    return dict(scope=before["scope"], allocated_cpus=before["cpus"],
                elapsed_seconds=elapsed, cpu_seconds=used,
                utilization_percent=100 * used / elapsed / before["cpus"],
                throttled_seconds=throttled)


async def snapshot(target):
    host, port = target.rsplit(":", 1)
    reader, writer = await asyncio.open_connection(host.strip("[]"), int(port))
    try:
        writer.write(b"GET /snapshot HTTP/1.0\r\n\r\n")
        await writer.drain()
        data = await reader.read(1024 * 1024)
        # Read until EOF, not merely the first TCP packet.
        while chunk := await reader.read(1024 * 1024):
            data += chunk
            if len(data) > 1024 * 1024:
                raise ValueError("oversized telemetry response")
        headers, body = data.split(b"\r\n\r\n", 1)
        if not headers.startswith(b"HTTP/1.0 200 "):
            raise ValueError("telemetry request failed")
        return json.loads(body)
    finally:
        writer.close()
        await writer.wait_closed()


async def server(args, adapter):
    meter = CpuMeter(args.cpu_scope, args.server_cpus, args.cgroup_dir)
    metadata = dict(adapter=adapter.metadata(), python=sys.version,
                    platform=platform.platform(), hostname=platform.node(),
                    source_sha256=hashlib.sha256(args.adapter.read_bytes()).hexdigest(),
                    runner_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())

    async def control(reader, writer):
        try:
            request = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
            if request.splitlines()[0] != b"GET /snapshot HTTP/1.0":
                writer.write(b"HTTP/1.0 404 Not Found\r\n\r\n")
            else:
                body = json.dumps(dict(cpu=meter.sample(), server=metadata)).encode()
                writer.write(b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n"
                             + f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
            await writer.drain()
        except (ConnectionError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()
            await writer.wait_closed()

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    async with adapter.serve(args.host, args.port):
        async with await asyncio.start_server(control, args.host, args.control_port):
            print(json.dumps(dict(event="ready", server=metadata)), flush=True)
            await stop.wait()


def percentiles(values):
    if not values:
        return {name: None for name in ("p50", "p90", "p99", "max")}
    ordered = sorted(values)
    return {name: ordered[min(len(ordered) - 1, math.ceil(p * len(ordered)) - 1)] * 1000
            for name, p in (("p50", .5), ("p90", .9), ("p99", .99), ("max", 1))}


class DeadlineTimer:
    """One-shot kernel timer, integrated with asyncio without a polling thread."""

    def __init__(self, loop):
        if not hasattr(os, "timerfd_create"):
            raise RuntimeError("timerfd pacing requires Linux and Python 3.13+")
        self.loop, self.future = loop, None
        self.fd = os.timerfd_create(time.CLOCK_MONOTONIC,
                                    flags=os.TFD_NONBLOCK | os.TFD_CLOEXEC)
        try:
            loop.add_reader(self.fd, self.ready)
        except BaseException:
            os.close(self.fd)
            raise

    def ready(self):
        try:
            os.read(self.fd, 8)
        except BlockingIOError:
            return
        if self.future is not None and not self.future.done():
            self.future.set_result(None)

    async def wait(self, due):
        # Convert the loop's clock to CLOCK_MONOTONIC's origin. Each deadline
        # remains absolute; late arrivals are skipped by paced(), never queued.
        while self.loop.time() < due:
            self.future = self.loop.create_future()
            os.timerfd_settime(self.fd, flags=os.TFD_TIMER_ABSTIME,
                               initial=time.monotonic() + due - self.loop.time())
            try:
                await self.future
            finally:
                self.future = None

    def close(self):
        self.loop.remove_reader(self.fd)
        os.close(self.fd)


async def paced(streams, payload, rate, duration, timeout, start=None, pacing="timerfd"):
    """One outstanding message/stream; fixed global schedule, no token backlog."""
    loop = asyncio.get_running_loop()
    start = loop.time() + .01 if start is None else start
    end = start + duration
    total = math.ceil(rate * duration)
    idle = deque(streams)
    pending = set()
    rtt, response, delay = array("d"), array("d"), array("d")
    counts = dict(offered=total, sent=0, completed=0, completed_in_window=0,
                  missed_schedule=0, missed_concurrency=0, errors=0)
    failures = []
    if pacing not in ("spin", "timerfd"):
        raise ValueError("unknown pacing backend")
    timer = DeadlineTimer(loop) if pacing == "timerfd" else None

    async def exchange(stream, due):
        sent = loop.time()
        delay.append(sent - due)
        try:
            reply = await asyncio.wait_for(stream.exchange(payload), timeout)
            received = loop.time()
            if reply != payload:
                raise ValueError("echo payload mismatch")
            counts["completed"] += 1
            counts["completed_in_window"] += int(received < end)
            rtt.append(received - sent)
            response.append(received - due)
            idle.append(stream)
        except Exception as error:
            counts["errors"] += 1
            if len(failures) < 5:
                failures.append(repr(error))
            # A timed-out/broken stream is never reused.

    index = 0
    try:
        while index < total:
            due = start + index / rate
            if timer is not None:
                await timer.wait(due)
            else:
                # Preserve the original busy-yield backend for controlled A/B.
                await asyncio.sleep(max(0, due - loop.time() - .001))
                while loop.time() < due:
                    await asyncio.sleep(0)
            now = loop.time()
            if now >= end:
                counts["missed_schedule"] += total - index
                break
            current = min(total - 1, int((now - start) * rate))
            counts["missed_schedule"] += max(0, current - index)
            index = max(current, index)
            due = start + index / rate
            if idle:
                counts["sent"] += 1
                task = asyncio.create_task(exchange(idle.popleft(), due))
                pending.add(task)
                task.add_done_callback(pending.discard)
            else:
                counts["missed_concurrency"] += 1
            index += 1
        await asyncio.sleep(max(0, end - loop.time()))
        # Return at the window boundary; drain separately after CPU snapshot.
        return counts, failures, rtt, response, delay, pending
    except BaseException:
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        raise
    finally:
        if timer is not None:
            timer.close()


async def client(args, adapter):
    payload = bytes((i % 251 for i in range(args.payload_bytes)))
    async with AsyncExitStack() as stack:
        streams = [await stack.enter_async_context(adapter.connect(args.target))
                   for _ in range(args.streams)]
        # Include initial stream creation/HTTP handshakes in warmup only.
        for stream in streams:
            if await asyncio.wait_for(stream.exchange(payload), args.timeout) != payload:
                raise ValueError("priming echo mismatch")
        loop = asyncio.get_running_loop()
        start = None
        warmup_start = None
        if args.start_at:
            start = loop.time() + args.start_at - time.time()
            # Reserve only a short telemetry boundary after warmup, rather
            # than warming up immediately and idling until a distant start.
            warmup_start = start - args.warmup - .1
            if warmup_start - loop.time() < .05:
                raise ValueError("--start-at must allow connection setup and warmup")
            await asyncio.sleep(warmup_start - loop.time())
        warmup = await paced(streams, payload, args.rate, args.warmup, args.timeout,
                             warmup_start, args.pacing)
        await asyncio.gather(*warmup[-1])
        if warmup[0]["errors"]:
            raise RuntimeError(f"warmup failed: {warmup[1]}")
        start = loop.time() + .2 if start is None else start
        if start - loop.time() < .05:
            raise ValueError("--start-at must allow connection setup and warmup")
        await asyncio.sleep(max(0, start - loop.time() - .05))
        before = await asyncio.wait_for(snapshot(args.control), args.timeout)
        if loop.time() >= start:
            raise ValueError("telemetry took too long; measurement start missed")
        client_cpu = time.process_time()
        client_main_cpu = time.thread_time()
        client_wall = time.monotonic()
        data = await paced(streams, payload, args.rate, args.duration, args.timeout, start,
                           args.pacing)
        counts, failures, rtt, response, delay, pending = data
        try:
            after = await asyncio.wait_for(snapshot(args.control), args.timeout)
        finally:
            await asyncio.gather(*pending)
        client_used = time.process_time() - client_cpu
        client_main_used = time.thread_time() - client_main_cpu
        client_elapsed = time.monotonic() - client_wall
        if before["server"] != after["server"]:
            raise ValueError("server metadata changed during measurement")
        result = dict(schema=1, run_id=args.run_id, client_id=args.client_id,
                      repetition=args.repetition, start_epoch=args.start_at or
                      (time.time() - (loop.time() - start)),
                      adapter=adapter.metadata(), server=before["server"],
                      target=args.target, server_control=args.control,
                      payload_bytes=args.payload_bytes, streams=args.streams,
                      target_qps=args.rate, duration_seconds=args.duration,
                      pacing=args.pacing,
                      warmup_seconds=args.warmup, timeout_seconds=args.timeout,
                      counts=counts, errors=failures,
                      actual_qps=counts["completed_in_window"] / args.duration,
                      server_cpu=cpu_between(before["cpu"], after["cpu"]),
                      server_cpu_before=before["cpu"], server_cpu_after=after["cpu"],
                      client_cpu_seconds=client_used, client_elapsed_seconds=client_elapsed,
                      client_main_cpu_seconds=client_main_used,
                      rtt_ms=percentiles(rtt), scheduled_response_ms=percentiles(response),
                      schedule_delay_ms=percentiles(delay),
                      client_python=sys.version, client_hostname=platform.node(),
                      runner_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                      adapter_sha256=hashlib.sha256(args.adapter.read_bytes()).hexdigest())
    encoded = json.dumps(result, allow_nan=False)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x") as output:
            output.write(encoded + "\n")
    print(encoded)
    return int(counts["errors"] > 0)


def positive(value):
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("must be finite and positive")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--adapter", type=Path, default=Path(__file__).with_name("webstream.py"))
    parser.add_argument("--extension", type=Path, help="Load a source-tree web-stream extension")
    sub = parser.add_subparsers(dest="mode", required=True)
    serve = sub.add_parser("server")
    serve.add_argument("--host", default="0.0.0.0")
    serve.add_argument("--port", type=int, default=8080)
    serve.add_argument("--control-port", type=int, default=8081)
    serve.add_argument("--server-cpus", type=positive, default=1)
    serve.add_argument("--cpu-scope", choices=("container", "process"), default="container")
    serve.add_argument("--cgroup-dir", default="/sys/fs/cgroup")
    load = sub.add_parser("client")
    load.add_argument("--target", default="127.0.0.1:8080")
    load.add_argument("--control", default="127.0.0.1:8081")
    load.add_argument("--rate", type=positive, required=True, help="QPS for this client")
    load.add_argument("--streams", type=int, default=16)
    load.add_argument("--pacing", choices=("spin", "timerfd"), default="timerfd",
                      help="spin preserves the baseline; timerfd needs Linux/Python 3.13+")
    load.add_argument("--payload-bytes", type=int, default=1024)
    load.add_argument("--duration", type=positive, default=60)
    load.add_argument("--warmup", type=positive, default=10)
    load.add_argument("--timeout", type=positive, default=5)
    load.add_argument("--start-at", type=positive, help="Measurement start, Unix epoch seconds")
    load.add_argument("--run-id", default=str(uuid.uuid4()))
    load.add_argument("--client-id", default="0")
    load.add_argument("--repetition", type=int, default=1)
    load.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.mode == "client" and (args.streams < 1 or args.payload_bytes < 1):
        parser.error("streams and payload size must be positive")
    if args.extension:
        spec = importlib.util.spec_from_file_location("web_stream_ext", args.extension.resolve())
        extension = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(extension)
        sys.modules["web_stream.web_stream_ext"] = extension
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    adapter = load_adapter(args.adapter)
    if args.mode == "server":
        asyncio.run(server(args, adapter))
        return 0
    return asyncio.run(client(args, adapter))


if __name__ == "__main__":
    sys.exit(main())
