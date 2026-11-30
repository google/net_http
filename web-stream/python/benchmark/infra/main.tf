provider "google" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}

resource "google_project_service" "apis" {
  for_each = toset([
    "compute.googleapis.com", "container.googleapis.com",
    "artifactregistry.googleapis.com", "iam.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

resource "google_compute_network" "benchmark" {
  name                    = var.name
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}
resource "google_compute_subnetwork" "benchmark" {
  name                     = var.name
  region                   = var.region
  network                  = google_compute_network.benchmark.id
  ip_cidr_range            = var.network_cidrs.nodes
  private_ip_google_access = true
  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = var.network_cidrs.pods
  }
  secondary_ip_range {
    range_name    = "services"
    ip_cidr_range = var.network_cidrs.services
  }
}
resource "google_compute_router" "benchmark" {
  name    = var.name
  region  = var.region
  network = google_compute_network.benchmark.id
}
resource "google_compute_router_nat" "benchmark" {
  name                               = var.name
  router                             = google_compute_router.benchmark.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"
  subnetwork {
    name                    = google_compute_subnetwork.benchmark.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }
}

resource "google_service_account" "nodes" {
  account_id   = "${var.name}-nodes"
  display_name = "Dedicated streaming benchmark nodes"
  depends_on   = [google_project_service.apis]
}
resource "google_project_iam_member" "node_roles" {
  for_each = toset([
    "roles/container.defaultNodeServiceAccount",
    "roles/artifactregistry.reader",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.nodes.email}"
}
resource "google_artifact_registry_repository" "web_stream" {
  location      = var.region
  repository_id = var.image_repository_id
  format        = "DOCKER"
  depends_on    = [google_project_service.apis]
}

resource "google_container_cluster" "benchmark" {
  name                     = var.name
  location                 = var.zone
  remove_default_node_pool = true
  initial_node_count       = 1
  deletion_protection      = var.deletion_protection
  network                  = google_compute_network.benchmark.id
  subnetwork               = google_compute_subnetwork.benchmark.id
  networking_mode          = "VPC_NATIVE"
  datapath_provider        = "ADVANCED_DATAPATH"
  release_channel { channel = "REGULAR" }
  ip_allocation_policy {
    cluster_secondary_range_name  = "pods"
    services_secondary_range_name = "services"
  }
  private_cluster_config {
    enable_private_nodes   = true
    master_ipv4_cidr_block = var.network_cidrs.control_plane
  }
  # Management access uses Google IAM, without a client IP allowlist or
  # cross-VPC routing from the operator's GCE instance to the control plane.
  control_plane_endpoints_config {
    dns_endpoint_config {
      allow_external_traffic    = true
      enable_k8s_tokens_via_dns = false
      enable_k8s_certs_via_dns  = false
    }
    ip_endpoints_config { enabled = false }
  }
  workload_identity_config { workload_pool = "${var.project_id}.svc.id.goog" }
  # Temporary default pool must also avoid the project's default Compute SA.
  node_config {
    machine_type    = var.system_node.machine_type
    disk_type       = var.system_node.disk_type
    service_account = google_service_account.nodes.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    disk_size_gb    = var.system_node.disk_size_gb
  }
  lifecycle {
    # After removing the bootstrap pool, GKE projects a remaining pool into
    # this legacy field. Manage all real node configs through node_pool below.
    ignore_changes = [node_config]
  }
  depends_on = [google_project_service.apis, google_project_iam_member.node_roles,
  google_compute_router_nat.benchmark]
}

locals {
  pools = {
    system = merge(var.system_node, { count = 1 })
    server = merge(var.benchmark_node, { count = 1 })
    client = merge(var.benchmark_node, { count = var.client_nodes })
  }
}
resource "google_container_node_pool" "benchmark" {
  for_each       = local.pools
  name           = each.key
  location       = var.zone
  cluster        = google_container_cluster.benchmark.name
  node_count     = each.value.count
  node_locations = [var.zone]
  node_config {
    machine_type    = each.value.machine_type
    image_type      = "COS_CONTAINERD"
    disk_type       = each.value.disk_type
    disk_size_gb    = each.value.disk_size_gb
    service_account = google_service_account.nodes.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    labels          = { "benchmark-role" = each.key }
    workload_metadata_config { mode = "GKE_METADATA" }
    dynamic "taint" {
      for_each = each.key == "system" ? [] : [each.key]
      content {
        key    = "benchmark-role"
        value  = taint.value
        effect = "NO_SCHEDULE"
      }
    }
  }
  management {
    auto_repair  = true
    auto_upgrade = true
  }
}
