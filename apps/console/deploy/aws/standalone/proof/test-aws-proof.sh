#!/usr/bin/env bash
# Test aws-proof without AWS, GitHub or a machine: terraform, aws, gh, ssh, scp and date are stand-ins that record
# their calls and answer from files a case sets. git, python3, perl, shasum and ssh-keygen are the real ones.
#
#   proof/test-aws-proof.sh [directory holding aws-proof, report.py, ...]   # default: the directory of this script
#
# One repository is made per run, with a bare "origin" that the executor reaches through a url.insteadOf, so
# `remote.origin.url` still names filipexyz/ravi. Exit 0 when every case passed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${1:-$HERE}"
SRC="$(cd "$SRC" && pwd)"
MODULE_REAL="$(cd "$HERE/.." && pwd)"
APP_REAL="$(cd "$MODULE_REAL/../../.." && pwd)"

T="$(mktemp -d)"
HOLDERS=()
cleanup_suite() {
  local h; for h in "${HOLDERS[@]}"; do kill "$h" 2>/dev/null || true; done
  chmod -R u+rwx "$T" 2>/dev/null || true; rm -rf "$T"
}
trap cleanup_suite EXIT
FAILURES=0
CASES=0

# ------------------------------------------------------------------------------------------- the repository
ORIGIN="$T/origin.git"
SEED="$T/seed"
WORK="$T/work"
git init -q --bare "$ORIGIN"
git init -q "$SEED"
g() { git -C "$SEED" -c user.name=test -c user.email=test@example.test -c commit.gpgsign=false "$@"; }
mkdir -p "$SEED/release"
printf '{"publicKey":"00aa"}\n' >"$SEED/release/trust-anchor.json"
g add -A && g commit -qm main && g branch -M main
P="$SEED/apps/console/deploy/aws/standalone"
mkdir -p "$P/proof" "$SEED/apps/console/deploy/standalone/e2e" "$SEED/apps/console/modules/a"
cp "$MODULE_REAL"/main.tf "$MODULE_REAL"/outputs.tf "$MODULE_REAL"/variables.tf "$MODULE_REAL"/versions.tf \
  "$MODULE_REAL"/cloud-init.yaml.tftpl "$MODULE_REAL"/.terraform.lock.hcl "$P/"
cp "$SRC"/aws-proof "$SRC"/report.py "$SRC"/plan-check.py "$SRC"/state-owner.py "$SRC"/vm-steps.sh "$P/proof/"
cp "$MODULE_REAL/proof/browser-tools.sh" "$P/proof/"
cp "$APP_REAL/deploy/standalone/e2e/flows.mjs" "$SEED/apps/console/deploy/standalone/e2e/"
printf '#!/bin/sh\nexit 0\n' >"$SEED/apps/console/deploy/standalone/install.sh"
printf '{"id":"a"}\n' >"$SEED/apps/console/modules/a/module.json"
printf 'FROM scratch\n' >"$SEED/apps/console/Dockerfile.selfhost"
chmod +x "$P/proof/aws-proof"
g checkout -q -b dev && g add -A && g commit -qm dev
# The commit under test: the Console source and the installer both change, with markers the stand-in machine checks;
# its .gitattributes names a filter that this computer has configured (it must never run).
g checkout -q -b feature
printf 'feature\n' >"$SEED/apps/console/PROOF_MARKER"
printf '# feature-installer\n' >>"$SEED/apps/console/deploy/standalone/install.sh"
printf 'PROOF_MARKER filter=evil\n' >"$SEED/apps/console/.gitattributes"
g add -A && g commit -qm feature
FEATURE="$(git -C "$SEED" rev-parse HEAD)"
# A commit that also changes the module the executor runs from origin/dev.
g checkout -q -b exec-change && printf '# change\n' >>"$P/README.md" && g add -A && g commit -qm exec
EXEC_CHANGE="$(git -C "$SEED" rev-parse HEAD)"
# A commit whose installer directory is a symbolic link to a directory of this computer.
mkdir -p "$T/victim/e2e" && echo keep >"$T/victim/e2e/keep"
g checkout -q -b symlink dev && rm -rf "$SEED/apps/console/deploy/standalone" && ln -s "$T/victim" "$SEED/apps/console/deploy/standalone" \
  && g add -A && g commit -qm symlink
SYMLINK="$(git -C "$SEED" rev-parse HEAD)"
# A commit on no branch of origin.
g checkout -q --detach dev && printf 'local\n' >"$SEED/apps/console/LOCAL" && g add -A && g commit -qm local
LOCAL_ONLY="$(git -C "$SEED" rev-parse HEAD)"
git -C "$SEED" push -q "$ORIGIN" main dev feature exec-change symlink
git clone -q "$ORIGIN" "$WORK"
git -C "$WORK" remote set-url origin https://github.com/filipexyz/ravi.git
git -C "$WORK" config "url.$ORIGIN.insteadOf" https://github.com/filipexyz/ravi.git
# Its command has ".sh arg" in it: the name of the filter must still be read as "evil".
git -C "$WORK" config filter.evil.smudge "touch '$T/filter-ran'; cat; : script.sh arg"
git -C "$WORK" fetch -q "$SEED" "$LOCAL_ONLY"
git -C "$WORK" checkout -q --detach origin/dev
EXEC="$WORK/apps/console/deploy/aws/standalone/proof/aws-proof"
DEV="$(git -C "$WORK" rev-parse origin/dev)"

# ------------------------------------------------------------------------------------------- the stand-ins
BIN="$T/bin"
mkdir -p "$BIN"
HOST_IP=203.0.113.77
ACCOUNT_ID=123456789012
IMAGE="sha256-$(printf 'a%.0s' $(seq 1 64))"

