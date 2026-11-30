# Python streaming benchmarks

The benchmark uses the public asyncio API to send and echo binary messages over
persistent plaintext connections. It reports actual QPS, latency, send timing,
and CPU usage. The default payload is 1,024 bytes in each direction, with 16
connections and one outstanding echo per connection. It measures the Python API
and native transport together; ASGI and FastAPI are outside this workload.

## Scheduling and measurements

Clients use an absolute monotonic schedule, independent of replies. Default
`--pacing timerfd` uses a one-shot Linux kernel timer registered with
`asyncio.add_reader`; it does not add a polling thread or busy-yield loop.
This requires Linux and Python 3.13+. Unsupported environments fail explicitly;
`--pacing spin` retains coarse sleep followed by busy yielding for controlled
comparisons or older Python versions. The SDK itself keeps its existing Python
version requirements.

Late arrivals are skipped and counted, without accumulating a token backlog.
Arrivals without a free connection are also counted as missed. Failed or timed
out connections are retired. The client validates every echoed payload and does
not retry failed requests. Both pacing modes use the same arrival schedule,
concurrency limits, and accounting.

Connection setup and priming are followed by 10 seconds of warmup immediately
before the common measurement start. The default measurement window is 60
seconds. QPS counts successful replies received inside that fixed window. RTT
starts at actual send, while scheduled response time starts at the intended
arrival time. Results also include send delay and client process/main-thread
CPU time. Outstanding requests are drained after the window for error and
latency accounting.

Timerfd reduces load-generator CPU use but can increase the time between an
intended deadline and actual send. Report scheduling delay and scheduled response
time alongside RTT; low client CPU alone does not demonstrate load validity.

## Local smoke runs

Install web-stream as described in the Python README, then run from
`web-stream/python` with Python 3.13+ on Linux:

```sh
python3 benchmark/local.py --clients 1 --rates 100 1000 \
  --output benchmark/results/local-smoke
```

For a source-tree build, pass `--extension` with the built native module path.
This loads the selected extension and current Python source. Local runs launch
separate server/client processes on one host and use process CPU accounting;
they verify functionality, not isolated container performance. Use a new output
directory for each run; existing results are never overwritten.

`runner.py` also exposes separate `server` and `client` commands. To run outside
a cgroup v2 container, pass `server --cpu-scope process`. A custom transport
adapter may be selected with `runner.py --adapter PATH` or `local.py --adapter
PATH`; it must supply `metadata()`, `connect(target)`, and `serve(host, port)`.

## Container and Kubernetes runs

Prepare a minimal build context, excluding build products, local results,
credentials, and repository metadata:

```sh
python3 benchmark/prepare_webstream.py --output /tmp/webstream-context
docker build -t "$BENCHMARK_IMAGE" /tmp/webstream-context
```

Push the image to your registry and retain its immutable digest. `gke.py` uses
an existing cluster; it does not provision cloud resources. Nodes need the
`benchmark-role` labels `server` and `client`, matching `NoSchedule` taints,
and sufficient allocatable CPU/memory. Server and clients run on distinct nodes;
multiple clients require distinct client nodes. Client pods request 1 CPU
without a CPU limit. The server has a 1-vCPU request and limit.

```sh
python3 benchmark/gke.py --context "$BENCHMARK_CONTEXT" \
  --image "$BENCHMARK_DIGEST" --clients 1 --rates 100 1000 \
  --output benchmark/results/cluster-plan
```

Without `--execute`, this only renders manifests. Use a fresh output directory
and add `--execute` to run. Rates are total QPS divided evenly across clients;
repeat count defaults to three. Both server and client images must include this
benchmark. `--client-image` can select a separate client digest while keeping
the server image fixed during pacing experiments. Compare `--pacing timerfd`
and `--pacing spin` at the same offered rate, alternating order across repeats.

The runner waits for cluster DNS/dataplane readiness and server readiness before
choosing each job's common start time. It saves manifests, pod logs/specifications,
image identities, node versions and boot identities, and per-client JSON. Server
restarts or node changes invalidate a batch. It retains the experiment namespace;
delete that namespace after collecting results.

## CPU accounting and reports

Container CPU usage comes from cgroup v2 `cpu.stat`, including every native and
Python thread in the server container. Utilization is
`100 * CPU seconds / wall seconds / allocated vCPUs`. The configured `cpu.max`
quota must match `--server-cpus`; missing or mismatched accounting is an error.
A 1-vCPU quota is a CPU-time budget, not CPU pinning. Raw telemetry boundaries
are retained; they include a small offset before the load window.

Reports require all expected, distinct clients with matching conditions and a
common measurement start. They sum QPS but count server CPU once across the
combined telemetry interval. Multi-client latency is the worst client percentile,
not a percentile pooled across all requests. Raw input JSON and provenance are
embedded in the standalone HTML report.

A report flags observed 18–22% server CPU points only when CPU scope is
`container`, no CPU throttling or errors occurred, every sent request completed,
missed arrivals were at most 1%, and actual QPS was within 5% of the offered
rate. It never extrapolates a QPS value at 20% CPU from another operating point.
Sweep rates, refine around the desired usage, and repeat candidate points.
