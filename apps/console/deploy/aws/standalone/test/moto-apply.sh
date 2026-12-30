#!/usr/bin/env bash
# Applies deploy/aws/standalone against moto, an in-memory AWS mock, and checks
# what it built. Nothing here touches a real AWS account.
#
# It proves the module is coherent: the firewall refuses to open to the world,
# the image filter picks Canonical's newest amd64 image (and not the decoys),
# the plan is empty right after apply, the security posture is what we claim,
# later changes never replace the machine, and destroy leaves nothing behind.
# It does not prove a real account accepts the module: for that, run
# `terraform plan` with the real profile.
#
# Needs: terraform, aws CLI, jq, ssh-keygen, curl and moto_server
# (pip install 'moto[server]==5.2.6', the version this was tested with; set
# MOTO_SERVER if it is not on PATH).
set -euo pipefail

MODULE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${MOTO_PORT:-5099}"
ENDPOINT="http://127.0.0.1:${PORT}"
MOTO_SERVER="${MOTO_SERVER:-moto_server}"
WORK="$(mktemp -d)"
MOTO_PID=""

cleanup() {
  if [ -n "$MOTO_PID" ]; then kill "$MOTO_PID" 2>/dev/null || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok: %s\n' "$*"; }

# Never reach a real account, whatever the caller's shell holds.
unset AWS_PROFILE AWS_SESSION_TOKEN AWS_CONFIG_FILE AWS_SHARED_CREDENTIALS_FILE
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
export AWS_REGION=us-east-2 AWS_DEFAULT_REGION=us-east-2
export AWS_ENDPOINT_URL="$ENDPOINT"
export TF_IN_AUTOMATION=1 TF_INPUT=0
# The provider's debug log is how this test learns which EC2 actions the module needs (checked at the end).
export TF_LOG=DEBUG TF_LOG_PATH="$WORK/terraform.log"

aws_(){ aws --endpoint-url "$ENDPOINT" --output json "$@"; }
tf() { terraform -chdir="$WORK/module" "$@"; }

# --- A fake Canonical catalogue ---------------------------------------------
# The winner is the newest Canonical amd64 noble image. The decoys are newer or
# look the same but must not be picked: other owner, other architecture.
CANONICAL=099720109477
cat >"$WORK/amis.json" <<EOF
[
  {"ami_id":"ami-0aaaaaaaaaaaaaa01","state":"available","public":true,"owner_id":"$CANONICAL",
   "image_location":"canonical/old","root_device_type":"ebs","root_device_name":"/dev/sda1",
   "description":"old noble","image_type":"machine","architecture":"x86_64",
   "name":"ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20261001",
   "virtualization_type":"hvm","hypervisor":"xen","creation_date":"2026-10-01T00:00:00.000Z"},
  {"ami_id":"ami-0aaaaaaaaaaaaaa02","state":"available","public":true,"owner_id":"$CANONICAL",
   "image_location":"canonical/new","root_device_type":"ebs","root_device_name":"/dev/sda1",
   "description":"new noble","image_type":"machine","architecture":"x86_64",
   "name":"ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20261120",
   "virtualization_type":"hvm","hypervisor":"xen","creation_date":"2026-11-20T00:00:00.000Z"},
  {"ami_id":"ami-0bbbbbbbbbbbbbb01","state":"available","public":true,"owner_id":"$CANONICAL",
   "image_location":"canonical/arm","root_device_type":"ebs","root_device_name":"/dev/sda1",
   "description":"newer noble, arm","image_type":"machine","architecture":"arm64",
   "name":"ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-20261125",
   "virtualization_type":"hvm","hypervisor":"xen","creation_date":"2026-11-25T00:00:00.000Z"},
  {"ami_id":"ami-0ccccccccccccc01","state":"available","public":true,"owner_id":"111122223333",
   "image_location":"someone/else","root_device_type":"ebs","root_device_name":"/dev/sda1",
   "description":"newer, same name, wrong owner","image_type":"machine","architecture":"x86_64",
   "name":"ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20261124",
   "virtualization_type":"hvm","hypervisor":"xen","creation_date":"2026-11-24T00:00:00.000Z"}
]
EOF
EXPECTED_AMI="ami-0aaaaaaaaaaaaaa02"

step "start moto on $ENDPOINT"
MOTO_AMIS_PATH="$WORK/amis.json" "$MOTO_SERVER" -p "$PORT" >"$WORK/moto.log" 2>&1 &
MOTO_PID=$!
for _ in $(seq 1 60); do
  if curl -fsS "$ENDPOINT/moto-api/" >/dev/null 2>&1; then break; fi
  kill -0 "$MOTO_PID" 2>/dev/null || { cat "$WORK/moto.log" >&2; fail "moto_server exited"; }
  sleep 0.5
done
curl -fsS "$ENDPOINT/moto-api/" >/dev/null 2>&1 || fail "moto_server did not answer"
pass "moto is up"

# --- A copy of the module with the mock wired in -----------------------------
mkdir "$WORK/module"
cp "$MODULE_DIR"/*.tf "$MODULE_DIR"/*.tftpl "$MODULE_DIR"/.terraform.lock.hcl "$WORK/module/"
cat >"$WORK/module/moto_override.tf" <<EOF
provider "aws" {
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
  endpoints {
    ec2 = "$ENDPOINT"
    sts = "$ENDPOINT"
  }
}
EOF
# The mock has none of the real images: let the module look one up in the fake catalogue above, which is what this test checks.
printf 'aws_profile = null\nami_id = null\n' >"$WORK/moto.tfvars"
ssh-keygen -q -t ed25519 -N '' -C moto-test -f "$WORK/key"

BASE=(-var-file="$WORK/moto.tfvars" -var "ssh_public_key=$(cat "$WORK/key.pub")" -var detect_operator_ip=false)
ADMIN='203.0.113.7/32'

step "init with the committed lock file"
tf init -input=false -lockfile=readonly >"$WORK/init.log" 2>&1 || { cat "$WORK/init.log" >&2; fail "init"; }
pass "init"

# --- The module refuses what it must refuse ----------------------------------
expect_refusal() { # <label> <regex the error must match> <terraform args...>
  local label="$1" pattern="$2"
  shift 2
  if tf plan -input=false -no-color "$@" >"$WORK/refusal.log" 2>&1; then
    cat "$WORK/refusal.log" >&2
    fail "plan accepted: $label"
  fi
  # terraform wraps long messages across lines
  if ! tr '\n' ' ' <"$WORK/refusal.log" | sed 's/│//g; s/  */ /g' | grep -Eq "$pattern"; then
    cat "$WORK/refusal.log" >&2
    fail "plan failed, but not with /$pattern/: $label"
  fi
  pass "refused: $label"
}

