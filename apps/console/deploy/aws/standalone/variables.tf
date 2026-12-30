variable "aws_profile" {
  description = "AWS CLI profile used by Terraform. Set it to null to use the ambient credentials (environment, instance role)."
  type        = string
  default     = "ravi-standalone"
}

variable "aws_region" {
  description = "AWS region. The region of the standalone proof; iam-policy.json names it."
  type        = string
  default     = "us-east-2"
}

variable "name" {
  description = "Name prefix for every resource and the host name of the machine."
  type        = string
  default     = "ravi-standalone"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.name))
    error_message = "name must be 2-31 lowercase letters, digits or dashes, starting with a letter."
  }
}

variable "instance_type" {
  description = "EC2 instance type. t3.large (2 vCPU, 8 GiB) fits Console, Postgres, Keycloak, Caddy and Ravi."
  type        = string
  default     = "t3.large"
}

variable "root_volume_gb" {
  description = "Size of the encrypted gp3 root volume, in GiB. Holds Docker images, Postgres data and the Ravi state."
  type        = number
  default     = 60

  validation {
    condition     = var.root_volume_gb >= 30 && var.root_volume_gb <= 1000
    error_message = "root_volume_gb must be between 30 and 1000."
  }
}

variable "admin_cidrs" {
  description = "IPv4 CIDRs allowed to reach SSH (22), the Console (443) and the IdP (8443), in addition to the detected operator IP. Never the whole internet."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for c in var.admin_cidrs :
      can(cidrnetmask(c)) && try(tonumber(split("/", c)[1]) >= 16, false)
    ])
    error_message = "Every admin_cidrs entry must be an IPv4 CIDR no wider than /16, for example 203.0.113.7/32."
  }
}

variable "detect_operator_ip" {
  description = "Allow the public IP of the machine running Terraform (looked up at checkip.amazonaws.com). Turn it off to use only admin_cidrs."
  type        = bool
  default     = true
}

variable "ssh_public_key_path" {
  description = "File with the SSH public key installed on the machine when it is created. Used when ssh_public_key is null. A later change does not reach the running machine: see the README to rotate a key."
  type        = string
  default     = "~/.ssh/ravi_standalone_ed25519.pub"
}

variable "ssh_public_key" {
  description = "SSH public key text, installed on the machine when it is created. Overrides ssh_public_key_path. A later change does not reach the running machine: see the README to rotate a key."
  type        = string
  default     = null
}

variable "ami_id" {
  description = "The image of the machine: Canonical Ubuntu 24.04 amd64 (noble, 2026-12-29) in us-east-2, the one iam-policy.json allows. Null picks the latest Canonical Ubuntu 24.04 amd64 at creation (then pin that id in the policy). Later AMI releases never replace the machine."
  type        = string
  default     = "ami-0be55ff1a61ce4469"
}

variable "subnet_id" {
  description = "Subnet for the machine. Null picks a default-VPC subnet in a zone that offers instance_type."
  type        = string
  default     = null
}

variable "tags" {
  description = "Extra tags for every resource. Not Project: iam-policy.json lets Terraform change or remove only what carries it."
  type        = map(string)
  default     = {}

  validation {
    condition     = !contains(keys(var.tags), "Project")
    error_message = "The Project tag is how iam-policy.json recognises what this module may change or remove: do not set it in tags."
  }
}
