mock_provider "google" {}

variables {
  project_id = "test-benchmark-project"
}

run "default_isolated_layout" {
  command = plan

  assert {
    condition = (
      google_container_node_pool.benchmark["server"].node_count == 1 &&
      google_container_node_pool.benchmark["client"].node_count == 1 &&
      google_container_node_pool.benchmark["system"].node_count == 1 &&
      google_container_node_pool.benchmark["server"].node_config[0].labels["benchmark-role"] == "server" &&
      google_container_node_pool.benchmark["client"].node_config[0].taint[0].effect == "NO_SCHEDULE"
    )
    error_message = "Default pools must remain compatible with the benchmark's node placement."
  }

  assert {
    condition = (
      google_container_cluster.benchmark.private_cluster_config[0].enable_private_nodes &&
      !google_container_cluster.benchmark.control_plane_endpoints_config[0].ip_endpoints_config[0].enabled &&
      !google_container_cluster.benchmark.control_plane_endpoints_config[0].dns_endpoint_config[0].enable_k8s_tokens_via_dns &&
      !google_container_cluster.benchmark.control_plane_endpoints_config[0].dns_endpoint_config[0].enable_k8s_certs_via_dns &&
      google_container_cluster.benchmark.deletion_protection
    )
    error_message = "Private nodes, IAM-only DNS management, and deletion protection must remain enabled."
  }
}

run "custom_environment" {
  command = plan
  variables {
    project_id          = "another-benchmark-project"
    name                = "custom-benchmark"
    region              = "europe-west1"
    zone                = "europe-west1-b"
    image_repository_id = "custom-images"
    client_nodes        = 5
    network_cidrs = {
      nodes         = "10.90.0.0/20"
      pods          = "10.92.0.0/14"
      services      = "10.100.0.0/20"
      control_plane = "172.21.0.0/28"
    }
    benchmark_node = {
      machine_type = "n2-standard-2"
      disk_type    = "pd-balanced"
      disk_size_gb = 80
    }
    system_node = { disk_size_gb = 60 }
  }

  assert {
    condition = (
      google_compute_subnetwork.benchmark.region == "europe-west1" &&
      google_compute_subnetwork.benchmark.ip_cidr_range == "10.90.0.0/20" &&
      toset([for range in google_compute_subnetwork.benchmark.secondary_ip_range : range.ip_cidr_range]) == toset(["10.92.0.0/14", "10.100.0.0/20"]) &&
      google_container_cluster.benchmark.private_cluster_config[0].master_ipv4_cidr_block == "172.21.0.0/28"
    )
    error_message = "All network ranges and location settings must come from this environment."
  }

  assert {
    condition = alltrue([for role in ["server", "client"] :
      google_container_node_pool.benchmark[role].node_config[0].machine_type == "n2-standard-2" &&
      google_container_node_pool.benchmark[role].node_config[0].disk_type == "pd-balanced" &&
      google_container_node_pool.benchmark[role].node_config[0].disk_size_gb == 80
    ]) && google_container_node_pool.benchmark["client"].node_count == 5 && google_container_node_pool.benchmark["system"].node_config[0].disk_size_gb == 60
    error_message = "Custom VM/disk settings must apply consistently to both benchmark pools."
  }

  assert {
    condition = (
      google_service_account.nodes.account_id == "custom-benchmark-nodes" &&
      google_artifact_registry_repository.web_stream.repository_id == "custom-images" &&
      output.web_stream_image_repository == "europe-west1-docker.pkg.dev/another-benchmark-project/custom-images" &&
      output.credentials_command == "gcloud container clusters get-credentials custom-benchmark --project another-benchmark-project --zone europe-west1-b --dns-endpoint"
    )
    error_message = "Names, repository URLs, and credential instructions must not depend on a specific project."
  }
}

run "invalid_control_plane_prefix" {
  command = plan
  variables {
    network_cidrs = { control_plane = "172.21.0.0/24" }
  }
  expect_failures = [var.network_cidrs]
}