step "refusals"
expect_refusal "the whole internet" 'no wider than /16' "${BASE[@]}" -var 'admin_cidrs=["0.0.0.0/0"]'
expect_refusal "a /8" 'no wider than /16' "${BASE[@]}" -var 'admin_cidrs=["10.0.0.0/8"]'
expect_refusal "IPv6" 'no wider than /16' "${BASE[@]}" -var 'admin_cidrs=["2001:db8::/32"]'
expect_refusal "nobody allowed" 'No administrator address' "${BASE[@]}" -var 'admin_cidrs=[]'
expect_refusal "no SSH key" 'No SSH public key found' -var-file="$WORK/moto.tfvars" -var detect_operator_ip=false \
  -var "admin_cidrs=[\"$ADMIN\"]" -var ssh_public_key_path=/nonexistent/key.pub
expect_refusal "a Project tag of its own" 'Project tag is how iam-policy.json recognises' "${BASE[@]}" -var "admin_cidrs=[\"$ADMIN\"]" \
  -var 'tags={Project="mine"}'

# --- Apply -------------------------------------------------------------------
APPLY=("${BASE[@]}" -var "admin_cidrs=[\"$ADMIN\"]")

step "apply"
tf apply -auto-approve -input=false "${APPLY[@]}" >"$WORK/apply.log" 2>&1 || { tail -40 "$WORK/apply.log" >&2; fail "apply"; }
pass "apply"

