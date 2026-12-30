#!/usr/bin/env bash
# Checks iam-policy.json against test/ec2-calls.txt, the EC2 API actions the AWS provider really calls for this module
# (test/moto-apply.sh proves that list on every run). The policy has to allow every one of them and nothing else, in the
# region of the module, and:
#   - what only reads is open in the region (an allowlist: Describe, Get, List), except what shows the content of a
#     machine (user data, UEFI variables, console, password), which is fenced like a write;
#   - what creates (RunInstances, AllocateAddress, CreateSecurityGroup, ImportKeyPair, an allowlist too) is allowed only
#     when the request carries the module's Project tag on what it creates; RunInstances only for the module's instance
#     type, its disk only of the module's type, size and encryption, its image only of the module's owner, and only into
#     the security group that carries the Project tag; and only on resource types that the creating calls of its statement
#     evaluate for the module (a create on a launch template or a pool of addresses has no guard of its own);
#   - ec2:CreateTags only during the calls that create;
#   - everything else changes or removes something that exists, and has to be fenced by the Project tag on that thing,
#     except the three pairs of action and resource type that the tag cannot reach (EDGES).
# A new action in the list that is none of the first three is treated as a write that needs the fence, whatever its name
# starts with: the check does not guess from a verb, and a resource without a fence is excused by the action it is used
# with, not by its type. A resource has to name its type exactly (no wildcard before the slash).
#
#   test/iam-policy-check.sh              check the policy of the module
#   test/iam-policy-check.sh self-test    check that the check fails on a policy that is wrong, in each way it guards
#
# Needs bash and jq. No AWS, no Terraform, no network.
#
# This is a check of the policy's structure against what the module does. It cannot say that a real account accepts the
# policy: only IAM can, and the tag conditions in particular have not run against it yet (the README says what to do
# with an UnauthorizedOperation).
# The jq filters are in single quotes on purpose: $r, $p, $c, $t and the like are jq variables, not the shell's.
# shellcheck disable=SC2016
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE_DIR="$(cd "$HERE/.." && pwd)"
POLICY="${IAM_POLICY:-$MODULE_DIR/iam-policy.json}"
CALLS="${EC2_CALLS:-$HERE/ec2-calls.txt}"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok: %s\n' "$*"; }

# EC2 asks for ec2:CreateTags to tag a resource while it creates it. That is no API call of its own in the provider's log.
ALSO_ALLOWED=" CreateTags "
# What the provider calls and lets fail: the policy must NOT allow them. GetInstanceUefiData is asked by the aws_ami data source
# (only with ami_id = null) with the image id as the instance id, and the error is ignored (terraform-provider-aws v6.74.0,
# internal/service/ec2/ec2_ami_data_source.go:350-356). Nothing in the module reads the answer, so the grant would only let a
# leaked key read the UEFI variables of the machines that carry the tag.
REFUSED_ON_PURPOSE=" GetInstanceUefiData "
# What the operator calls with the module's key and Terraform never does: pausing the machine (README, "Cost and cleanup").
# They are writes on a machine that exists, so the fence of the Project tag applies to them like to the rest.
OPERATOR_CALLS="StartInstances StopInstances"
# What only reads. Any other action in the list is a write and needs the fence.
READS='^(Describe|Get|List)'
# Reads that show what a machine holds (its user data, UEFI variables, console output or password): fenced by the Project tag
# like a write.
SENSITIVE_READS='["DescribeInstanceAttribute","GetInstanceUefiData","GetPasswordData","GetConsoleOutput","GetConsoleScreenshot","GetLaunchTemplateData","DescribeLaunchTemplateVersions"]'
# What creates, with the resource types it creates (the Project tag has to be asked for on each of them). Exact names, not
# a prefix: CreateRoute and CreateNetworkInterfacePermission start with Create and change what exists.
CREATES='{"RunInstances":["instance","volume"],"AllocateAddress":["elastic-ip"],"CreateSecurityGroup":["security-group"],"ImportKeyPair":["key-pair"]}'
# What a create is given and that carries the module's tag: the group of a launch has to be the module's.
LAUNCH_FENCED_TYPE=security-group
# The calls whose tags are written while the resource is created, and so the only values ec2:CreateAction may name.
TAGGING_CALLS=" RunInstances AllocateAddress CreateSecurityGroup ImportKeyPair AuthorizeSecurityGroupIngress AuthorizeSecurityGroupEgress "
# The resource types that each call of the module evaluates when it makes the call (from the AWS reference of EC2). IAM refuses a call
# if any of them is not allowed, and nothing else in CI would notice a statement that was dropped: the mock does not evaluate IAM.
# (DescribeInstanceAttribute is here though it reads: its statement is on instances with the tag, so one that names another
# type, or none, would refuse the refresh of the machine.)
NEEDS='{"DescribeInstanceAttribute":["instance"],"RunInstances":["image","instance","key-pair","network-interface","security-group","subnet","volume"],"StartInstances":["instance"],"StopInstances":["instance"],"AllocateAddress":["elastic-ip"],"CreateSecurityGroup":["security-group","vpc"],"ImportKeyPair":["key-pair"],"AssociateAddress":["elastic-ip","instance"],"DisassociateAddress":["elastic-ip","network-interface"],"AuthorizeSecurityGroupIngress":["security-group","security-group-rule"],"AuthorizeSecurityGroupEgress":["security-group","security-group-rule"],"RevokeSecurityGroupIngress":["security-group"],"RevokeSecurityGroupEgress":["security-group"],"DeleteSecurityGroup":["security-group"],"DeleteKeyPair":["key-pair"],"ReleaseAddress":["elastic-ip"],"TerminateInstances":["instance"]}'
# The only three places where a write may be without the fence, because no tag can be there: the network interface that an
# address of the module is taken off (the address itself is fenced, so only the module's address can leave it; associating is
# NOT an edge: the module associates by instance, and an untagged interface there would let the module's address be put on an
# interface of another team), and a rule while it is being authorized (it has no tag yet; EC2 only
# reads the tags of the request). Per action: any other write on those resources, or these actions on other unfenced
# resources, has to be fenced like the rest.
EDGES='{"DisassociateAddress":["network-interface"],"AuthorizeSecurityGroupIngress":["security-group-rule"],"AuthorizeSecurityGroupEgress":["security-group-rule"]}'

