# Python streaming benchmarks

The benchmark uses the public asyncio API to send and echo binary messages over
persistent plaintext connections. It reports actual QPS, latency, send timing,
and CPU usage. The default payload is 1,024 bytes in each direction, with 16
connections and one outstanding echo per connection. It measures the Python API
and native transport together; ASGI and FastAPI are outside this workload.

The web-stream adapter defaults to HTTP/1.1. Set `WEB_STREAM_HTTP_VERSION=2`
on both server and client to select h2c (HTTP/2 prior knowledge); `1.1` selects
the default explicitly. Metadata records the selected version. Each connection
carries one stream; this workload does not exercise HTTP/2 multiplexing. Use the
same SDK build for both versions when comparing protocol costs.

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

## Provision a dedicated GKE environment

`benchmark/infra` creates a dedicated VPC/subnet, private GKE Standard cluster,
Cloud Router/NAT, a node service account, and a Docker Artifact Registry
repository. It does not require an existing network or image repository.
The node labels and taints are compatible with `gke.py`.

| Pool | Nodes | Default machine | Default boot disk |
| --- | ---: | --- | --- |
| system | 1 | e2-standard-2 | 50 GB pd-balanced |
| server | 1 | c4-standard-2 | 50 GB Hyperdisk Balanced |
| client | 1 (`client_nodes`) | c4-standard-2 | 50 GB Hyperdisk Balanced |

System workloads have their own pool; server and clients use separate nodes.
System DaemonSets still consume benchmark-node resources. A C4 vCPU is a hardware
thread, not a dedicated physical core. The server container's 1-vCPU CPU-time
budget is configured by `gke.py`, independently of the node machine type.

The cluster uses the Regular release channel, COS/containerd, and automatic
repair/upgrades. It selects a supported GKE version rather than pinning an old
experiment's version. Save actual node versions and boot identities with each
experiment, and avoid maintenance windows during long measurements.

Terraform 1.7+ and Google Cloud credentials are required. The operator needs
permission to enable APIs, provision the resources, create the node service
account, and grant its project roles. Node roles are
`roles/container.defaultNodeServiceAccount` and `roles/artifactregistry.reader`;
the node account is separate from the operator identity.

From `web-stream/python/benchmark/infra`:

```sh
cp terraform.tfvars.example terraform.tfvars
# Set project_id; adjust region/zone, names, and network ranges as needed.
terraform init
terraform fmt -check
terraform validate
terraform test
terraform plan -out=benchmark.tfplan
# Inspect the saved plan before creating resources.
terraform apply benchmark.tfplan
terraform output -raw credentials_command
terraform output -raw web_stream_image_repository
```

`project_id` has no default and must be supplied explicitly. Other environment
settings are grouped in ignored `terraform.tfvars`:

- `region` and `zone`: choose a matching pair with quota/capacity for the node types.
- `name` and `image_repository_id`: avoid collisions with existing resources.
  The name is limited to 24 characters to fit the derived service-account ID.
- `network_cidrs`: override node, pod, service, and control-plane IPv4 ranges.
  Review them for overlap with each other and any networks that may be routed
  or peered with the benchmark VPC. The control-plane range must be `/28`.
- `benchmark_node` and `system_node`: machine type, compatible disk type, and
  disk size. Server and client share `benchmark_node` settings.
- `client_nodes`: provision one node per simultaneous client. Server/system
  pool sizes remain one each; no autoscaler is configured.

If the chosen image repository already exists, import it into this state before
applying; Terraform otherwise creates a new repository. Set `PROJECT_ID`,
`REGION`, and `REPOSITORY_ID` to match your tfvars, then run:

```sh
terraform import google_artifact_registry_repository.web_stream \
  "projects/$PROJECT_ID/locations/$REGION/repositories/$REPOSITORY_ID"
```

Management uses the GKE DNS endpoint with Google IAM; direct IP endpoints and
DNS-based Kubernetes token/certificate authentication are disabled. The operator
needs `container.clusters.connect` and appropriate IAM/RBAC permissions, plus
DNS/HTTPS access to Google APIs. A source-IP allowlist or VPC peering from the
operator machine is unnecessary. Use `credentials_command` with an isolated
`KUBECONFIG` when keeping benchmark contexts separate.

State defaults to local storage. Keep it outside version control and retain it
for teardown. For shared or durable state, create a separately managed,
access-controlled GCS bucket with object versioning, copy `backend.tf.example`
to ignored `backend.tf`, and set the bucket/prefix before `terraform init`.
Use a distinct prefix per environment. To move existing local state, use
`terraform init -migrate-state`; do not reapply an existing environment from an
empty state. See the [GCS backend documentation](https://developer.hashicorp.com/terraform/language/backend/gcs).
Never put credentials in the tfvars or backend files.

The cluster, workers, NAT, disks, and registry incur costs while provisioned.
Deletion protection defaults to true. For intentional teardown, set
`deletion_protection = false`, review/apply that change, then review a destroy
plan and run `terraform destroy`. API enablement is retained on destroy;
resources imported into this state are managed by it and must be accounted for
when reviewing teardown. Copying these files into an existing deployment does
not move its state or modify its cloud resources.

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