# moto does not report the security groups of an instance launched with a
# network-interface spec (the provider does that when associate_public_ip_address
# is set), so every plan shows the instance "updating" vpc_security_group_ids.
# AWS does report them. That one difference is tolerated; nothing else is.
only_moto_quirk() { # <plan.json>
  jq -e '
    [ .resource_changes[]
      | select(.change.actions != ["no-op"])
      | { address, actions: .change.actions,
          changed: (.change as $c | [ ($c.after // {}) | keys_unsorted[]
                                      | select(($c.before[.]) != ($c.after[.])) ]) } ]
    | all(.address == "aws_instance.this" and .actions == ["update"] and .changed == ["vpc_security_group_ids"])
  ' "$1" >/dev/null
}

# The machine is never created or destroyed by a later change.
never_replaced() { # <plan.json>
  jq -e '[.resource_changes[] | select(.type == "aws_instance") | .change.actions[]]
         | all(. != "create" and . != "delete")' "$1" >/dev/null
}

plan_json() { # <terraform args...>: writes $WORK/plan.json
  tf plan -input=false -out="$WORK/plan.bin" "$@" >"$WORK/plan.log" 2>&1 || { tail -40 "$WORK/plan.log" >&2; fail "plan"; }
  tf show -json "$WORK/plan.bin" >"$WORK/plan.json"
}

step "no drift right after apply"
plan_json "${APPLY[@]}"
only_moto_quirk "$WORK/plan.json" || { jq -c '.resource_changes[]|select(.change.actions!=["no-op"])|{address,actions:.change.actions}' "$WORK/plan.json" >&2; fail "the plan after apply is not empty"; }
pass "no drift (apart from the known moto quirk)"

step "what was built"
out() { tf output -json | jq -r "$1"; }
IP="$(out .public_ip.value)"
INSTANCE="$(out .instance_id.value)"
SG="$(out .security_group_id.value)"
[ -n "$IP" ] && [ "$IP" != null ] || fail "no public_ip output"
[ "$(out .console_url.value)" = "https://$IP/" ] || fail "console_url"
[ "$(out .idp_url.value)" = "https://$IP:8443/" ] || fail "idp_url"
# The key was given as text: Terraform cannot know where its private half is, so the command names none.
[ "$(out .ssh_command.value)" = "ssh ubuntu@$IP" ] || fail "ssh_command names a private key although the key was given as text"
[ "$(out '.admin_cidrs.value|join(",")')" = "$ADMIN" ] || fail "admin_cidrs output"
[ "$(out .ami_id.value)" = "$EXPECTED_AMI" ] || fail "image filter picked $(out .ami_id.value), expected $EXPECTED_AMI"
pass "image filter picked $EXPECTED_AMI (not the arm64 or other-owner decoys)"

INST="$(aws_ ec2 describe-instances --instance-ids "$INSTANCE" | jq '.Reservations[0].Instances[0]')"
[ "$(jq -r .InstanceType <<<"$INST")" = t3.large ] || fail "instance type"
[ "$(jq -r .ImageId <<<"$INST")" = "$EXPECTED_AMI" ] || fail "instance image"
[ "$(jq -r .MetadataOptions.HttpTokens <<<"$INST")" = required ] || fail "IMDSv2 is not required"
[ "$(jq -r .MetadataOptions.HttpPutResponseHopLimit <<<"$INST")" = 1 ] || fail "IMDS hop limit"
[ "$(jq -r .KeyName <<<"$INST")" = ravi-standalone ] || fail "key pair"
pass "t3.large, IMDSv2 required with hop limit 1, key pair attached"

VOL="$(aws_ ec2 describe-volumes --filters "Name=attachment.instance-id,Values=$INSTANCE" | jq '.Volumes[0]')"
[ "$(jq -r .Encrypted <<<"$VOL")" = true ] || fail "root volume is not encrypted"
[ "$(jq -r .VolumeType <<<"$VOL")" = gp3 ] || fail "root volume is not gp3"
[ "$(jq -r .Size <<<"$VOL")" = 60 ] || fail "root volume size"
pass "root volume: encrypted gp3, 60 GiB"

ASSOC="$(aws_ ec2 describe-addresses --public-ips "$IP" | jq -r '.Addresses[0].InstanceId')"
[ "$ASSOC" = "$INSTANCE" ] || fail "elastic IP is not attached to the instance"
pass "elastic IP $IP attached"

# iam-policy.json lets Terraform change or remove only what carries the Project tag, and lets it launch a disk only when the
# request asks for that tag, so what it may touch or make has to carry it. The provider tags the disk at launch with the
# default tags (volume_tags, merged over them, would win).
KEY_ID="$(aws_ ec2 describe-key-pairs --key-names ravi-standalone | jq -r '.KeyPairs[0].KeyPairId')"
ALLOCATION="$(aws_ ec2 describe-addresses --public-ips "$IP" | jq -r '.Addresses[0].AllocationId')"
DISK_ID="$(jq -r .VolumeId <<<"$VOL")"
for item in "machine:$INSTANCE" "disk:$DISK_ID" "security group:$SG" "elastic IP:$ALLOCATION" "key pair:$KEY_ID"; do
  [ "$(aws_ ec2 describe-tags --filters "Name=resource-id,Values=${item#*:}" "Name=key,Values=Project" | jq -r '.Tags[0].Value')" = ravi-standalone ] \
    || fail "the ${item%%:*} does not carry the Project tag that iam-policy.json relies on"
done
pass "machine, disk, security group, elastic IP and key pair carry Project=ravi-standalone"

RULES="$(aws_ ec2 describe-security-group-rules --filters "Name=group-id,Values=$SG" | jq '.SecurityGroupRules')"
INGRESS="$(jq -r '[.[]|select(.IsEgress==false)|"\(.FromPort)-\(.ToPort) \(.CidrIpv4 // .CidrIpv6)"]|sort|join(";")' <<<"$RULES")"
WANT="$(printf '%s\n' "22-22 $ADMIN" "443-443 $ADMIN" "8443-8443 $ADMIN" | LC_ALL=C sort | paste -sd';' -)"
# The invariant first, by its own name; then the exact list, so any other drift is caught too.
jq -e '[.[]|select(.IsEgress==false)|select(.CidrIpv4=="0.0.0.0/0" or .CidrIpv6=="::/0")]|length==0' <<<"$RULES" >/dev/null \
  || fail "an ingress rule is open to the world"
[ "$INGRESS" = "$WANT" ] || { echo "got:  $INGRESS" >&2; echo "want: $WANT" >&2; fail "ingress rules"; }
pass "ingress: 22/443/8443 from the administrator and from nobody else, nothing open to the world"

# --- Later changes never replace the machine ---------------------------------
step "a second administrator and a newer image never replace the machine"
plan_json "${BASE[@]}" -var "admin_cidrs=[\"$ADMIN\",\"198.51.100.0/24\"]"
never_replaced "$WORK/plan.json" || fail "an extra admin CIDR would replace the machine"
jq -e '[.resource_changes[]|select(.type=="aws_vpc_security_group_ingress_rule" and .change.actions==["create"])]|length==3' "$WORK/plan.json" >/dev/null \
  || fail "an extra admin CIDR should add exactly 3 rules (22, 443, 8443)"
pass "extra admin CIDR: 3 new rules, machine kept"
plan_json "${APPLY[@]}" -var ami_id=ami-0aaaaaaaaaaaaaa01
never_replaced "$WORK/plan.json" || fail "another image would replace the machine"
only_moto_quirk "$WORK/plan.json" || fail "another image changes more than the known quirk"
[ "$(jq -r '.planned_values.outputs.ami_id.value' "$WORK/plan.json")" = "$EXPECTED_AMI" ] \
  || fail "with another image the ami_id output would name $(jq -r '.planned_values.outputs.ami_id.value' "$WORK/plan.json"), not the image of the machine ($EXPECTED_AMI)"
pass "other image: machine kept, ami_id output still names the image it runs"
# The other thing that must leave a machine with data alone: cloud-init edited after it was created. The template of
# the scratch copy gets one more comment line, and goes back to the original afterwards.
printf '# edited after the machine was created\n' >>"$WORK/module/cloud-init.yaml.tftpl"
plan_json "${APPLY[@]}"
never_replaced "$WORK/plan.json" || fail "an edited cloud-init would replace the machine"
only_moto_quirk "$WORK/plan.json" || fail "an edited cloud-init changes the machine"
cp "$MODULE_DIR/cloud-init.yaml.tftpl" "$WORK/module/cloud-init.yaml.tftpl"
pass "edited cloud-init: machine kept"

step "a new key reaches neither the machine nor its key pair"
# EC2 writes the key into authorized_keys once, at first boot, so changing the variable later must not touch AWS. Here
# the key comes from a file instead of from text (a key given as a path): the command follows the file.
ssh-keygen -q -t ed25519 -N '' -C moto-test-2 -f "$WORK/key2"
printf 'ssh_public_key = null\nssh_public_key_path = "%s"\n' "$WORK/key2.pub" >"$WORK/key2.tfvars"
plan_json "${APPLY[@]}" -var-file="$WORK/key2.tfvars"
never_replaced "$WORK/plan.json" || fail "a new key would replace the machine"
jq -e '[.resource_changes[]|select(.type=="aws_key_pair")|.change.actions[]]|all(. == "no-op")' "$WORK/plan.json" >/dev/null \
  || fail "a new key would replace the key pair"
only_moto_quirk "$WORK/plan.json" || fail "a new key changes more than the known quirk"
[ "$(jq -r '.output_changes.ssh_command.after' "$WORK/plan.json")" = "ssh -i $WORK/key2 ubuntu@$IP" ] \
  || fail "ssh_command does not name the private key next to ssh_public_key_path"
pass "a new key: nothing changes in AWS, and ssh_command follows ssh_public_key_path"

step "a forced rotation changes the key in AWS and leaves the machine alone"
# What the README says to do once the new key is on the machine and the old line is gone from authorized_keys:
# terraform apply -replace=aws_key_pair.this, so that the record in AWS, and a machine launched later, carry the new key.
OLD_FINGERPRINT="$(aws_ ec2 describe-key-pairs --key-names ravi-standalone | jq -r '.KeyPairs[0].KeyFingerprint')"
plan_json "${APPLY[@]}" -var-file="$WORK/key2.tfvars" -replace=aws_key_pair.this
never_replaced "$WORK/plan.json" || fail "a forced rotation of the key would replace the machine"
jq -e '[.resource_changes[]|select(.type=="aws_key_pair")|.change.actions]==[["delete","create"]]' "$WORK/plan.json" >/dev/null \
  || fail "-replace=aws_key_pair.this does not replace the key pair"
tf apply -auto-approve -input=false -replace=aws_key_pair.this "${APPLY[@]}" -var-file="$WORK/key2.tfvars" >"$WORK/rotate.log" 2>&1 \
  || { tail -40 "$WORK/rotate.log" >&2; fail "apply of the forced rotation"; }
NEW_FINGERPRINT="$(aws_ ec2 describe-key-pairs --key-names ravi-standalone | jq -r '.KeyPairs[0].KeyFingerprint')"
[ -n "$NEW_FINGERPRINT" ] && [ "$NEW_FINGERPRINT" != "$OLD_FINGERPRINT" ] || fail "-replace=aws_key_pair.this left the old key in AWS"
[ "$(out .instance_id.value)" = "$INSTANCE" ] || fail "the forced rotation replaced the machine"
[ "$(aws_ ec2 describe-instances --instance-ids "$INSTANCE" | jq -r '.Reservations[0].Instances[0].State.Name')" = running ] \
  || fail "the forced rotation stopped or ended the machine"
pass "-replace=aws_key_pair.this: the key in AWS is the new one, the machine is the same and running"

step "the operator IP is detected when asked"
tf apply -auto-approve -input=false -var-file="$WORK/moto.tfvars" -var "ssh_public_key=$(cat "$WORK/key.pub")" \
  -var detect_operator_ip=true -var "admin_cidrs=[\"$ADMIN\"]" >"$WORK/apply2.log" 2>&1 \
  || { tail -40 "$WORK/apply2.log" >&2; fail "apply with detection (needs network to checkip.amazonaws.com)"; }
[ "$(out '.admin_cidrs.value|length')" = 2 ] || fail "expected the admin plus the detected IP"
DETECTED="$(out '.admin_cidrs.value|map(select(.!="'"$ADMIN"'"))[0]')"
[[ "$DETECTED" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/32$ ]] || fail "detected CIDR looks wrong: $DETECTED"
pass "detected $DETECTED"

# --- Destroy -----------------------------------------------------------------
step "destroy leaves nothing behind"
tf destroy -auto-approve -input=false -var-file="$WORK/moto.tfvars" -var "ssh_public_key=$(cat "$WORK/key.pub")" \
  -var detect_operator_ip=true -var "admin_cidrs=[\"$ADMIN\"]" >"$WORK/destroy.log" 2>&1 \
  || { tail -40 "$WORK/destroy.log" >&2; fail "destroy"; }
[ "$(aws_ ec2 describe-instances --instance-ids "$INSTANCE" | jq -r '.Reservations[0].Instances[0].State.Name')" = terminated ] \
  || fail "instance not terminated"
[ "$(aws_ ec2 describe-addresses | jq '.Addresses|length')" = 0 ] || fail "an elastic IP is left"
[ "$(aws_ ec2 describe-key-pairs | jq '[.KeyPairs[]|select(.KeyName=="ravi-standalone")]|length')" = 0 ] || fail "the key pair is left"
aws_ ec2 describe-security-groups --group-ids "$SG" >/dev/null 2>&1 && fail "the security group is left"
pass "instance terminated, no address, key pair or security group left"

# --- What the provider asked EC2 for -----------------------------------------
step "the EC2 actions the provider called"
# Every step above ran with the provider's debug log on. The EC2 API actions in it are what the IAM policy of the module
# has to allow, and nothing else (test/iam-policy-check.sh compares the two). A module or provider change that needs one
# more action, or one less, fails here until test/ec2-calls.txt says so: UPDATE_EC2_CALLS=1 rewrites that file.
CALLS_FILE="$MODULE_DIR/test/ec2-calls.txt"
# The provider logs every request as rpc.method=EC2/<Action>.
{ grep -o 'rpc\.method=EC2/[A-Za-z0-9]*' "$WORK/terraform.log" | cut -d/ -f2 | LC_ALL=C sort -u; } >"$WORK/calls.all" 2>/dev/null || true
if [ ! -s "$WORK/calls.all" ]; then
  grep -m 3 'HTTP Request Sent' "$WORK/terraform.log" 2>/dev/null | cut -c1-700 >&2 || true
  fail "no EC2 action found in the provider's log (did its log format change?)"
fi
# One call is the mock's doing, not the module's: moto does not report the security groups of an instance launched
# with a network interface spec (the quirk above), so the apply that changes the administrators also "repairs" them with
# ModifyNetworkInterfaceAttribute. On AWS the plan is empty and the call never happens, so the policy does not allow it:
# it would let a leaked key change the security groups of any network interface of the account.
MOCK_ONLY=ModifyNetworkInterfaceAttribute
grep -vxF "$MOCK_ONLY" "$WORK/calls.all" >"$WORK/calls.made" || true
printf 'EC2 actions the provider called (%s):\n' "$(wc -l <"$WORK/calls.made" | tr -d ' ')"
sed 's/^/  /' "$WORK/calls.made"
if [ "${UPDATE_EC2_CALLS:-}" = 1 ]; then
  {
    cat <<'HEADER'
# The EC2 API actions the AWS provider calls for this module, one per line, as test/moto-apply.sh sees them (create, plan,
# a change of administrators, destroy). iam-policy.json allows exactly these (test/iam-policy-check.sh), plus ec2:CreateTags.
# To rewrite after a module or provider change: UPDATE_EC2_CALLS=1 test/moto-apply.sh
HEADER
    cat "$WORK/calls.made"
  } >"$CALLS_FILE"
  pass "test/ec2-calls.txt rewritten"
else
  [ -f "$CALLS_FILE" ] || fail "test/ec2-calls.txt does not exist (UPDATE_EC2_CALLS=1 writes it from this run)"
  grep -v -e '^#' -e '^$' "$CALLS_FILE" | LC_ALL=C sort -u >"$WORK/calls.listed" || true
  unlisted="$(grep -vxFf "$WORK/calls.listed" "$WORK/calls.made" | paste -sd' ' - || true)"
  gone="$(grep -vxFf "$WORK/calls.made" "$WORK/calls.listed" | paste -sd' ' - || true)"
  [ -z "$unlisted" ] || fail "the provider called EC2 actions that test/ec2-calls.txt does not list: $unlisted (list them there, and allow them in iam-policy.json)"
  [ -z "$gone" ] || fail "test/ec2-calls.txt lists EC2 actions the provider did not call: $gone (take them out, and out of iam-policy.json)"
  pass "the provider called exactly the $(wc -l <"$WORK/calls.listed" | tr -d ' ') EC2 actions of test/ec2-calls.txt"
fi

printf '\nAll checks passed.\n'
