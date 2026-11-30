# Dedicated GKE benchmark environment

Terraform creates an isolated zonal cluster with separate system, server, and
client node pools, private nodes, NAT, and a Docker Artifact Registry repository.
The node labels and taints match `benchmark/gke.py`.

`project_id` is required. Copy `terraform.tfvars.example` to `terraform.tfvars`
and adjust environment settings before planning. Optional remote-state settings
are in `backend.tf.example`; local settings and state are ignored.

See the [benchmark guide](../../docs/benchmarking.md#provision-a-dedicated-gke-environment)
for setup, state handling, credentials, and teardown. Terraform 1.7+ is required;
`terraform test` uses mocked providers and does not create cloud resources.