jq_defs='
  def arr: if type == "array" then . else [.] end;
  def acts: [.Action | arr[] | sub("^ec2:"; "")];
  def rtypes: [.Resource | arr[] | if . == "*" then "*" else (split(":")[-1] | split("/")[0]) end];
  def se($k): (.Condition.StringEquals[$k] // "");
  def sid: (.Sid // "?");
'
jq_arr="$jq_defs"
pol() { # [--arg name value]... <jq filter>: the filter is the last argument
  local filter="${*: -1}"
  local -a args=("${@:1:$#-1}")
  jq -r ${args[@]+"${args[@]}"} "$jq_defs $filter" "$POLICY"
}

check() {
  [ -f "$POLICY" ] || fail "no policy at $POLICY"
  jq -e 'type == "object" and .Version == "2012-10-17" and (.Statement | type == "array" and length > 0)' "$POLICY" >/dev/null 2>&1 \
    || fail "iam-policy.json is not an IAM policy: Version 2012-10-17 and a list of statements"
  [ -f "$CALLS" ] || fail "no list of EC2 calls at $CALLS"

  local calls
  calls="$({ grep -v -e '^#' -e '^$' "$CALLS" || true; tr ' ' '\n' <<<"$OPERATOR_CALLS"; } | LC_ALL=C sort -u)"
  [ -n "$calls" ] || fail "$CALLS lists no EC2 action"

  local module_region project instance_type volume_size volume_type image_owner image_id
  module_region="$(awk '/variable "aws_region"/ { f = 1 } f && /default/ { gsub(/"/, "", $3); print $3; exit }' "$MODULE_DIR/variables.tf")"
  instance_type="$(awk '/variable "instance_type"/ { f = 1 } f && /default/ { gsub(/"/, "", $3); print $3; exit }' "$MODULE_DIR/variables.tf")"
  volume_size="$(awk '/variable "root_volume_gb"/ { f = 1 } f && /default/ { gsub(/"/, "", $3); print $3; exit }' "$MODULE_DIR/variables.tf")"
  project="$(sed -n 's/^[[:space:]]*Project[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$MODULE_DIR/main.tf" | head -n 1)"
  volume_type="$(sed -n 's/^[[:space:]]*volume_type[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$MODULE_DIR/main.tf" | head -n 1)"
  image_owner="$(sed -n 's/^[[:space:]]*owners[[:space:]]*=[[:space:]]*\["\([0-9]*\)"\].*/\1/p' "$MODULE_DIR/main.tf" | head -n 1)"
  [ -n "$module_region" ] || fail "could not read the default region from variables.tf"
  [ -n "$instance_type" ] || fail "could not read the default instance type from variables.tf"
  [ -n "$volume_size" ] || fail "could not read the default root_volume_gb from variables.tf"
  [ -n "$project" ] || fail "could not read the Project tag from main.tf"
  [ -n "$volume_type" ] || fail "could not read the volume_type of the root disk from main.tf"
  [ -n "$image_owner" ] || fail "could not read the owner of the image (owners) from main.tf"
  image_id="$(awk '/variable "ami_id"/ { f = 1 } f && /default/ { gsub(/"/, "", $3); print $3; exit }' "$MODULE_DIR/variables.tf")"
  [[ "$image_id" =~ ^ami-[0-9a-f]+$ ]] || fail "variables.tf does not pin an image (ami_id default \"$image_id\"): the policy allows one image by its id"

  # --- shape -------------------------------------------------------------------
  local bad
  bad="$(pol '[.Statement[] | select(.Effect != "Allow") | sid] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad is not an Allow: the policy only grants"
  bad="$(pol '[.Statement[] | select(has("NotAction") or has("NotResource")) | sid] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad uses NotAction or NotResource: name what is allowed"
  bad="$(pol '[.Statement[] | select((has("Action") and has("Resource")) | not) | sid] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad has no Action or no Resource"

  # IAM refuses to create a customer managed policy over 6,144 characters (whitespace outside strings not counted), and an inline
  # policy of a user over 2,048: this one is a managed policy. The fixes of a review each add statements; this is the guard that
  # tells before the account does.
  local size
  size="$(jq -j -c . "$POLICY" | wc -c | tr -d ' ')"
  [ "$size" -le 6144 ] || fail "iam-policy.json has $size characters without whitespace: IAM accepts at most 6144 in a customer managed policy"

  # --- the actions: exactly the calls, no wildcard, EC2 only -------------------
  local allowed a name
  allowed="$(pol '[.Statement[] | .Action | arr[]] | unique[]')"
  while IFS= read -r a; do
    [ -n "$a" ] || continue
    case "$a" in
      *'*'*) fail "iam-policy.json allows the wildcard action $a" ;;
      ec2:*) ;;
      *) fail "iam-policy.json allows $a, which is not an EC2 action" ;;
    esac
  done <<<"$allowed"
  while IFS= read -r name; do
    if [[ "$REFUSED_ON_PURPOSE" == *" $name "* ]]; then
      ! grep -qxF "ec2:$name" <<<"$allowed" || fail "iam-policy.json allows ec2:$name, which the provider calls and lets fail: it is refused on purpose"
      continue
    fi
    grep -qxF "ec2:$name" <<<"$allowed" || fail "iam-policy.json does not allow ec2:$name, which the provider calls"
  done <<<"$calls"
  while IFS= read -r a; do
    [ -n "$a" ] || continue
    name="${a#ec2:}"
    if ! grep -qxF "$name" <<<"$calls" && [[ "$ALSO_ALLOWED" != *" $name "* ]]; then
      fail "iam-policy.json allows $a, which no call in test/ec2-calls.txt needs"
    fi
  done <<<"$allowed"

  # --- the region, and the shape of every resource -----------------------------
  bad="$(pol --arg r "$module_region" '[.Statement[] | select(se("aws:RequestedRegion") != $r) | sid] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad is not bound to the region of the module ($module_region) by aws:RequestedRegion"
  # Each resource is "*" (only where the other rules allow it) or arn:aws:ec2:<region>:<any account>:<type>/<*|an id>, with the type
  # written out: a wildcard in it ("*:*", "instance*") matches the types that the guards of what creates look for, and so escapes
  # them. An image has no account in its ARN (arn:aws:ec2:<region>::image/...).
  bad="$(pol --arg r "$module_region" '[.Statement[] | .Resource | arr[]
      | select(. != "*" and (test("^arn:aws:ec2:" + $r + ":(\\*)?:[a-z][a-z0-9-]*/(\\*|[A-Za-z0-9._-]+)$") | not))] | join(", ")')"
  [ -z "$bad" ] || fail "resource $bad is not an EC2 resource of any account in $module_region with its type written out (arn:aws:ec2:$module_region:*:<type>/*): a wildcard in the type escapes the guards of what creates and of what changes"

  # --- what creates asks for the Project tag, on what it creates ---------------
  # A statement that allows a create action on every resource cannot ask for it on the thing created.
  bad="$(pol --argjson c "$CREATES" '
    [ .Statement[]
      | select([acts[] | select(. as $a | $c | has($a))] | length > 0)
      | select(.Resource | arr | index("*"))
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad allows a call that creates on every resource: it cannot ask for the Project tag on what it creates"
  bad="$(pol --argjson c "$CREATES" --arg p "$project" '
    [ .Statement[]
      | ([acts[] | select(. as $a | $c | has($a))]) as $makes
      | ([$makes[] | $c[.][]] | unique) as $types
      | select($makes | length > 0)
      | select([rtypes[] | select(. as $t | $types | index($t))] | length > 0)
      | select(se("aws:RequestTag/Project") != $p)
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad creates without requiring aws:RequestTag/Project=$project on what it creates"
  bad="$(pol --arg t "$instance_type" '
    [ .Statement[]
      | select(acts | index("RunInstances"))
      | select(rtypes | index("instance"))
      | select(se("ec2:InstanceType") != $t)
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad launches instances of a type other than the module's ($instance_type): ec2:InstanceType has to be $instance_type"
  # The disk of a launch: the type, the size and the encryption of the module's, and no more IOPS or throughput than the gp3
  # baseline gives for free (3000 and 125; the module sets neither, so the cap is IfExists: a plain NumericLessThanEquals on a
  # key that the request does not carry is false, and would refuse the first apply). So a leaked key cannot ask for io2 with
  # provisioned IOPS, for terabytes, for provisioned gp3 IOPS and throughput, or for an unencrypted copy.
  bad="$(pol --arg t "$volume_type" --arg s "$volume_size" '
    [ .Statement[]
      | select(acts | index("RunInstances"))
      | select(rtypes | index("volume"))
      | select(se("ec2:VolumeType") != $t
               or (((.Condition.NumericLessThanEquals["ec2:VolumeSize"] // "") | tostring) != $s)
               or (((.Condition.Bool["ec2:Encrypted"] // "") | tostring) != "true")
               or (((.Condition.NumericLessThanEqualsIfExists["ec2:VolumeIops"] // "") | tostring) != "3000")
               or (((.Condition.NumericLessThanEqualsIfExists["ec2:VolumeThroughput"] // "") | tostring) != "125"))
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad launches a disk that is not the module's: ec2:VolumeType has to be $volume_type, ec2:VolumeSize at most $volume_size (NumericLessThanEquals), ec2:Encrypted true, and ec2:VolumeIops and ec2:VolumeThroughput at most 3000 and 125 (NumericLessThanEqualsIfExists)"
  # The image of a launch: only the one the module pins (ami_id in variables.tf), by its id. Not by owner: the image of
  # Canonical that the real apply used carries the owner alias "amazon", and ec2:Owner = 099720109477 refused the launch; an
  # owner condition of "amazon" would let in the paid images of AWS too. A paid image costs more than the machine.
  bad="$(pol --arg r "$module_region" --arg i "$image_id" '
    [ .Statement[]
      | select(acts | index("RunInstances"))
      | select(rtypes | index("image"))
      | select([.Resource | arr[] | select(. != ("arn:aws:ec2:" + $r + "::image/" + $i))] | length > 0)
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad launches from images other than the one the module pins: its only image has to be arn:aws:ec2:$module_region::image/$image_id"
  # The group of a launch: only the module's own, or a machine of the key could join the security group of somebody else's database.
  bad="$(pol --arg t "$LAUNCH_FENCED_TYPE" --arg p "$project" '
    [ .Statement[]
      | select(acts | index("RunInstances"))
      | select(rtypes | index($t))
      | select(se("aws:ResourceTag/Project") != $p)
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad lets RunInstances join any $LAUNCH_FENCED_TYPE of the region: it has to carry the Project tag (aws:ResourceTag/Project=$project)"
  # The guards above look at the types they know (instance, volume, image, security-group): a create on any other type (a launch
  # template, a snapshot, a capacity reservation, a placement group, a pool of addresses) would pass them with the region as its
  # only condition, and a launch template runs its user data on a machine of the key. So every type of a statement that creates has
  # to be one that a creating call of that statement evaluates for the module (NEEDS). The union, not each call alone, because one
  # statement makes the address, the group and the key, and names three types.
  bad="$(pol --argjson c "$CREATES" --argjson needs "$NEEDS" '
    [ .Statement[]
      | ([acts[] | select(. as $a | $c | has($a))]) as $makes
      | select($makes | length > 0)
      | ([$makes[] | ($needs[.] // [])[]] | unique) as $known
      | ([rtypes[] | select(. as $t | $known | index($t) | not)]) as $extra
      | select($extra | length > 0)
      | "\(sid) (\($extra | join(", ")))" ] | join("; ")')"
  [ -z "$bad" ] || fail "statement $bad lets a call that creates work on a resource type that none of the creating calls of the statement evaluates for the module (NEEDS has the types of each call): a create on a type that no guard here models passes with the region as its only condition"

  # --- everything that is not a read, a create or CreateTags is fenced by the Project tag
  bad="$(pol --arg p "$project" '[.Statement[] | select((.Condition.StringEquals["aws:ResourceTag/Project"] // $p) != $p) | sid] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad is fenced by another Project tag than the one the module puts on its resources ($project)"
  # A resource without a fence is excused per action (EDGES), not for a statement whose resources all happen to be edges.
  bad="$(pol --arg m "$READS" --argjson c "$CREATES" --argjson e "$EDGES" --arg p "$project" '
    [ .Statement[]
      | . as $s
      | ([$s | acts[] | select((test($m) | not) and (. != "CreateTags") and ((. as $a | $c | has($a)) | not))]) as $others
      | select($others | length > 0)
      | select(($s | se("aws:ResourceTag/Project")) != $p)
      | ($s | rtypes) as $types
      | select([$others[] as $a | $types[] | select(. as $t | ($e[$a] // []) | index($t) | not)] | length > 0)
      | ($s | sid) ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad changes or removes things that exist without being fenced by the Project tag ($project)"
  # What shows the content of a machine is fenced too, though it only reads.
  bad="$(pol --argjson s "$SENSITIVE_READS" --arg p "$project" '
    [ .Statement[]
      | select([acts[] | select(. as $a | $s | index($a))] | length > 0)
      | select(se("aws:ResourceTag/Project") != $p)
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad allows a read that shows what a machine holds (its user data, UEFI variables, console or password) without the fence of the Project tag ($project): a leaked key could read the machines of the rest of the account"

  # --- ec2:CreateTags only while something is created --------------------------
  bad="$(pol '
    [ .Statement[]
      | select(acts | index("CreateTags"))
      | select(((.Condition.StringEquals["ec2:CreateAction"] // []) | arr | length > 0) | not)
      | sid ] | join(", ")')"
  [ -z "$bad" ] || fail "statement $bad allows ec2:CreateTags without ec2:CreateAction: it could tag somebody else's resource into the fence"
  local v
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    grep -qxF "$v" <<<"$calls" || fail "ec2:CreateAction names $v, which is not a call in test/ec2-calls.txt"
    [[ "$TAGGING_CALLS" == *" $v "* ]] || fail "ec2:CreateAction names $v, which does not create what it tags (the calls that do: $TAGGING_CALLS)"
  done <<<"$(pol '[.Statement[] | .Condition.StringEquals["ec2:CreateAction"] // empty | arr[]] | unique[]')"

  # --- every call is allowed on each resource type it evaluates ----------------
  # The fence and the tag conditions only narrow: a statement that was dropped (the disk of a launch, the VPC of a group, the
  # network interface of an address) leaves the action listed in another statement, and the call is refused at the first apply.
  bad="$(pol --argjson needs "$NEEDS" --argjson calls "$(printf '%s\n' "$calls" | jq -R . | jq -sc .)" '
    . as $root
    | [ $needs | to_entries[]
        | select(.key as $a | $calls | index($a))
        | .key as $a | .value[] as $t
        | select(([ $root.Statement[] | select(acts | index($a)) | rtypes | (index("*") or index($t)) ] | any) | not)
        | "ec2:\($a) on \($t)" ] | join(", ")')"
  [ -z "$bad" ] || fail "iam-policy.json does not allow $bad, which the call evaluates: IAM would refuse it at the first apply"

  pass "iam-policy.json allows exactly the $(wc -l <<<"$calls" | tr -d ' ') EC2 calls of the module and the operator's stop and start (plus CreateTags), in $module_region: reads open (what shows a machine fenced), creating tagged Project=$project, $instance_type, a $volume_type disk of at most $volume_size GiB, encrypted, from the image $image_id, in the module's group; the rest fenced by the tag"
}

# --- The check must fail on a policy that is wrong ------------------------------
self_test() {
  local dir out count=0
  dir="$(mktemp -d)"
  trap 'rm -rf "$dir"' RETURN

  breaks() { # <label> <regex the failure must match> <jq filter that spoils the policy> [call that the module "starts" making] [call that it "stops" making]
    local label="$1" pattern="$2" filter="$3" extra="${4:-}" drop="${5:-}"
    jq "$jq_arr $filter" "$POLICY" >"$dir/policy.json" || fail "self-test: the filter of '$label' does not run"
    grep -vx "${drop:-__nothing__}" "$CALLS" >"$dir/calls.txt" || true
    if [ -n "$extra" ]; then printf '%s\n' "$extra" >>"$dir/calls.txt"; fi
    if out="$(IAM_POLICY="$dir/policy.json" EC2_CALLS="$dir/calls.txt" "$0" 2>&1)"; then
      fail "self-test: the check passed a policy that is wrong: $label"
    fi
    grep -Eq "$pattern" <<<"$out" || fail "self-test: '$label' failed, but not with /$pattern/: $out"
    count=$((count + 1))
    pass "refused: $label"
  }

  # a statement that allows a mutating action and is fenced by the Project tag
  local fenced='(.Statement[] | select(.Action | arr | index("ec2:TerminateInstances")))'
  # the statement of ec2:CreateTags, which is bound to the creating calls
  local tagging='(.Statement[] | select(.Action | arr | index("ec2:CreateTags")))'
  # the statement that lets RunInstances make the instance, the one of its disk, the one of its image, the one of its group, and the one of the other creates
  local launch='(.Statement[] | select((acts | index("RunInstances")) and (rtypes | index("instance"))))'
  local disk='(.Statement[] | select((acts | index("RunInstances")) and (rtypes | index("volume"))))'
  local image='(.Statement[] | select((acts | index("RunInstances")) and (rtypes | index("image"))))'
  local group='(.Statement[] | select((acts | index("RunInstances")) and (rtypes | index("security-group"))))'
  local creates='(.Statement[] | select(.Action | arr | index("ec2:AllocateAddress")))'
  # the two edges of the fence: the interface of an address, and a rule while it is authorized
  local edge_interface='(.Statement[] | select(.Sid == "TheUntaggedEdgesOfThoseCalls"))'
  local edge_rule='(.Statement[] | select(.Sid == "TheRulesWhileTheyAreAuthorized"))'
  local opened='{Effect: "Allow", Condition: {StringEquals: {"aws:RequestedRegion": "us-east-2"}}}'

  # the shape and the list of calls
  breaks "a wildcard action" 'wildcard action ec2:\*' '.Statement[0].Action |= (arr + ["ec2:*"])'
  breaks "an action of another service" 'iam:PassRole, which is not an EC2 action' '.Statement[0].Action |= (arr + ["iam:PassRole"])'
  breaks "a call the provider makes, not allowed" 'does not allow ec2:TerminateInstances' \
    '.Statement |= map(.Action |= (arr | map(select(. != "ec2:TerminateInstances"))))'
  breaks "a read the provider makes, not allowed" 'does not allow ec2:DescribeVpcs, which the provider calls' \
    '.Statement |= map(.Action |= (arr | map(select(. != "ec2:DescribeVpcs"))))'
  breaks "an action no call needs" 'allows ec2:DeleteVpc, which no call' '.Statement[0].Action |= (arr + ["ec2:DeleteVpc"])'
  breaks "a statement that denies" 'is not an Allow' '.Statement[0].Effect = "Deny"'
  breaks "a policy over the size that IAM accepts" 'characters without whitespace: IAM accepts at most 6144' '.Statement[0].Sid = ("A" * 6200)'
  breaks "NotAction" 'uses NotAction or NotResource' '.Statement[0] |= (. + {NotAction: ["ec2:DeleteVpc"]})'

  # the region
  breaks "a statement with no region" 'is not bound to the region' 'del(.Statement[0].Condition.StringEquals["aws:RequestedRegion"])'
  breaks "another region" 'is not bound to the region' '.Statement[0].Condition.StringEquals["aws:RequestedRegion"] = "us-east-1"'
  breaks "a resource in another region" 'is not an EC2 resource of any account' \
    "(.Statement[] | select(.Resource | arr | any(. != \"*\"))).Resource |= (arr | map(sub(\"us-east-2\"; \"us-east-1\")))"

  # N14: what is not a read or a create needs the fence, whatever its name starts with, and a resource without one is excused
  # per action, not per type
  breaks "a removal that no tag fences" 'without being fenced by the Project tag' \
    "del($fenced.Condition.StringEquals[\"aws:ResourceTag/Project\"])"
  breaks "a fence on another Project tag" 'fenced by another Project tag' \
    "$fenced.Condition.StringEquals[\"aws:ResourceTag/Project\"] = \"other\""
  local write
  for write in ResetInstanceAttribute UnassignPrivateIpAddresses DisableSerialConsoleAccess; do
    breaks "ec2:$write, a write of the account or of a thing that exists, with no fence" 'without being fenced by the Project tag' \
      ".Statement[0].Action |= (arr + [\"ec2:$write\"])" "$write"
  done
  for write in UnassignPrivateIpAddresses DeleteNetworkInterface ResetNetworkInterfaceAttribute ModifyNetworkInterfaceAttribute; do
    breaks "ec2:$write on the interface of an address, where only the association of the address is excused" 'without being fenced by the Project tag' \
      "$edge_interface.Action |= (arr + [\"ec2:$write\"])" "$write"
  done
  breaks "ec2:ModifySecurityGroupRules on a rule, where only the authorizing is excused" 'without being fenced by the Project tag' \
    ".Statement += [$opened + {Sid: \"R\", Action: \"ec2:ModifySecurityGroupRules\", Resource: \"arn:aws:ec2:us-east-2:*:security-group-rule/*\"}]" ModifySecurityGroupRules
  breaks "an authorizing on the interface of an address" 'without being fenced by the Project tag' \
    "$edge_interface.Action |= (arr + [\"ec2:AuthorizeSecurityGroupIngress\"])"
  breaks "an association of an address on a rule" 'without being fenced by the Project tag' \
    "$edge_rule.Action += [\"ec2:AssociateAddress\"]"
  # N23: the excuse of an edge is the one resource type of each action (EDGES), and nothing wider: not every resource, and not
  # the security group itself, which is what a rule is added to
  breaks "an association of an address on every resource, where only the interface of the address is excused" 'without being fenced by the Project tag' \
    ".Statement += [$opened + {Sid: \"Every\", Action: \"ec2:AssociateAddress\", Resource: \"*\"}]"
  breaks "an authorizing on a security group, where only the rule being authorized is excused" 'without being fenced by the Project tag' \
    ".Statement += [$opened + {Sid: \"Group\", Action: \"ec2:AuthorizeSecurityGroupIngress\", Resource: \"arn:aws:ec2:us-east-2:*:security-group/*\"}]"

  # N15: a wildcard in the type of a resource escapes the guards of what creates and of what changes
  breaks "RunInstances on every type of resource" 'is not an EC2 resource of any account' \
    ".Statement += [$opened + {Sid: \"Any\", Action: \"ec2:RunInstances\", Resource: \"arn:aws:ec2:us-east-2:*:*\"}]"
  breaks "RunInstances on a type with a wildcard and no slash" 'is not an EC2 resource of any account' \
    ".Statement += [$opened + {Sid: \"Inst\", Action: \"ec2:RunInstances\", Resource: \"arn:aws:ec2:us-east-2:*:instance*\"}]"
  breaks "every type of resource added to what a launch is given" 'is not an EC2 resource of any account' \
    '(.Statement[] | select(.Sid == "LaunchOnTopOfWhatItIsGiven")).Resource += ["arn:aws:ec2:us-east-2:*:*"]'
  breaks "the three creates on every type of resource, with no Project tag" 'is not an EC2 resource of any account' \
    "$creates |= (.Resource = \"arn:aws:ec2:us-east-2:*:*\" | del(.Condition.StringEquals[\"aws:RequestTag/Project\"]))"
  breaks "TerminateInstances on every type of resource, with no fence" 'is not an EC2 resource of any account|without being fenced' \
    ".Statement += [$opened + {Sid: \"T\", Action: \"ec2:TerminateInstances\", Resource: \"arn:aws:ec2:us-east-2:*:*\"}]"
  # N23: the same, with the slash that a looser pattern of the type would let through (the wildcard is then the type, and the
  # guards of what creates only look for the "*" that stands alone)
  breaks "RunInstances on every type of resource, with a slash after the wildcard" 'is not an EC2 resource of any account' \
    ".Statement += [$opened + {Sid: \"Any\", Action: \"ec2:RunInstances\", Resource: \"arn:aws:ec2:us-east-2:*:*/*\"}]"
  breaks "RunInstances on a type with a wildcard and a slash" 'is not an EC2 resource of any account' \
    ".Statement += [$opened + {Sid: \"Inst\", Action: \"ec2:RunInstances\", Resource: \"arn:aws:ec2:us-east-2:*:instance*/*\"}]"

  # N11: what creates asks for the Project tag, and RunInstances for the module's type
  breaks "RunInstances for any instance type" 'launches instances of a type other than the module' \
    "del($launch.Condition.StringEquals[\"ec2:InstanceType\"])"
  breaks "RunInstances for another instance type" 'launches instances of a type other than the module' \
    "$launch.Condition.StringEquals[\"ec2:InstanceType\"] = \"p5.48xlarge\""
  breaks "an instance launched without the Project tag" 'creates without requiring aws:RequestTag/Project' \
    "del($launch.Condition.StringEquals[\"aws:RequestTag/Project\"])"
  breaks "a disk made without the Project tag" 'creates without requiring aws:RequestTag/Project' \
    "del($disk.Condition.StringEquals[\"aws:RequestTag/Project\"])"
  breaks "an address, a group or a key made without the Project tag" 'creates without requiring aws:RequestTag/Project' \
    "del($creates.Condition.StringEquals[\"aws:RequestTag/Project\"])"
  breaks "a create on every resource" 'creates on every resource' "$creates.Resource = \"*\""
  # N24: the tag is asked for on what every create of a statement makes, not only on what the first one makes
  breaks "two creates in one statement, the group made without the Project tag because the address comes first" 'creates without requiring aws:RequestTag/Project' \
    ".Statement += [$opened + {Sid: \"TwoCreates\", Action: [\"ec2:AllocateAddress\", \"ec2:CreateSecurityGroup\"], Resource: \"arn:aws:ec2:us-east-2:*:security-group/*\"}]"

  # N19: a create on a type of resource that no create of its statement evaluates for the module has no guard of its own, and the
  # region would be its only condition
  local kind
  for kind in launch-template snapshot spot-instances-request capacity-reservation placement-group license-configuration; do
    breaks "RunInstances on $kind, which the launch of the module does not evaluate" 'resource type that none of the creating calls' \
      ".Statement += [$opened + {Sid: \"Kind\", Action: \"ec2:RunInstances\", Resource: \"arn:aws:ec2:us-east-2:*:$kind/*\"}]"
  done
  for kind in ipv4pool-ec2 ipam-pool; do
    breaks "AllocateAddress on $kind, which the address of the module does not evaluate" 'resource type that none of the creating calls' \
      ".Statement += [$opened + {Sid: \"Kind\", Action: \"ec2:AllocateAddress\", Resource: \"arn:aws:ec2:us-east-2:*:$kind/*\"}]"
  done
  breaks "a launch template added to the statement that makes the address, the group and the key, with the tag kept" 'resource type that none of the creating calls' \
    '(.Statement[] | select(.Sid == "CreateTheAddressTheGroupAndTheKeyWithTheProjectTag")).Resource += ["arn:aws:ec2:us-east-2:*:launch-template/*"]'

  # N17: the disk of a launch is the module's, and the image is of the module's owner
  breaks "a disk of any type" 'launches a disk that is not the module' "del($disk.Condition.StringEquals[\"ec2:VolumeType\"])"
  breaks "a disk of another type" 'launches a disk that is not the module' "$disk.Condition.StringEquals[\"ec2:VolumeType\"] = \"io2\""
  breaks "a disk of any size" 'launches a disk that is not the module' "del($disk.Condition.NumericLessThanEquals)"
  breaks "a disk of another size" 'launches a disk that is not the module' "$disk.Condition.NumericLessThanEquals[\"ec2:VolumeSize\"] = \"1000\""
  breaks "a disk that may be unencrypted" 'launches a disk that is not the module' "del($disk.Condition.Bool)"
  breaks "a disk that must not be encrypted" 'launches a disk that is not the module' "$disk.Condition.Bool[\"ec2:Encrypted\"] = \"false\""
  breaks "a disk with provisioned IOPS, no cap" 'launches a disk that is not the module' "del($disk.Condition.NumericLessThanEqualsIfExists[\"ec2:VolumeIops\"])"
  breaks "a disk with more IOPS than the baseline" 'launches a disk that is not the module' "$disk.Condition.NumericLessThanEqualsIfExists[\"ec2:VolumeIops\"] = \"16000\""
  breaks "a disk with provisioned throughput, no cap" 'launches a disk that is not the module' "del($disk.Condition.NumericLessThanEqualsIfExists[\"ec2:VolumeThroughput\"])"
  breaks "a disk with more throughput than the baseline" 'launches a disk that is not the module' "$disk.Condition.NumericLessThanEqualsIfExists[\"ec2:VolumeThroughput\"] = \"1000\""
  breaks "a disk whose IOPS cap is the strict operator, false when the request does not carry the key" 'launches a disk that is not the module' \
    "$disk.Condition |= (.NumericLessThanEquals += {\"ec2:VolumeIops\": \"3000\"} | del(.NumericLessThanEqualsIfExists[\"ec2:VolumeIops\"]))"
  breaks "an image of any id" 'launches from images other than the one the module pins' "$image.Resource = \"arn:aws:ec2:us-east-2::image/*\""
  breaks "another image" 'launches from images other than the one the module pins' "$image.Resource = \"arn:aws:ec2:us-east-2::image/ami-0123456789abcdef0\""
  breaks "a second image beside the pinned one" 'launches from images other than the one the module pins' "$image.Resource = [$image.Resource, \"arn:aws:ec2:us-east-2::image/*\"]"
  local stopping='(.Statement[] | select(.Sid == "StopAndStartOnlyTheMachineOfTheModule"))'
  breaks "a stop or start of any machine" 'without being fenced by the Project tag' "del($stopping.Condition.StringEquals[\"aws:ResourceTag/Project\"])"
  breaks "the operator's stop, not allowed" 'does not allow ec2:StopInstances' "$stopping.Action = [\"ec2:StartInstances\"]"

  # N16: a machine of the key joins only the module's group, and what shows a machine is fenced
  breaks "a launch into any security group" 'lets RunInstances join any security-group' "del($group.Condition.StringEquals[\"aws:ResourceTag/Project\"])"
  breaks "any security group added to what a launch is given" 'lets RunInstances join any security-group' \
    '(.Statement[] | select(.Sid == "LaunchOnTopOfWhatItIsGiven")).Resource += ["arn:aws:ec2:us-east-2:*:security-group/*"]'
  breaks "the user data of any machine, read" 'shows what a machine holds' '.Statement[0].Action |= (arr + ["ec2:DescribeInstanceAttribute"])'
  breaks "the attributes of the machine, read with no fence" 'shows what a machine holds' \
    '(.Statement[] | select((.Action | arr | index("ec2:DescribeInstanceAttribute")) and (.Resource != "*"))) |= del(.Condition.StringEquals["aws:ResourceTag/Project"])'
  breaks "the password of any machine, read" 'shows what a machine holds' '.Statement[0].Action |= (arr + ["ec2:GetPasswordData"])' GetPasswordData
  # N20 and B2: the UEFI variables of any machine, which the provider asks about an image and ignores the answer to, are not allowed at all
  breaks "the UEFI variables of any machine, read" 'shows what a machine holds|refused on purpose' '.Statement[0].Action |= (arr + ["ec2:GetInstanceUefiData"])'
  breaks "the UEFI variables of the module's machine, read" 'allows ec2:GetInstanceUefiData, which the provider calls and lets fail' \
    '(.Statement[] | select(.Sid == "ReadTheAttributesOfTheModulesMachineOnly")).Action |= (arr + ["ec2:GetInstanceUefiData"])'
  breaks "the address of the module put on the interface of another team" 'without being fenced by the Project tag' \
    "$edge_interface.Action |= (arr + [\"ec2:AssociateAddress\"])"
  breaks "the address of the module put on any interface, in a statement of its own" 'without being fenced by the Project tag' \
    ".Statement += [$opened + {Sid: \"AnyInterface\", Action: \"ec2:AssociateAddress\", Resource: \"arn:aws:ec2:us-east-2:*:network-interface/*\"}]"
  breaks "the machine of an association, with no fence" 'does not allow ec2:AssociateAddress on instance|without being fenced' \
    '(.Statement[] | select(.Sid == "ActOnGroupsAndAddressesOnlyWhenTheyCarryTheProjectTag")).Resource |= (arr | map(select(test("instance/") | not)))'

  # N12: ec2:CreateTags only during the calls that create
  breaks "ec2:CreateTags for any resource" 'ec2:CreateTags without ec2:CreateAction' "del($tagging.Condition.StringEquals[\"ec2:CreateAction\"])"
  breaks "ec2:CreateTags for the rules of any group, with no CreateAction" 'ec2:CreateTags without ec2:CreateAction' \
    ".Statement += [$opened + {Sid: \"TagAnyRule\", Action: \"ec2:CreateTags\", Resource: \"arn:aws:ec2:us-east-2:*:security-group-rule/*\"}]"
  breaks "ec2:CreateTags during a call that is not listed" 'ec2:CreateAction names CreateVolume' \
    "$tagging.Condition.StringEquals[\"ec2:CreateAction\"] |= (arr + [\"CreateVolume\"])"
  breaks "ec2:CreateTags during a call that does not create" 'ec2:CreateAction names TerminateInstances, which does not create' \
    "$tagging.Condition.StringEquals[\"ec2:CreateAction\"] |= (arr + [\"TerminateInstances\"])"
  breaks "ec2:CreateTags during a create that the module no longer calls" 'ec2:CreateAction names ImportKeyPair, which is not a call' \
    '.Statement |= map(if (.Action | arr | index("ec2:ImportKeyPair")) then (.Action |= (arr | map(select(. != "ec2:ImportKeyPair"))) | .Resource |= (arr | map(select(test("key-pair/") | not)))) else . end)' "" ImportKeyPair

  # a statement dropped, or a resource left out of one: the action stays in the list, and the call is refused at the first apply
  breaks "the disk of a launch, which no statement allows any more" 'does not allow ec2:RunInstances on volume' \
    "(.Statement |= map(select(((acts | index(\"RunInstances\")) and (rtypes | index(\"volume\"))) | not)))"
  breaks "the image of a launch, which no statement allows any more" 'does not allow ec2:RunInstances on image' \
    "(.Statement |= map(select(((acts | index(\"RunInstances\")) and (rtypes | index(\"image\"))) | not)))"
  breaks "the group of a launch, which no statement allows any more" 'does not allow ec2:RunInstances on security-group' \
    "(.Statement |= map(select(((acts | index(\"RunInstances\")) and (rtypes | index(\"security-group\"))) | not)))"
  breaks "the attributes of a machine, allowed on disks and not on instances" 'does not allow ec2:DescribeInstanceAttribute on instance' \
    '(.Statement[] | select(.Sid == "ReadTheAttributesOfTheModulesMachineOnly")).Resource = "arn:aws:ec2:us-east-2:*:volume/*"'
  breaks "the VPC that the security group is made in, which no statement allows any more" 'does not allow ec2:CreateSecurityGroup on vpc' \
    '.Statement |= map(select(.Sid != "CreateTheGroupInsideTheVpc"))'
  breaks "the network interface of an address, which no statement allows any more" 'does not allow ec2:DisassociateAddress on network-interface' \
    '.Statement |= map(select(.Sid != "TheUntaggedEdgesOfThoseCalls"))'
  breaks "the rule while it is authorized, which no statement allows any more" 'does not allow ec2:AuthorizeSecurityGroupIngress on security-group-rule' \
    '.Statement |= map(select(.Sid != "TheRulesWhileTheyAreAuthorized"))'

  printf '\nAll %s refusals of the check held.\n' "$count"
}

case "${1:-}" in
  "") check ;;
  self-test) self_test ;;
  *)
    echo "usage: $0 [self-test]" >&2
    exit 64
    ;;
esac