cat >"$BIN/terraform" <<'EOF'
#!/usr/bin/env bash
dir=""; args=()
for a in "$@"; do case "$a" in -chdir=*) dir="${a#-chdir=}" ;; *) args+=("$a") ;; esac; done
cmd="${args[0]}"
echo "terraform $cmd $dir" >>"$FAKE/calls"
case "$cmd" in init | plan | apply | destroy) echo "noise SENTINEL-terraform $FAKE_HOST" ;; esac # the log may carry anything
state() { # the module's resources, tagged for the round and linked to each other
  python3 - "$dir/terraform.tfstate" "$(cat "$dir/../run-id")" <<'PY'
import json, sys
path, run = sys.argv[1], sys.argv[2]
tags = {"ravi:run": run, "Project": "ravi-standalone"}
def r(kind, attributes):
    return {"mode": "managed", "type": kind, "name": "this", "instances": [{"attributes": attributes}]}
res = [
    r("aws_instance", {"id": "i-1", "tags_all": tags}),
    r("aws_eip", {"id": "eipalloc-1", "allocation_id": "eipalloc-1", "tags_all": tags}),
    r("aws_security_group", {"id": "sg-1", "tags_all": tags}),
    r("aws_key_pair", {"id": "k-1", "tags_all": tags}),
    r("aws_vpc_security_group_ingress_rule", {"security_group_id": "sg-1"}),
    r("aws_eip_association", {"instance_id": "i-1", "allocation_id": "eipalloc-1"}),
]
json.dump({"version": 4, "resources": res}, open(path, "w"))
PY
}
case "$cmd" in
  init)
    if [ -f "$FAKE/change_checkout" ]; then echo ': changed-after-launch' >>"$FAKE_WORK/apps/console/deploy/aws/standalone/proof/vm-steps.sh"; fi
    exit 0 ;;
  plan)
    for a in "${args[@]}"; do
      case "$a" in
        -detailed-exitcode) exit "$(cat "$FAKE/replan_exit" 2>/dev/null || echo 0)" ;;
        -out=*) : >"${a#-out=}" ;;
      esac
    done
    exit 0 ;;
  show)
    if [ -f "$FAKE/deadline_at_apply" ]; then
      # Move the clock so that the round has 4 seconds left when apply starts (the deadline is in the round's tags).
      python3 - "$dir/../run.tfvars.json" >"$FAKE/clock_offset" <<'PY'
import calendar, json, sys, time
expires = json.load(open(sys.argv[1]))["tags"]["ravi:expires"]
deadline = calendar.timegm(time.strptime(expires, "%Y-%m-%dT%H:%M:%SZ")) - 900 - 1800
print(deadline - int(time.time()) - 4)
PY
    fi
    python3 - "$(cat "$FAKE/plan_action" 2>/dev/null || echo create)" <<'PY'
