# Python streaming benchmark

Run fixed-rate plaintext echo workloads with persistent connections and a
1,024-byte application payload. Linux/Python 3.13+ clients use timerfd to wait
for deadlines without busy yielding in the event loop.

- `runner.py`: server/client entry point, scheduling, and CPU telemetry.
- `webstream.py`: echo adapter using the public asyncio API.
- `local.py`: local smoke runs with process CPU accounting.
- `gke.py`: render or run workloads in an existing Kubernetes cluster.
- `infra/`: provision a dedicated GKE environment with Terraform.
- `report.py`: validate complete client groups and create standalone HTML reports.

See the [benchmark guide](../docs/benchmarking.md) for usage and measurement
semantics. Run accounting and failure-path tests from the repository root:

```sh
python3 -m unittest discover -s web-stream/python/benchmark -p 'test_*.py' -v
```
