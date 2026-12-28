output "public_ip" {
  description = "Elastic IP of the machine. The Console origin is https://<public_ip>."
  value       = aws_eip.this.public_ip
}

output "console_url" {
  description = "Where the Console will answer once the installer has run."
  value       = "https://${aws_eip.this.public_ip}/"
}

output "idp_url" {
  description = "Where the IdP (Keycloak) will answer once the installer has run."
  value       = "https://${aws_eip.this.public_ip}:8443/"
}

output "ssh_command" {
  description = "Open a shell on the machine. With ssh_public_key_path it names the private key next to that public key; with ssh_public_key (the key as text) it names none, because Terraform cannot know it. The machine accepts the key it was created with: see the README before rotating a key."
  value       = var.ssh_public_key == null ? "ssh -i ${pathexpand(trimsuffix(var.ssh_public_key_path, ".pub"))} ubuntu@${aws_eip.this.public_ip}" : "ssh ubuntu@${aws_eip.this.public_ip}"
}

output "instance_id" {
  value = aws_instance.this.id
}

output "region" {
  value = var.aws_region
}

output "ami_id" {
  description = "AMI the machine was created from."
  value       = aws_instance.this.ami
}

output "security_group_id" {
  value = aws_security_group.this.id
}

output "admin_cidrs" {
  description = "Addresses allowed to reach SSH, the Console and the IdP."
  value       = local.admin_cidrs
}
