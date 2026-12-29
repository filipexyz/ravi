#!/usr/bin/env bash
# Mutation check of test/moto-apply.sh. Each mutant breaks ONE guarantee of the module in a scratch copy, runs the
# apply test on that copy, and requires it to fail with the message that guarantee deserves. A mutant the test lets
# through, or one that dies of something else, is a hole in the test.
#
#   test/mutants.sh list            the names, one per line
#   test/mutants.sh run <name>      one mutant
#   test/mutants.sh all             every mutant, one after the other
#
# Needs what moto-apply.sh needs. Each run downloads the AWS provider (hundreds of MB): outside CI, set
# TF_PLUGIN_CACHE_DIR so that it is fetched once, and run one mutant at a time.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE_DIR="$(cd "$HERE/.." && pwd)"

# name | file | perl substitution applied to the whole file | regex the first FAIL line of the test must match
# The single quotes are on purpose: $1 and ${1} are perl's captures, not the shell's.
# shellcheck disable=SC2016
MUTANTS=(
  # the variables stop refusing anything wider than a /16
  'cidr-width|variables.tf|s/>= 16/>= 0/|plan accepted: the whole internet'
  # the image filter also takes the other owner's newer image with the same name
  'ami-owner|main.tf|s/owners(\s*)= \["099720109477"\]/owners$1= ["099720109477", "111122223333"]/|image filter picked'
  # IMDSv1 is allowed again
  'imds-tokens|main.tf|s/"required"/"optional"/|IMDSv2 is not required'
  # containers can reach the instance metadata again
  'hop-limit|main.tf|s/(http_put_response_hop_limit\s*=\s*)1/${1}2/|IMDS hop limit'
  # the root volume is not encrypted
  'encryption|main.tf|s/(encrypted\s*=\s*)true/${1}false/|root volume is not encrypted'
  # a newer image replaces a machine that holds data (only the cloud-init protection is left)
  'replace-guard-image|main.tf|s/ignore_changes = \[ami, user_data\]/ignore_changes = [user_data]/|another image would replace the machine'
  # an edited cloud-init changes a machine that holds data (only the image protection is left)
  'replace-guard-cloud-init|main.tf|s/ignore_changes = \[ami, user_data\]/ignore_changes = [ami]/|an edited cloud-init'
  # a new key replaces the key pair record, though the machine keeps the key it was created with
  'key-pair-follows-key|main.tf|s/ignore_changes = \[public_key\]/ignore_changes = []/|a new key would replace the key pair'
  # the ssh command names a private key even when the key was given as text
  'ssh-command-names-key|outputs.tf|s/var\.ssh_public_key == null \?/true ?/|names a private key'
  # one more ingress rule, open to the whole internet, next to the administrator rules
  'open-to-the-world|main.tf|s/\z/\nresource "aws_vpc_security_group_ingress_rule" "world" {\n  security_group_id = aws_security_group.this.id\n  cidr_ipv4 = "0.0.0.0\/0"\n  ip_protocol = "tcp"\n  from_port = 443\n  to_port = 443\n}\n/|open to the world'
  # one more ingress rule, from a single address nobody asked for (the host's own address used to be one): only the exact list catches it
  'extra-ingress|main.tf|s/\z/\nresource "aws_vpc_security_group_ingress_rule" "extra" {\n  security_group_id = aws_security_group.this.id\n  cidr_ipv4 = "198.51.100.9\/32"\n  ip_protocol = "tcp"\n  from_port = 443\n  to_port = 443\n}\n/|ingress rules'
  # a Project tag of the operator's own takes the module's resources out of the fence of iam-policy.json
  'project-tag-override|variables.tf|s/!contains\(keys\(var\.tags\), "Project"\)/length(var.tags) >= 0/|plan accepted: a Project tag'
  # the provider stops tagging what it creates, so nothing carries the tag that iam-policy.json fences by
  'default-tags|versions.tf|s/\n  default_tags \{\n    tags = local\.tags\n  \}\n/\n/|does not carry the Project tag'
  # the module starts calling an EC2 action that nobody listed, so nobody allowed it in iam-policy.json
  'ec2-call-unlisted|main.tf|s/\z/\ndata "aws_availability_zones" "extra" {}\n/|does not list'
  # the list names an EC2 action that the provider does not call, so iam-policy.json would allow more than the module needs
  'ec2-call-gone|test/ec2-calls.txt|s/\z/DeleteVpc\n/|did not call'
  # the disk of the machine is launched with a Project tag of its own, which iam-policy.json refuses at launch
  'volume-tag|main.tf|s/\n  root_block_device \{/\n  volume_tags = { Project = "other" }\n\n  root_block_device {/|disk does not carry the Project tag'
  # the key pair always imports the same key, so a forced rotation leaves the old key in AWS
  'key-rotation-ignored|main.tf|s/public_key = local\.ssh_public_key/public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl frozen"/|left the old key in AWS'
  # the Elastic IP is created but never attached to the machine
  'no-eip-association|main.tf|s/resource "aws_eip_association" "this" \{.*?\n\}\n//s|elastic IP is not attached'
)

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# The scratch copy of the mutant being run. It is removed on every way out, including a failure or Ctrl-C.
SCRATCH=""
cleanup() { if [ -n "$SCRATCH" ]; then rm -rf "$SCRATCH"; SCRATCH=""; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

entry_of() { # <name>: prints the table line of that mutant
  local entry
  for entry in "${MUTANTS[@]}"; do
    if [ "${entry%%|*}" = "$1" ]; then printf '%s\n' "$entry"; return 0; fi
  done
  fail "no mutant named $1 (try: $0 list)"
}

run_mutant() { # <name>
  local name file expr expect dir log code first
  IFS='|' read -r name file expr expect <<<"$(entry_of "$1")"

  dir="$(mktemp -d)"
  SCRATCH="$dir"
  # the module and its test, so that the copy tests itself. Left out: the working directory, and the state and local
  # settings of whoever applied from this folder (the test never needs them, so they are not copied at all).
  (cd "$MODULE_DIR" && tar --exclude=.terraform --exclude='*.tfstate' --exclude='*.tfstate.*' --exclude='*.tfplan' \
    --exclude='*.tfvars' --exclude='*.tfvars.json' --exclude=crash.log -cf - .) | (cd "$dir" && tar -xf -)
  cp "$dir/$file" "$dir/$file.orig"
  perl -0pi -e "$expr" "$dir/$file"
  if cmp -s "$dir/$file" "$dir/$file.orig"; then
    fail "$name: the mutation changed nothing (the pattern no longer matches $file)"
  fi
  rm -f "$dir/$file.orig"

  log="$dir/apply-test.log"
  set +e
  bash "$dir/test/moto-apply.sh" >"$log" 2>&1
  code=$?
  set -e

  first="$(grep -m 1 -E '^FAIL:' "$log" || true)"
  if [ "$code" -eq 0 ]; then
    tail -n 15 "$log" >&2
    fail "$name SURVIVED: the apply test passed on a module that is broken"
  fi
  if ! grep -Eq "$expect" <<<"$first"; then
    tail -n 25 "$log" >&2
    fail "$name died, but not of what it should: wanted /$expect/, the test said: ${first:-no FAIL line}"
  fi
  cleanup
  printf 'ok: %s killed (%s)\n' "$name" "$first"
}

case "${1:-}" in
  list)
    for entry in "${MUTANTS[@]}"; do printf '%s\n' "${entry%%|*}"; done
    ;;
  run)
    run_mutant "${2:?usage: $0 run <name>}"
    ;;
  all)
    for entry in "${MUTANTS[@]}"; do run_mutant "${entry%%|*}"; done
    printf '\nAll %s mutants were killed.\n' "${#MUTANTS[@]}"
    ;;
  *)
    echo "usage: $0 list | run <name> | all" >&2
    exit 64
    ;;
esac
