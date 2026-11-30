variable "project_id" {
  description = "GCP project that owns the benchmark resources; must be supplied by the operator."
  type        = string
  validation {
    condition     = length(trimspace(var.project_id)) > 0
    error_message = "project_id must not be empty."
  }
}

variable "region" {
  description = "Region for the subnet, NAT, and Artifact Registry repository."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "Cluster and node-pool zone; choose a zone within region with capacity for the node types."
  type        = string
  default     = "us-central1-a"
}

variable "name" {
  description = "Resource name prefix, unique in the project; at most 24 characters to fit the node service-account ID."
  type        = string
  default     = "stream-benchmark"
  validation {
    condition     = length(var.name) <= 24 && can(regex("^[a-z]([a-z0-9-]*[a-z0-9])?$", var.name))
    error_message = "name must be 1-24 lowercase letters/digits/hyphens, start with a letter, and end with a letter or digit."
  }
}

variable "image_repository_id" {
  description = "Docker Artifact Registry repository to create in region; import it first if it already exists."
  type        = string
  default     = "web-stream"
}

variable "network_cidrs" {
  description = "Non-overlapping IPv4 ranges; review against any networks that may be routed or peered with this VPC."
  type = object({
    nodes         = optional(string, "10.70.0.0/20")
    pods          = optional(string, "10.72.0.0/14")
    services      = optional(string, "10.80.0.0/20")
    control_plane = optional(string, "172.20.0.0/28")
  })
  default = {}
  validation {
    condition     = alltrue([for cidr in values(var.network_cidrs) : can(cidrnetmask(cidr))])
    error_message = "All network_cidrs values must be valid IPv4 CIDRs."
  }
  validation {
    condition     = endswith(var.network_cidrs.control_plane, "/28")
    error_message = "The control_plane CIDR must have a /28 prefix."
  }
}

variable "benchmark_node" {
  description = "Shared server/client VM and boot-disk settings; select a disk type supported by the machine family."
  type = object({
    machine_type = optional(string, "c4-standard-2")
    disk_type    = optional(string, "hyperdisk-balanced")
    disk_size_gb = optional(number, 50)
  })
  default = {}
  validation {
    condition     = var.benchmark_node.disk_size_gb > 0 && floor(var.benchmark_node.disk_size_gb) == var.benchmark_node.disk_size_gb
    error_message = "benchmark_node.disk_size_gb must be a positive integer."
  }
}

variable "system_node" {
  description = "System and temporary bootstrap pool VM/disk settings."
  type = object({
    machine_type = optional(string, "e2-standard-2")
    disk_type    = optional(string, "pd-balanced")
    disk_size_gb = optional(number, 50)
  })
  default = {}
  validation {
    condition     = var.system_node.disk_size_gb > 0 && floor(var.system_node.disk_size_gb) == var.system_node.disk_size_gb
    error_message = "system_node.disk_size_gb must be a positive integer."
  }
}

variable "client_nodes" {
  description = "One node per concurrent benchmark client; server and system pools each have one node."
  type        = number
  default     = 1
  validation {
    condition     = var.client_nodes >= 1 && floor(var.client_nodes) == var.client_nodes
    error_message = "client_nodes must be a positive integer."
  }
}

variable "deletion_protection" {
  description = "GKE deletion protection; set false and apply before intentional teardown."
  type        = bool
  default     = true
}