import json, sys
act = sys.argv[1]
changes = [{"mode": "managed", "type": "r%d" % i, "change": {"actions": ["create"]}} for i in range(8)]
changes.append({"mode": "managed", "type": "aws_instance", "change": {"actions": [act]}})
changes.append({"mode": "data", "type": "aws_ami", "change": {"actions": ["read"]}})
print(json.dumps({"resource_changes": changes}))
PY
    ;;
  apply)
    state
    if [ -f "$FAKE/apply_hang" ]; then trap '' TERM ALRM; sleep 60; fi # a child that ignores the polite signals
    [ -f "$FAKE/apply_fail" ] && exit 1
    exit 0 ;;
  output) printf '%s' "$FAKE_HOST" ;;
  destroy)
    n=$(( $(cat "$FAKE/destroy_calls" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE/destroy_calls"
    refused='Error: disassociating EC2 EIP (eipassoc-1): operation error EC2: DisassociateAddress, https response error StatusCode: 403, api error UnauthorizedOperation: You are not authorized to perform this operation.'
    if [ "$n" = 1 ] && [ -f "$FAKE/destroy_disassociate_once" ]; then echo "$refused"; exit 1; fi
    if [ "$n" = 1 ] && [ -f "$FAKE/destroy_other_error" ]; then echo "$refused"; echo 'Error: deleting EC2 Instance (i-1): api error InvalidParameterValue'; exit 1; fi
    if [ "$n" = 1 ] && [ -f "$FAKE/destroy_refused_then_killed" ]; then echo "$refused"; exit 137; fi
    # A second destroy that fails even though the state ends empty: its exit alone must fail the cleanup.
    if [ "$n" = 2 ] && [ -f "$FAKE/destroy_second_fail" ]; then echo '{"version": 4, "resources": []}' >"$dir/terraform.tfstate"; echo 'Error: still there'; exit 1; fi
    [ -f "$FAKE/destroy_keeps_state" ] && exit 0
    [ -f "$FAKE/destroy_fail" ] && exit 1
    echo '{"version": 4, "resources": []}' >"$dir/terraform.tfstate"
    exit 0 ;;
  *) exit 0 ;;
esac
EOF

cat >"$BIN/aws" <<'EOF'
#!/usr/bin/env bash
echo "aws $*" >>"$FAKE/calls"
case "$1 $2" in
  "sts get-caller-identity") printf '%s\n' "$FAKE_ACCOUNT" ;;
  "ec2 "describe-*)
    if [ -f "$FAKE/aws_down" ]; then exit 255; fi
    if [ "$2" = describe-instances ] && [ -f "$FAKE/instance_alive" ]; then echo 1; exit 0; fi
    n=$(( $(cat "$FAKE/describe_calls" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE/describe_calls"
    # The first read of the account (four calls) may see nothing where a later one sees a resource.
    if [ "$n" -gt 4 ] && [ -f "$FAKE/leftover_later" ]; then cat "$FAKE/leftover_later"; else cat "$FAKE/leftover" 2>/dev/null || echo 0; fi ;;
  *) exit 1 ;;
esac
EOF

cat >"$BIN/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >>"$FAKE/calls"
tool() { printf 'tool %s\n' "$1"; }
hashof() { tool "$1" | shasum -a 256 | cut -d' ' -f1; }
case "$1 $2" in
  "release download")
    dir=""; version="$3"; while [ $# -gt 0 ]; do [ "$1" = -D ] && dir="$2"; shift; done
    version="${version#v}"
    tool ravi-bootstrap.js >"$dir/ravi-bootstrap.js"
    tool ravi-stage-from-dir.js >"$dir/ravi-stage-from-dir.js"
    if [ -f "$FAKE/anchor_bad" ]; then printf '{"publicKey":"ff"}\n'; else printf '{"publicKey":"00aa"}\n'; fi >"$dir/ravi-trust-anchor.json"
    printf '{"version":"%s","channel":"next","repository":"filipexyz/ravi","commit":"%s"}\n' "$version" "$(printf 'b%.0s' $(seq 1 40))" \
      >"$dir/ravi-next-$version-linux-x64-gnu.json"
    echo pkg >"$dir/ravi-next-$version-linux-x64-gnu.bin.gz" ;;
  "attestation verify") [ -f "$FAKE/attest_fail" ] && exit 1; exit 0 ;;
  "run list") cat "$FAKE/runs" 2>/dev/null || echo '[{"databaseId":42,"displayTitle":"Release 3.261229.1 (next)","attempt":1,"conclusion":"success"}]' ;;
  "run view")
    [ -f "$FAKE/log_fail" ] && exit 1
    step="Prepare (token, no key; read-only on GitHub) - attestation"
    [ -f "$FAKE/hash_elsewhere" ] && step="Sign"
    printf 'release\t%s\t2026-12-30T00:00:00Z tool-sha256 ravi-bootstrap.js %s\n' "$step" "$(hashof ravi-bootstrap.js)"
    printf 'release\t%s\t2026-12-30T00:00:00Z tool-sha256 ravi-stage-from-dir.js %s\n' "$step" "$(hashof ravi-stage-from-dir.js)" ;;
  "api repos/filipexyz/ravi/actions/runs/42/approvals")
    cat "$FAKE/approvals" 2>/dev/null || echo '[{"state":"approved","environments":[{"name":"release-signing"}],"user":{"login":"x"}}]' ;;
  "api "repos/filipexyz/ravi/pulls/*)
    n=$(( $(cat "$FAKE/pr_calls" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE/pr_calls"
    if [ "$n" -gt 1 ] && [ -f "$FAKE/pr_head_end" ]; then head="$(cat "$FAKE/pr_head_end")"; else head="$(cat "$FAKE/pr_head")"; fi
    echo "$head $(cat "$FAKE/pr_repo" 2>/dev/null || echo filipexyz/ravi)" ;;
  *) exit 1 ;;
esac
EOF

cat >"$BIN/scp" <<'EOF'
#!/usr/bin/env bash
echo "scp $*" >>"$FAKE/calls"
mkdir -p "$FAKE/vm"
files=(); skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in -i|-o|-F) skip=1 ;; -*) ;; *@*:) ;; *) files+=("$a") ;; esac
done
cp -R "${files[@]}" "$FAKE/vm/"
EOF

cat >"$BIN/ssh" <<'EOF'
#!/usr/bin/env bash
cmd="${*: -1}"
echo "ssh $*" >>"$FAKE/calls"
[ "$cmd" = true ] && { [ -f "$FAKE/ssh_down" ] && exit 255; exit 0; }
case "$cmd" in
  *"mv ~/release ~/ravi-release"*) rm -rf "$FAKE/vm/ravi-release"; mv "$FAKE/vm/release" "$FAKE/vm/ravi-release"; exit 0 ;;
esac
read -r -a words <<<"$cmd"
step="${words[2]}"; arg="${words[3]:-}"
echo "temporary password: SENTINEL-password-1234 $FAKE_HOST sk-ant-oat01-SENTINEL" >&2 # what a machine may print
[ -f "$FAKE/clock_jump_after_$step" ] && echo 100000 >"$FAKE/clock_offset"
# Valid results, then more than the limit of blank lines: only the size limit stops it.
if [ -f "$FAKE/flood_$step" ]; then for c in console.root console.login console.signin; do echo "RESULT $c pass code_307"; done
  echo "RESULT idp.openid pass code_200"; echo "RESULT idp.admin pass code_404"; echo "RESULT idp.issuer pass match"
  # shellcheck disable=SC2046
  printf '\n%.0s' $(seq 1 300000); exit 0; fi # written by this shell itself, so the size limit stops it
if [ -f "$FAKE/vm_$step" ]; then cat "$FAKE/vm_$step"; exit "$(cat "$FAKE/vm_$step.rc" 2>/dev/null || echo 0)"; fi
r() { echo "RESULT $*"; }
marker="$(cat "$FAKE/marker" 2>/dev/null || echo feature)"
case "$step" in
  ready) r machine.ready pass ok ;;
  received)
    if [ -f "$FAKE/received_bad" ]; then r artifacts.console_src pass "$(printf 'c%.0s' $(seq 1 64))"
    else r artifacts.console_src pass "$(shasum -a 256 "$FAKE/vm/console-src.tar.gz" | cut -d' ' -f1)"; fi
    r artifacts.bundle pass "$(shasum -a 256 "$FAKE/vm/bundle.tar.gz" | cut -d' ' -f1)"
    r artifacts.release pass "$( (cd "$FAKE/vm/ravi-release" && shasum -a 256 -- * | LC_ALL=C sort) | shasum -a 256 | cut -d' ' -f1)" ;;
  docker) r docker.present pass installed ;;
  build)
    # The image comes from the source that was sent: the marker of the commit under test must be in it.
    if [ "$(tar -xzOf "$FAKE/vm/console-src.tar.gz" PROOF_MARKER 2>/dev/null)" = "$marker" ]; then r console.image pass "$FAKE_IMAGE"
    else r console.image fail wrong_source; exit 1; fi ;;
  ravi) r ravi.cli pass version_match; r ravi.version pass "$(cat "$FAKE/vm_version" 2>/dev/null || echo "$arg")" ;;
  install)
    # The installer comes from the bundle that was sent: with the feature commit it carries the feature's change.
    if [ -n "$marker" ] && ! tar -xzOf "$FAKE/vm/bundle.tar.gz" ./deploy/standalone/install.sh | grep -q feature-installer; then
      r install.exit fail nonzero; exit 1
    fi
    r install.exit pass zero
    # As the installer does: installation.json, from the bundle's SOURCE_REVISION, in a directory only "root" opens
    # (mode 000 here, since the test user owns it). The result line comes from the real reader in vm-steps.sh, which
    # gets in only through the sudo of the stand-in machine.
    root="$FAKE/vmroot"; vmhome="$FAKE/vmhome"
    mkdir -p "$root" "$vmhome/.ravi/distribution/current/bin"
    chmod 700 "$root"
    printf '{"sourceRevision":"%s"}\n' "$(tar -xzOf "$FAKE/vm/bundle.tar.gz" ./SOURCE_REVISION)" >"$root/installation.json"
    chmod 644 "$root/installation.json"; chmod 000 "$root"
    cp "$FAKE_SUDO" "$vmhome/.ravi/distribution/current/bin/sudo"
    HOME="$vmhome" AWS_PROOF_INSTALL_ROOT="$root" bash "$FAKE/vm/vm-steps.sh" revision
    r console.running_image pass "$(cat "$FAKE/running_image" 2>/dev/null || echo "$FAKE_IMAGE")"
    r daemon.status pass ready ;;
  curls) for c in console.root console.login console.signin; do r "$c" pass code_307; done
         r idp.openid pass code_200; r idp.admin pass code_404; r idp.issuer pass match ;;
  browser) r browser.tools pass ready ;;
  onboarding) r owner.onboarding pass password_changed ;;
  link) r ravi.login pass approved; r ravi.whoami pass org_match; r ravi.project pass created; r ravi.bases pass exit_zero ;;
  cleanup) r vm.cleanup pass session_removed ;;
  *) r vm.step fail unknown_step; exit 2 ;;
esac
EOF

# The machine's sudo: root can open the installation directory that the user cannot.
cat >"$T/vm-sudo" <<'EOF'
#!/usr/bin/env bash
[ "$1" = -n ] && shift
chmod 700 "$AWS_PROOF_INSTALL_ROOT"
rc=0; "$@" || rc=$?
chmod 000 "$AWS_PROOF_INSTALL_ROOT"
exit "$rc"
EOF
chmod +x "$T/vm-sudo"

REAL_DATE="$(command -v date)"
cat >"$BIN/date" <<EOF
#!/usr/bin/env bash
if [ "\$*" = "-u +%s" ]; then echo \$(( \$($REAL_DATE -u +%s) + \$(cat "\$FAKE/clock_offset" 2>/dev/null || echo 0) )); else exec $REAL_DATE "\$@"; fi
EOF
chmod +x "$BIN"/*

# ------------------------------------------------------------------------------------------- the cases
new_case() { # name
  CASES=$((CASES + 1)); NAME="$1"
  FAKE="$T/case-$CASES"; HOMEDIR="$FAKE/home"
  mkdir -p "$FAKE" "$HOMEDIR"
  printf '%s\n' "$FEATURE" >"$FAKE/pr_head"
  rm -f "$T/filter-ran"
}
run() { # args... -> sets RC, OUT
  RC=0
  OUT="$(env -i PATH="$BIN:/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v python3)"):$(dirname "$(command -v git)")" \
    HOME="$HOMEDIR" FAKE="$FAKE" FAKE_WORK="$WORK" AWS_PROOF_PROFILE="${PROFILE_ENV-prova}" FAKE_HOST="$HOST_IP" FAKE_ACCOUNT="$ACCOUNT_ID" FAKE_IMAGE="$IMAGE" FAKE_SUDO="$T/vm-sudo" \
    AWS_PROOF_SSH_RETRY_SECONDS=0 AWS_PROOF_SETTLE_SECONDS=0 "$EXEC" "$@" 2>&1)" || RC=$?
}
ok_run() { run run --console "sha:$FEATURE" --ravi release:3.261229.1 --pr filipexyz/ravi#7 "$@"; }
RUNS_OF() { printf '%s' "$HOMEDIR/ravi-standalone-proof/runs"; }
round() { # the newest round (ids sort by time; the stand-in earlier rounds use rr-000...)
  local all=("$(RUNS_OF)"/rr-*)
  printf '%s\n' "${all[${#all[@]}-1]}"
}
fail() { echo "FAIL [$NAME] $*"; echo "$OUT" | sed 's/^/    /' | tail -n 15; FAILURES=$((FAILURES + 1)); }
expect_rc() { [ "$RC" = "$1" ] || fail "exit $RC, expected $1"; }
called() { grep -q -- "$1" "$FAKE/calls" 2>/dev/null; }
expect_called() { called "$1" || fail "expected a call matching '$1'"; }
expect_not_called() { if called "$1"; then fail "unexpected call matching '$1'"; fi; }
field() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); exec("print(" + sys.argv[2] + ")")' "$(round)/result.json" "$1"; }
expect_field() { local got; got="$(field "$1" 2>/dev/null || echo "<none>")"; [ "$got" = "$2" ] || fail "$1 = $got, expected $2"; }
expect_receipt() { grep -q -- "$1" "$(round)/receipts.jsonl" 2>/dev/null || fail "no receipt matching $1"; }
expect_no_leak() {
  local f
  for f in "$(round)/result.json" "$(round)/summary.md" "$(round)/receipts.jsonl"; do
    if grep -E -q "$HOST_IP|$ACCOUNT_ID|SENTINEL|sk-ant-|192\.0\.2\.9" "$f"; then fail "private value in $(basename "$f")"; fi
  done
  if printf '%s' "$OUT" | grep -E -q "$HOST_IP|$ACCOUNT_ID|SENTINEL|sk-ant-|192\.0\.2\.9"; then fail "private value on stdout"; fi
}
hold_lock() { # a process that holds the lock, as a terraform still applying after its shell died would
  mkdir -p "$(RUNS_OF)"
  perl -MFcntl=:flock -e 'open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; sleep 120' "$(RUNS_OF)/.lock" &
  HOLDER=$!; HOLDERS+=("$HOLDER")
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -f "$(RUNS_OF)/.lock" ] && break; sleep 0.2; done
  sleep 0.5
}

# --- what is proven is named, and only what can be named exactly
new_case "no --console"; run run --ravi release:3.261229.1; expect_rc 2; expect_not_called terraform
# These refusals come before anything is fetched or asked of GitHub: no gh call at all, not only no terraform.
new_case "no --ravi"; run run --console "sha:$FEATURE" --pr filipexyz/ravi#7; expect_rc 2; expect_not_called "gh "; expect_not_called terraform
new_case "short sha"; run run --console "sha:${DEV:0:12}" --ravi release:3.261229.1; expect_rc 2; expect_not_called "gh "; expect_not_called terraform
new_case "channel instead of version"; run run --console "sha:$FEATURE" --ravi release:next --pr filipexyz/ravi#7; expect_rc 2; expect_not_called "gh "; expect_not_called terraform
new_case "ravi from a commit"; run run --console "sha:$FEATURE" --ravi "sha:$FEATURE"; expect_rc 2; expect_not_called terraform
new_case "unknown scenario"; ok_run --scenarios ravi-os-c1; expect_rc 2; expect_not_called terraform
new_case "an option is given twice"; ok_run --ravi release:3.261229.2; expect_rc 2; expect_not_called terraform
new_case "an option without its value"; run run --console "sha:$FEATURE" --ravi; expect_rc 2; expect_not_called terraform
new_case "a padded deadline"; ok_run --max-minutes 020; expect_rc 2; expect_not_called terraform
new_case "an unknown option is not echoed"; run run --SECRETVALUE-xyz; expect_rc 2
if printf '%s' "$OUT" | grep -q SECRETVALUE; then fail "the unknown option was echoed"; fi
new_case "no AWS profile named"; PROFILE_ENV=""; ok_run; PROFILE_ENV=prova; expect_rc 2; expect_not_called "gh "; expect_not_called terraform
new_case "commit on no branch"; run run --console "sha:$LOCAL_ONLY" --ravi release:3.261229.1; expect_rc 2; expect_not_called terraform
new_case "a commit not in origin/dev without --pr"; run run --console "sha:$FEATURE" --ravi release:3.261229.1; expect_rc 2; expect_not_called terraform
new_case "not the PR head"; printf '%s\n' "$DEV" >"$FAKE/pr_head"; ok_run; expect_rc 2; expect_not_called terraform
new_case "PR from a fork"; echo someone/ravi >"$FAKE/pr_repo"; ok_run; expect_rc 2; expect_not_called terraform

new_case "executor not on origin/dev"
git -C "$WORK" checkout -q --detach origin/feature
ok_run; expect_rc 2; expect_not_called terraform
run sweep; expect_rc 2; expect_not_called terraform
git -C "$WORK" checkout -q --detach origin/dev

# --- the round
new_case "passes"
ok_run
expect_rc 0
expect_field 'd["status"]' pass
expect_field 'd["executor_exit"]' 0
expect_field 'd["requested"]["console"]' "sha:$FEATURE"
expect_field 'd["tested"]["console"]["sha"]' "$FEATURE"
expect_field 'd["tested"]["console"]["revision_on_machine"]' "$FEATURE"
expect_field 'd["tested"]["console"]["image"] == d["tested"]["console"]["running_image"] != ""' True
expect_field 'len(d["tested"]["console"]["bundle_sha256"])' 64
expect_field 'd["tested"]["ravi"]["version_on_machine"]' 3.261229.1
expect_field 'd["tested"]["ravi"]["sha"]' "$(printf 'b%.0s' $(seq 1 40))"
expect_field 'd["executor"]["sha"]' "$DEV"
expect_field 'd["install_mode"]' fresh
expect_field '"update_from_previous" in d["not_covered"]' True
expect_field '"executor_changed" in d["not_covered"]' False
expect_field 'd["pr"]["head_at_end"]' "$FEATURE"
[ "$(head -n 1 "$(round)/summary.md")" = "Coverage: fresh install only. An update from an earlier version was not tested." ] \
  || fail "summary does not open with the coverage"
sed -n 2p "$(round)/summary.md" | grep -q '^Limit: from install.sh on' || fail "summary does not state the limit of a commit acting against the proof"
expect_field '"adversarial_commit" in d["not_covered"]' True
expect_called "terraform destroy"
expect_no_leak
[ ! -e "$T/filter-ran" ] || fail "a filter named by the commit's .gitattributes ran on this computer"
grep '^ssh ' "$FAKE/calls" | grep -v -- '-F /dev/null' >/dev/null && fail "an ssh call reads the user's configuration"
grep '^ssh ' "$FAKE/calls" | grep -v -- 'ForwardAgent=no' >/dev/null && fail "an ssh call may forward the agent"
[ "$(stat -c %a "$(round)" 2>/dev/null || stat -f %Lp "$(round)")" = 700 ] || fail "round directory is not 0700"
run status; [ "$OUT" = free ] || fail "status after a round: $OUT"

new_case "the checkout changes after the round started"
touch "$FAKE/change_checkout"; ok_run; expect_rc 0
if grep -q changed-after-launch "$FAKE/vm/vm-steps.sh"; then fail "the round used the changed checkout"; fi
expect_field 'd["executor"]["sha"]' "$DEV"
git -C "$WORK" checkout -q -- apps/console/deploy/aws/standalone/proof/vm-steps.sh

new_case "a commit already in origin/dev, without --pr"
echo "" >"$FAKE/marker"
run run --console "sha:$DEV" --ravi release:3.261229.1
expect_rc 0; expect_field 'd["status"]' pass

new_case "a commit that changes the executor"
printf '%s\n' "$EXEC_CHANGE" >"$FAKE/pr_head"
run run --console "sha:$EXEC_CHANGE" --ravi release:3.261229.1 --pr filipexyz/ravi#7
expect_field '"executor_changed" in d["not_covered"]' True

new_case "PR head moves during the round"
printf '%s\n' "$DEV" >"$FAKE/pr_head_end"; ok_run
expect_rc 1; expect_field 'd["status"]' stale_head; expect_called "terraform destroy"

new_case "machine installed another commit"
printf 'RESULT install.exit pass zero\nRESULT console.revision pass %s\nRESULT console.running_image pass %s\nRESULT daemon.status pass ready\n' "$DEV" "$IMAGE" >"$FAKE/vm_install"
ok_run; expect_rc 1; expect_field 'd["status"]' artifact_mismatch; expect_called "terraform destroy"

new_case "machine installed another Ravi"
echo 3.261229.2 >"$FAKE/vm_version"; ok_run; expect_rc 1; expect_field 'd["status"]' artifact_mismatch

new_case "the running Console is not the image built"
echo "sha256-$(printf 'd%.0s' $(seq 1 64))" >"$FAKE/running_image"; ok_run; expect_rc 1; expect_field 'd["status"]' artifact_mismatch

new_case "what arrived is not what was sent"
touch "$FAKE/received_bad"; ok_run; expect_rc 1; expect_not_called "vm-steps.sh build"; expect_receipt '"check":"match.console_src","result":"fail"'

new_case "anchor differs from main"; touch "$FAKE/anchor_bad"; ok_run; expect_rc 2; expect_not_called "terraform plan"
new_case "attestation fails"; touch "$FAKE/attest_fail"; ok_run; expect_rc 2; expect_not_called "terraform plan"
new_case "a commit whose installer directory is a link outside the round"
printf '%s\n' "$SYMLINK" >"$FAKE/pr_head"
run run --console "sha:$SYMLINK" --ravi release:3.261229.1 --pr filipexyz/ravi#7
expect_rc 2; expect_not_called terraform
[ -f "$T/victim/e2e/keep" ] || fail "a file outside the round was removed"

new_case "plan replaces something"; echo delete >"$FAKE/plan_action"; ok_run
expect_rc 2; expect_not_called "terraform apply"; expect_not_called "terraform destroy"
[ ! -f "$(round)/private/APPLY_STARTED" ] || fail "apply marked as started"

new_case "apply fails halfway"; touch "$FAKE/apply_fail"; ok_run; expect_rc 1; expect_called "terraform destroy"
new_case "drift after apply"; echo 2 >"$FAKE/replan_exit"; ok_run; expect_rc 1; expect_called "terraform destroy"

new_case "a child that ignores the polite signals is stopped at the deadline"
touch "$FAKE/apply_hang" "$FAKE/deadline_at_apply"
started="$(date +%s)"; ok_run; took=$(( $(date +%s) - started ))
expect_rc 1; expect_called "terraform destroy"; expect_receipt '"check":"terraform.apply","result":"fail"'
[ "$took" -lt 40 ] || fail "the hung apply was not stopped (${took}s)"

new_case "a step on the machine fails"
printf 'RESULT console.login fail code_200\n' >"$FAKE/vm_curls"; echo 1 >"$FAKE/vm_curls.rc"
ok_run; expect_rc 1; expect_field 'd["status"]' fail; expect_not_called "vm-steps.sh browser"; expect_called "terraform destroy"

new_case "a step prints every result and then its transport fails"
printf 'RESULT ravi.login pass approved\nRESULT ravi.whoami pass org_match\nRESULT ravi.project pass created\nRESULT ravi.bases pass exit_zero\n' >"$FAKE/vm_link"
echo 255 >"$FAKE/vm_link.rc"
ok_run; expect_rc 1; expect_field 'd["status"] != "pass"' True; expect_receipt '"check":"vm.link","result":"fail","code":"exit_255"'

new_case "a result line of the wrong shape"
printf 'RESULT owner.onboarding pass ../../x\n' >"$FAKE/vm_onboarding"
ok_run; expect_rc 1; expect_receipt '"check":"vm.onboarding","result":"fail","code":"bad_result_line"'; expect_called "terraform destroy"

new_case "a check the step does not report, named after an address"
printf 'RESULT 192.0.2.9 pass ok\nRESULT browser.tools pass ready\n' >"$FAKE/vm_browser"
ok_run; expect_rc 1; expect_receipt '"check":"vm.browser","result":"fail","code":"bad_result_line"'; expect_no_leak

new_case "a word that is not one of the check's codes"
printf 'RESULT browser.tools pass sentinela_privada\n' >"$FAKE/vm_browser"
ok_run; expect_rc 1; expect_receipt '"check":"vm.browser","result":"fail","code":"bad_result_line"'
if grep -q sentinela_privada "$(round)/receipts.jsonl" "$(round)/result.json" "$(round)/summary.md"; then fail "the word was written"; fi
if printf '%s' "$OUT" | grep -q sentinela_privada; then fail "the word was printed"; fi

new_case "a line that is not a result, before a valid one"
printf 'hello\nRESULT browser.tools pass ready\n' >"$FAKE/vm_browser"
ok_run; expect_rc 1; expect_receipt '"check":"vm.browser","result":"fail","code":"bad_result_line"'

new_case "a check reported twice"
printf 'RESULT browser.tools pass ready\nRESULT browser.tools fail other\n' >"$FAKE/vm_browser"
ok_run; expect_rc 1; expect_receipt '"check":"vm.browser","result":"fail","code":"bad_result_line"'

new_case "a code that is not of its check's shape"
printf 'RESULT install.exit pass zero\nRESULT console.revision pass sentinela_privada\nRESULT console.running_image pass %s\nRESULT daemon.status pass ready\n' "$IMAGE" >"$FAKE/vm_install"
ok_run; expect_rc 1
if grep -q sentinela_privada "$(round)/receipts.jsonl" "$(round)/result.json" "$(round)/summary.md"; then fail "the opaque code was written"; fi
if printf '%s' "$OUT" | grep -q sentinela_privada; then fail "the opaque code was printed"; fi

new_case "a machine that prints too much"
touch "$FAKE/flood_curls"; ok_run; expect_rc 1; expect_called "terraform destroy"
expect_receipt '"check":"vm.curls","result":"fail"'
[ ! -e "$(round)/private/vm-curls.out" ] || fail "the raw machine output was kept"

for private in "$ACCOUNT_ID" "$HOST_IP" sk-ant-oat01-abc; do
  new_case "a private value in a result code ($private)"
  printf 'RESULT ravi.login pass approved\nRESULT ravi.whoami pass %s\nRESULT ravi.project pass created\nRESULT ravi.bases pass exit_zero\n' "$private" >"$FAKE/vm_link"
  ok_run; expect_rc 1; expect_no_leak
  if grep -q -- "$private" "$(round)/receipts.jsonl"; then fail "private value in the receipts"; fi
done

new_case "a private value inside a code of a valid shape"
printf 'RESULT install.exit pass zero\nRESULT console.revision pass %s%s\nRESULT console.running_image pass %s\nRESULT daemon.status pass ready\n' \
  "$ACCOUNT_ID" "$(printf 'a%.0s' $(seq 1 28))" "$IMAGE" >"$FAKE/vm_install"
ok_run; expect_rc 1; expect_no_leak
expect_receipt '"check":"console.revision","result":"inconclusive","code":"redacted"'

# The report on its own: a round whose every check passed is "pass" only if the executor also ended with 0.
report_pass_case() { # name executor-exit expected-status
  new_case "report: $1"
  local d="$FAKE/round" c code sha40 img
  mkdir -p "$d"; sha40="$FEATURE"; img="$IMAGE"
  printf '{"schema":2,"requested":{"console":"sha:%s","ravi":"release:3.261229.1"},"tested":{"console":{"sha":"%s","tree":"t","archive_sha256":"%s","bundle_sha256":"%s"},"ravi":{"kind":"release","version":"3.261229.1","sha":"%s","release_sha256":"%s"}},"executor":{"sha":"%s"},"install_mode":"fresh","not_covered":[]}\n' \
    "$sha40" "$sha40" "$(printf 'c%.0s' $(seq 1 64))" "$(printf 'c%.0s' $(seq 1 64))" "$(printf 'b%.0s' $(seq 1 40))" "$(printf 'c%.0s' $(seq 1 64))" "$DEV" >"$d/meta.json"
  : >"$d/receipts.jsonl"
  for c in $(python3 -c 'import ast,sys; t=ast.parse(open(sys.argv[1]).read()); print(" ".join(next(n.value for n in t.body if isinstance(n, ast.Assign) and n.targets[0].id=="REQUIRED").elts[i].value for i in range(len(next(n.value for n in t.body if isinstance(n, ast.Assign) and n.targets[0].id=="REQUIRED").elts))))' "$SRC/report.py"); do
    case "$c" in console.revision) code="$sha40" ;; console.image | console.running_image) code="$img" ;; ravi.version) code=3.261229.1 ;; *) code=ok ;; esac
    printf '{"phase":"proof","check":"%s","result":"pass","code":"%s","at":"x"}\n' "$c" "$code" >>"$d/receipts.jsonl"
  done
  RC=0; python3 -I "$SRC/report.py" "$d" "$HOST_IP" "$ACCOUNT_ID" 0 "$2" >/dev/null 2>&1 || RC=$?; OUT=""
  python3 -c 'import json,sys; s=json.load(open(sys.argv[1]))["status"]; sys.exit(0 if s==sys.argv[2] else 1)' "$d/result.json" "$3" || fail "status is not $3"
}
report_pass_case "every check passed and the executor ended with 0" 0 pass
report_pass_case "every check passed but the executor did not end cleanly" 1 incomplete

# The report is the second barrier: given receipts that carry a private value, it writes neither file's content.
report_case() { # name receipt-code
  new_case "report refuses ($1)"
  local d="$FAKE/round"; mkdir -p "$d"
  printf '{"schema":2,"requested":{"console":"sha:%s","ravi":"release:3.261229.1"},"tested":{"console":{"sha":"%s","tree":"t"},"ravi":{"kind":"release","version":"3.261229.1"}},"executor":{"sha":"%s"},"install_mode":"fresh","not_covered":[]}\n' \
    "$FEATURE" "$FEATURE" "$DEV" >"$d/meta.json"
  printf '{"phase":"proof","check":"ravi.whoami","result":"pass","code":"%s","at":"x"}\n' "$2" >"$d/receipts.jsonl"
  RC=0; python3 -I "$SRC/report.py" "$d" "$HOST_IP" "$ACCOUNT_ID" 0 0 >/dev/null 2>&1 || RC=$?
  OUT=""
  expect_rc 1
  python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["status"]=="report_refused" else 1)' "$d/result.json" || fail "report written"
  if grep -q -- "$2" "$d/result.json" "$d/summary.md"; then fail "private value written"; fi
}
report_case account "$ACCOUNT_ID"
report_case credential sk-ant-oat01-abc
report_case address "$HOST_IP"

new_case "the deadline passes"
touch "$FAKE/clock_jump_after_install"; ok_run
expect_rc 1; expect_not_called "vm-steps.sh curls"; expect_called "terraform destroy"
expect_receipt '"code":"deadline"'

new_case "destroy fails"; touch "$FAKE/destroy_fail"; ok_run; expect_rc 3; expect_field 'd["status"]' cleanup_unproven
new_case "the first destroy is refused only on DisassociateAddress"
touch "$FAKE/destroy_disassociate_once"; ok_run; expect_rc 0
[ "$(grep -c 'terraform destroy' "$FAKE/calls")" = 2 ] || fail "expected exactly two destroys"
new_case "the first destroy fails on more than DisassociateAddress"
touch "$FAKE/destroy_other_error"; ok_run; expect_rc 3
[ "$(grep -c 'terraform destroy' "$FAKE/calls")" = 1 ] || fail "a destroy was repeated after another error"
new_case "the refusal while the instance is still there"
touch "$FAKE/destroy_disassociate_once" "$FAKE/instance_alive"; ok_run; expect_rc 3
[ "$(grep -c 'terraform destroy' "$FAKE/calls")" = 1 ] || fail "a destroy was repeated with the instance alive"
new_case "the refusal, then the destroy killed"
touch "$FAKE/destroy_refused_then_killed"; ok_run; expect_rc 3
[ "$(grep -c 'terraform destroy' "$FAKE/calls")" = 1 ] || fail "a destroy was repeated after a kill"
new_case "the second destroy fails"
touch "$FAKE/destroy_disassociate_once" "$FAKE/destroy_second_fail"; ok_run; expect_rc 3
new_case "a destroy that says it worked but leaves the state"; touch "$FAKE/destroy_keeps_state"; ok_run; expect_rc 3
new_case "something is left after destroy"; echo 1 >"$FAKE/leftover"; ok_run; expect_rc 3
new_case "something shows up on the second read"; echo 1 >"$FAKE/leftover_later"; ok_run; expect_rc 3
new_case "the account cannot be read after destroy"; touch "$FAKE/aws_down"; ok_run; expect_rc 3

# --- one round at a time, and the next one starts by destroying an unfinished one
new_case "another round, or a command it started, holds the lock"
hold_lock
ok_run; expect_rc 2; expect_not_called terraform
run sweep; expect_rc 2; expect_not_called terraform
run status; case "$OUT" in busy*) ;; *) fail "status with the lock held: $OUT" ;; esac
kill "$HOLDER" 2>/dev/null || true

pending_round() { # id owner-of-state [account] [nostate]
  local d; d="$(RUNS_OF)/$1"
  mkdir -p "$d/private/tf" "$d/private/module" "$d/logs"; chmod -R 700 "$HOMEDIR/ravi-standalone-proof"
  echo "$1" >"$d/private/run-id"; : >"$d/private/APPLY_STARTED"; echo '{"aws_profile":"prova"}' >"$d/private/run.tfvars.json"
  echo "${3:-$ACCOUNT_ID}" >"$d/private/account"
  cp "$WORK/apps/console/deploy/aws/standalone"/*.tf "$WORK/apps/console/deploy/aws/standalone/.terraform.lock.hcl" "$d/private/module/"
  cp "$SRC/state-owner.py" "$d/private/state-owner.py"
  [ "${4:-}" = nostate ] && return 0
  python3 -c 'import json,sys; json.dump({"resources":[{"mode":"managed","type":"aws_instance","instances":[{"attributes":{"id":"i-9","tags_all":{"ravi:run":sys.argv[2]}}}]}]},open(sys.argv[1],"w"))' \
    "$d/private/tf/terraform.tfstate" "$2"
}

new_case "an unfinished round blocks the next one"
pending_round rr-000000000000-1 rr-000000000000-1
ok_run; expect_rc 3; expect_not_called "terraform plan"; expect_not_called "terraform destroy"
run status; case "$OUT" in "free, with an unfinished round"*) ;; *) fail "status: $OUT" ;; esac

new_case "sweep destroys an unfinished round, then a round runs"
pending_round rr-000000000000-1 rr-000000000000-1
run sweep; expect_rc 0; expect_called "terraform destroy"
printf '%s' "$OUT" | grep -q "sweep rr-000000000000-1 destroyed" || fail "sweep did not report the round"
[ -f "$(RUNS_OF)/rr-000000000000-1/private/CLEAN" ] || fail "earlier round not cleaned"
ok_run; expect_rc 0

new_case "an unfinished round that cannot be destroyed"
pending_round rr-000000000000-1 rr-000000000000-1; touch "$FAKE/destroy_fail"
run sweep; expect_rc 3
ok_run; expect_rc 3; expect_not_called "terraform plan"

new_case "a state that is not the round's is never destroyed"
pending_round rr-000000000000-1 rr-someone-else
run sweep; expect_rc 3; expect_not_called "terraform destroy"

new_case "a round of another account is never destroyed from here"
pending_round rr-000000000000-1 rr-000000000000-1 111111111111
run sweep; expect_rc 3; expect_not_called "terraform destroy"

new_case "an apply that started without a saved state stays pending"
pending_round rr-000000000000-1 rr-000000000000-1 "$ACCOUNT_ID" nostate
run sweep; expect_rc 3; expect_not_called "terraform destroy"
[ ! -f "$(RUNS_OF)/rr-000000000000-1/private/CLEAN" ] || fail "a round without its state was marked clean"

new_case "status"; run status; expect_rc 0; [ "$OUT" = free ] || fail "status: $OUT"

# --- the state check on its own: what it lets terraform destroy
state_case() { # name expected-exit python-resources
  new_case "state: $1"
  python3 -c 'import json,sys; json.dump({"resources": json.loads(sys.argv[2])}, open(sys.argv[1], "w"))' "$FAKE/s.json" "$3"
  RC=0; python3 -I "$SRC/state-owner.py" "$FAKE/s.json" rr-a || RC=$?; OUT=""
  expect_rc "$2"
}
T_A='{"ravi:run":"rr-a"}'
OWN="{\"mode\":\"managed\",\"type\":\"aws_instance\",\"instances\":[{\"attributes\":{\"id\":\"i-a\",\"tags_all\":$T_A}}]},{\"mode\":\"managed\",\"type\":\"aws_eip\",\"instances\":[{\"attributes\":{\"id\":\"e-a\",\"allocation_id\":\"e-a\",\"tags_all\":$T_A}}]},{\"mode\":\"managed\",\"type\":\"aws_security_group\",\"instances\":[{\"attributes\":{\"id\":\"sg-a\",\"tags_all\":$T_A}}]}"
state_case "the round's, linked" 0 "[$OWN,{\"mode\":\"managed\",\"type\":\"aws_eip_association\",\"instances\":[{\"attributes\":{\"instance_id\":\"i-a\",\"allocation_id\":\"e-a\"}}]},{\"mode\":\"managed\",\"type\":\"aws_vpc_security_group_ingress_rule\",\"instances\":[{\"attributes\":{\"security_group_id\":\"sg-a\"}}]}]"
state_case "an association with another round's machine" 1 "[$OWN,{\"mode\":\"managed\",\"type\":\"aws_eip_association\",\"instances\":[{\"attributes\":{\"instance_id\":\"i-b\",\"allocation_id\":\"e-a\"}}]}]"
state_case "a rule of another group" 1 "[$OWN,{\"mode\":\"managed\",\"type\":\"aws_vpc_security_group_ingress_rule\",\"instances\":[{\"attributes\":{\"security_group_id\":\"sg-b\"}}]}]"
state_case "a resource type the module does not have" 1 "[$OWN,{\"mode\":\"managed\",\"type\":\"aws_s3_bucket\",\"instances\":[{\"attributes\":{\"id\":\"b\"}}]}]"
state_case "an address without its allocation id, and an association without one" 1 "[{\"mode\":\"managed\",\"type\":\"aws_instance\",\"instances\":[{\"attributes\":{\"id\":\"i-a\",\"tags_all\":$T_A}}]},{\"mode\":\"managed\",\"type\":\"aws_eip\",\"instances\":[{\"attributes\":{\"id\":\"\",\"tags_all\":$T_A}}]},{\"mode\":\"managed\",\"type\":\"aws_eip_association\",\"instances\":[{\"attributes\":{\"instance_id\":\"i-a\"}}]}]"
state_case "a rule tagged for another round" 1 "[$OWN,{\"mode\":\"managed\",\"type\":\"aws_vpc_security_group_ingress_rule\",\"instances\":[{\"attributes\":{\"security_group_id\":\"sg-a\",\"tags_all\":{\"ravi:run\":\"rr-b\"}}}]}]"
state_case "only untagged resources" 1 "[{\"mode\":\"managed\",\"type\":\"aws_eip_association\",\"instances\":[{\"attributes\":{\"instance_id\":\"i-a\",\"allocation_id\":\"e-a\"}}]}]"

echo "aws-proof: $CASES cases, $FAILURES failed"
[ "$FAILURES" -eq 0 ]
