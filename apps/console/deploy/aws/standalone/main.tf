# One Ubuntu 24.04 machine for the Ravi standalone proof: Console, IdP and Ravi
# on the same host, reached by IP. No VPC of its own, no load balancer, no DNS.
# The machine is plain on purpose: Docker and the stack come from the standalone
# installer and Ravi from its signed release, so the proof starts on a clean box.

locals {
  tags = merge(
    {
      Project   = "ravi-standalone"
      ManagedBy = "terraform"
      Purpose   = "standalone-proof"
    },
    var.tags,
  )

  # Who may reach the machine: the detected operator IP plus admin_cidrs.
  operator_ip   = var.detect_operator_ip ? trimspace(data.http.operator_ip[0].response_body) : ""
  operator_cidr = local.operator_ip == "" ? "" : "${local.operator_ip}/32"
  admin_cidrs   = distinct(compact(concat(var.admin_cidrs, [local.operator_cidr])))

  # SSH for the administrator, 443 for the Console, 8443 for the IdP (the
  # browser is redirected there during login).
  admin_ports = [22, 443, 8443]
  admin_rules = {
    for pair in setproduct(local.admin_ports, local.admin_cidrs) :
    "${pair[0]}-${pair[1]}" => { port = pair[0], cidr = pair[1] }
  }

  ssh_public_key = var.ssh_public_key != null ? var.ssh_public_key : try(file(pathexpand(var.ssh_public_key_path)), "")
  ami_id         = var.ami_id != null ? var.ami_id : data.aws_ami.ubuntu[0].id
  subnet_id      = var.subnet_id != null ? var.subnet_id : sort(data.aws_subnets.default[0].ids)[0]
}

# --- Lookups ----------------------------------------------------------------

data "http" "operator_ip" {
  count = var.detect_operator_ip ? 1 : 0

  url = "https://checkip.amazonaws.com"

  lifecycle {
    postcondition {
      condition     = self.status_code == 200
      error_message = "Could not detect this machine's public IP (checkip.amazonaws.com answered ${self.status_code}). Set admin_cidrs and detect_operator_ip = false."
    }
  }
}

# Canonical's Ubuntu 24.04 LTS (noble), amd64, gp3 root. Resolved once, at creation.
data "aws_ami" "ubuntu" {
  count = var.ami_id == null ? 1 : 0

  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "architecture"
    values = ["x86_64"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

data "aws_ec2_instance_type_offerings" "this" {
  location_type = "availability-zone"

  filter {
    name   = "instance-type"
    values = [var.instance_type]
  }
}

data "aws_vpc" "default" {
  count   = var.subnet_id == null ? 1 : 0
  default = true
}

data "aws_subnets" "default" {
  count = var.subnet_id == null ? 1 : 0

  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default[0].id]
  }

  filter {
    name   = "default-for-az"
    values = ["true"]
  }

  filter {
    name   = "availability-zone"
    values = data.aws_ec2_instance_type_offerings.this.locations
  }
}

data "aws_subnet" "selected" {
  id = local.subnet_id
}

# --- Network ----------------------------------------------------------------

# A fixed address: the CA, the IdP issuer and the Console origin are all tied
# to it, so it must survive a stop/start.
resource "aws_eip" "this" {
  domain = "vpc"

  tags = { Name = var.name }
}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-"
  description = "Ravi standalone: SSH, Console (443) and IdP (8443) from the administrator only"
  vpc_id      = data.aws_subnet.selected.vpc_id

  tags = { Name = var.name }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = length(local.admin_cidrs) > 0
      error_message = "No administrator address: set admin_cidrs or leave detect_operator_ip = true."
    }

    precondition {
      condition     = alltrue([for c in local.admin_cidrs : can(cidrnetmask(c))])
      error_message = "The detected operator IP is not a valid IPv4 address (${local.operator_ip}). Set admin_cidrs and detect_operator_ip = false."
    }
  }
}

resource "aws_vpc_security_group_ingress_rule" "admin" {
  for_each = local.admin_rules

  security_group_id = aws_security_group.this.id
  cidr_ipv4         = each.value.cidr
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  description       = "${each.value.port} from the administrator"
}

# Terraform removes the default allow-all egress rule, so it is declared.
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
  description       = "Outbound: packages, container images, model providers"
}

# --- Machine ----------------------------------------------------------------

resource "aws_key_pair" "this" {
  key_name   = var.name
  public_key = local.ssh_public_key

  lifecycle {
    # EC2 puts this key into the machine's authorized_keys once, at first boot. A later change of the key variables
    # does not reach the running machine, so it must not touch the key pair either. To rotate a key: README.
    ignore_changes = [public_key]

    precondition {
      condition     = can(regex("^(ssh-|ecdsa-)", local.ssh_public_key))
      error_message = "No SSH public key found. Create ${var.ssh_public_key_path} (ssh-keygen -t ed25519 -f ${trimsuffix(var.ssh_public_key_path, ".pub")}) or set ssh_public_key."
    }
  }
}

resource "aws_instance" "this" {
  ami                         = local.ami_id
  instance_type               = var.instance_type
  subnet_id                   = local.subnet_id
  vpc_security_group_ids      = [aws_security_group.this.id]
  key_name                    = aws_key_pair.this.key_name
  associate_public_ip_address = true

  user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    hostname = var.name
  })

  # IMDSv2 only, and not reachable from containers (hop limit 1): nothing on
  # this host needs AWS credentials, so none are offered.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = true
  }

  tags = { Name = var.name }

  lifecycle {
    # A newer AMI or an edited cloud-init must never replace a machine that
    # already holds data. To start over: terraform apply -replace=aws_instance.this
    ignore_changes = [ami, user_data]
  }
}

resource "aws_eip_association" "this" {
  instance_id   = aws_instance.this.id
  allocation_id = aws_eip.this.id
}
