"""Run local smoke experiments and generate a report; CPU scope is process."""

import argparse
import asyncio
import json
from pathlib import Path
import socket
import sys
import time
import uuid

from report import render, summarize

ROOT = Path(__file__).resolve().parent


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


async def run(args):
    args.output.mkdir(parents=True, exist_ok=False)
    transports = [("web-stream", ROOT / "webstream.py")]
    if args.adapter:
        transports = [(args.adapter.stem, args.adapter.resolve())]
    results = []
    failed = False
    for name, adapter in transports:
        base = [sys.executable, str(ROOT / "runner.py"), "--adapter", str(adapter)]
        if name == "web-stream" and args.extension:
            base += ["--extension", str(args.extension.resolve())]
        port, control = free_port(), free_port()
        while control == port:
            control = free_port()
        with (args.output / f"{name}-server.log").open("w") as log:
            process = await asyncio.create_subprocess_exec(
                *base, "server", "--host", "127.0.0.1", "--port", str(port),
                "--control-port", str(control), "--cpu-scope", "process",
                stdout=asyncio.subprocess.PIPE, stderr=log)
            try:
                async def ready():
                    while line := await process.stdout.readline():
                        log.write(line.decode())
                        if json.loads(line).get("event") == "ready":
                            return
                    raise RuntimeError(f"{name}: server exited; see server log")
                await asyncio.wait_for(ready(), 20)
                for rate in args.rates:
                    for repetition in range(1, args.repeats + 1):
                        run_id = f"{name}-{rate:g}-{repetition}-{uuid.uuid4().hex[:6]}"
                        start_at = time.time() + args.warmup + 3
                        async def one_client(index):
                            output = args.output / f"{run_id}-client-{index}.json"
                            command = base + ["client", "--target", f"127.0.0.1:{port}",
                                              "--control", f"127.0.0.1:{control}",
                                              "--rate", str(rate / args.clients),
                                              "--streams", str(args.streams),
                                              "--pacing", args.pacing,
                                              "--warmup", str(args.warmup),
                                              "--duration", str(args.duration),
                                              "--start-at", str(start_at), "--run-id", run_id,
                                              "--client-id", str(index), "--repetition", str(repetition),
                                              "--output", str(output)]
                            with output.with_suffix(".log").open("w") as client_log:
                                client = await asyncio.create_subprocess_exec(
                                    *command, stdout=client_log, stderr=client_log)
                                try:
                                    code = await asyncio.wait_for(client.wait(),
                                                                 args.warmup + args.duration + 45)
                                finally:
                                    if client.returncode is None:
                                        client.kill()
                                        await client.wait()
                            if not output.exists():
                                raise RuntimeError(f"{run_id}: client {index} failed; see {output.with_suffix('.log')}")
                            return code, json.loads(output.read_text())
                        clients = await asyncio.gather(*(one_client(i) for i in range(args.clients)))
                        failed |= any(code != 0 for code, _ in clients)
                        results.extend(result for _, result in clients)
                        print(f"{run_id}: {sum(result['actual_qps'] for _, result in clients):.1f} QPS", flush=True)
            finally:
                if process.returncode is None:
                    process.terminate()
                    try:
                        await asyncio.wait_for(process.wait(), 10)
                    except asyncio.TimeoutError:
                        process.kill()
                        await process.wait()
    rows = summarize(results, args.clients)
    (args.output / "report.html").write_text(render(rows, results))
    print(args.output / "report.html")
    return int(failed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--adapter", type=Path, help="Override the default echo transport adapter")
    parser.add_argument("--extension", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--rates", nargs="+", type=float, default=[100, 1000])
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--clients", type=int, default=1)
    parser.add_argument("--streams", type=int, default=16)
    parser.add_argument("--pacing", choices=("spin", "timerfd"), default="timerfd")
    parser.add_argument("--duration", type=float, default=2)
    parser.add_argument("--warmup", type=float, default=1)
    args = parser.parse_args()
    if min(args.clients, args.streams, args.repeats, args.duration, args.warmup, *args.rates) <= 0:
        parser.error("counts, rates, and durations must be positive")
    return asyncio.run(run(args))


if __name__ == "__main__":
    sys.exit(main())
