output "cluster_name" {
  description = "Benchmark cluster name."
  value       = google_container_cluster.benchmark.name
}

output "web_stream_image_repository" {
  description = "Docker image repository URL, before the image name/tag."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.web_stream.repository_id}"
}

output "credentials_command" {
  description = "Fetch operator credentials through the IAM-authenticated DNS endpoint."
  value       = "gcloud container clusters get-credentials ${var.name} --project ${var.project_id} --zone ${var.zone} --dns-endpoint"
}
