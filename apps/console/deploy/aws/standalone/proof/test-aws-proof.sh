#!/usr/bin/env bash
# Test aws-proof without AWS, GitHub or a machine: terraform, aws, gh, ssh, scp and date are stand-ins that record
# their calls and answer from files a case sets. git, python3, perl, shasum and ssh-keygen are the real ones.
#
#   proof/test-aws-proof.sh [directory holding aws-proof, report.py, ...]   # default: the directory of this script
#
# Each case builds nothing on its own: one repository is made per run, with a bare "origin" that the executor reaches
# through a url.insteadOf, so `remote.origin.url` still names filipexyz/ravi. Exit 0 when every case passed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${1:-$HERE}"
SRC="$(cd "$SRC" && pwd)"
MODULE_REAL="$(cd "$HERE/.." && pwd)"
APP_REAL="$(cd "$MODULE_REAL/../../.." && pwd)"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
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
# The commit under test: a change to the Console only, with a marker the stand-in machine looks for in the source.
g checkout -q -b feature && printf 'feature\n' >"$SEED/apps/console/PROOF_MARKER" && g add -A && g commit -qm feature
FEATURE="$(git -C "$SEED" rev-parse HEAD)"
# A commit that also changes the module the executor runs from origin/dev.
g checkout -q -b exec-change && printf '# change\n' >>"$P/README.md" && g add -A && g commit -qm exec
EXEC_CHANGE="$(git -C "$SEED" rev-parse HEAD)"
# A commit on no branch of origin.
g checkout -q --detach dev && printf 'local\n' >"$SEED/apps/console/LOCAL" && g add -A && g commit -qm local
LOCAL_ONLY="$(git -C "$SEED" rev-parse HEAD)"
git -C "$SEED" push -q "$ORIGIN" main dev feature exec-change
git clone -q "$ORIGIN" "$WORK"
git -C "$WORK" remote set-url origin https://github.com/filipexyz/ravi.git
git -C "$WORK" config "url.$ORIGIN.insteadOf" https://github.com/filipexyz/ravi.git
git -C "$WORK" fetch -q origin "$LOCAL_ONLY" 2>/dev/null || git -C "$WORK" fetch -q "$SEED" "$LOCAL_ONLY"
git -C "$WORK" checkout -q --detach origin/dev
EXEC="$WORK/apps/console/deploy/aws/standalone/proof/aws-proof"
DEV="$(git -C "$WORK" rev-parse origin/dev)"

# ------------------------------------------------------------------------------------------- the stand-ins
BIN="$T/bin"
mkdir -p "$BIN"
HOST_IP=203.0.113.77
ACCOUNT_ID=123456789012

cat >"$BIN/terraform" <<'EOF'
#!/usr/bin/env bash
dir=""; args=()
for a in "$@"; do case "$a" in -chdir=*) dir="${a#-chdir=}" ;; *) args+=("$a") ;; esac; done
cmd="${args[0]}"
echo "terraform $cmd $dir" >>"$FAKE/calls"
case "$cmd" in init | plan | apply | destroy) echo "noise SENTINEL-terraform $FAKE_HOST" ;; esac # the log may carry anything
run_id() { cat "$dir/../run-id" 2>/dev/null || cat "$FAKE/current-run" 2>/dev/null; }
state() { # tagged resources
  python3 - "$dir/terraform.tfstate" "$1" <<'PY'
import json, sys
path, run = sys.argv[1], sys.argv[2]
tags = {"ravi:run": run, "Project": "ravi-standalone"}
res = [{"mode": "managed", "type": t, "name": "this", "instances": [{"attributes": {"tags_all": tags}}]}
       for t in ("aws_instance", "aws_eip", "aws_security_group", "aws_key_pair")]
res.append({"mode": "managed", "type": "aws_vpc_security_group_ingress_rule", "name": "admin", "instances": [{"attributes": {}}]})
json.dump({"version": 4, "resources": res}, open(path, "w"))
PY
}
case "$cmd" in
  init) exit 0 ;;
  plan)
    for a in "${args[@]}"; do
      case "$a" in
        -detailed-exitcode) exit "$(cat "$FAKE/replan_exit" 2>/dev/null || echo 0)" ;;
        -out=*) : >"${a#-out=}" ;;
      esac
    done
    exit 0 ;;
  show)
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
    cp "$dir/../run-id" "$FAKE/current-run"
    state "$(run_id)"
    [ -f "$FAKE/apply_fail" ] && exit 1
    exit 0 ;;
  output) printf '%s' "$FAKE_HOST" ;;
  destroy)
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
    cat "$FAKE/leftover" 2>/dev/null || echo 0 ;;
  *) exit 1 ;;
esac
EOF

cat >"$BIN/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >>"$FAKE/calls"
tool() { printf 'tool %s\n' "$1"; }
hash() { tool "$1" | shasum -a 256 | cut -d' ' -f1; }
case "$1 $2" in
  "release download")
    dir=""; while [ $# -gt 0 ]; do [ "$1" = -D ] && dir="$2"; shift; done
    tool ravi-bootstrap.js >"$dir/ravi-bootstrap.js"
    tool ravi-stage-from-dir.js >"$dir/ravi-stage-from-dir.js"
    if [ -f "$FAKE/anchor_bad" ]; then printf '{"publicKey":"ff"}\n'; else printf '{"publicKey":"00aa"}\n'; fi >"$dir/ravi-trust-anchor.json"
    echo pkg >"$dir/package.bin.gz" ;;
  "attestation verify") [ -f "$FAKE/attest_fail" ] && exit 1; exit 0 ;;
  "run list") cat "$FAKE/runs" 2>/dev/null || echo '[{"databaseId":42,"attempt":1,"conclusion":"success"}]' ;;
  "run view") echo "noise"; echo "tool-sha256 ravi-bootstrap.js $(hash ravi-bootstrap.js)"; echo "tool-sha256 ravi-stage-from-dir.js $(hash ravi-stage-from-dir.js)" ;;
  "api repos/filipexyz/ravi/actions/runs/42/approvals") echo 1 ;;
  "api "repos/filipexyz/ravi/pulls/*)
    n=$(( $(cat "$FAKE/pr_calls" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE/pr_calls"
    if [ "$n" -gt 1 ] && [ -f "$FAKE/pr_head_end" ]; then head="$(cat "$FAKE/pr_head_end")"; else head="$(cat "$FAKE/pr_head")"; fi
    echo "$head $(cat "$FAKE/pr_repo" 2>/dev/null || echo filipexyz/ravi)" ;;
  *) exit 1 ;;
esac
EOF

cat >"$BIN/scp" <<'EOF'
#!/usr/bin/env bash
echo "scp" >>"$FAKE/calls"
mkdir -p "$FAKE/vm"
files=(); skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in -i|-o) skip=1 ;; -*) ;; *@*:) ;; *) files+=("$a") ;; esac
done
cp -R "${files[@]}" "$FAKE/vm/"
EOF

cat >"$BIN/ssh" <<'EOF'
#!/usr/bin/env bash
cmd="${*: -1}"
echo "ssh $cmd" >>"$FAKE/calls"
[ "$cmd" = true ] && { [ -f "$FAKE/ssh_down" ] && exit 255; exit 0; }
case "$cmd" in
  *"mv ~/release ~/ravi-release"*) rm -rf "$FAKE/vm/ravi-release"; mv "$FAKE/vm/release" "$FAKE/vm/ravi-release"; exit 0 ;;
esac
set -- $cmd
step="$3"; arg="${4:-}"
echo "temporary password: SENTINEL-password-1234 $FAKE_HOST sk-ant-oat01-SENTINEL" # what a machine may print
[ -f "$FAKE/clock_jump_after_$step" ] && echo 100000 >"$FAKE/clock_offset"
if [ -f "$FAKE/vm_$step" ]; then cat "$FAKE/vm_$step"; exit "$(cat "$FAKE/vm_$step.rc" 2>/dev/null || echo 0)"; fi
r() { echo "RESULT $*"; }
case "$step" in
  ready) r machine.ready pass ok ;;
  docker) r docker.present pass installed ;;
  build)
    # The image comes from the source that was sent: the marker of the commit under test must be in it.
    if [ "$(tar -xzOf "$FAKE/vm/console-src.tar.gz" ./PROOF_MARKER 2>/dev/null)" = feature ]; then
      r console.image pass "sha256-$(printf 'a%.0s' $(seq 1 64))"
    else r console.image fail wrong_source; exit 1; fi ;;
  ravi) r ravi.cli pass version_match; r ravi.version pass "$(cat "$FAKE/vm_version" 2>/dev/null || echo "$arg")" ;;
  install)
    r install.exit pass zero
    r console.revision pass "$(tar -xzOf "$FAKE/vm/bundle.tar.gz" ./SOURCE_REVISION)"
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
}
run() { # args... -> sets RC, OUT
  RC=0
  OUT="$(env -i PATH="$BIN:/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v python3)"):$(dirname "$(command -v git)")" \
    HOME="$HOMEDIR" FAKE="$FAKE" FAKE_HOST="$HOST_IP" FAKE_ACCOUNT="$ACCOUNT_ID" AWS_PROOF_SSH_RETRY_SECONDS=0 \
    "$EXEC" "$@" 2>&1)" || RC=$?
}
ok_run() { run run --console "sha:$FEATURE" --ravi release:3.261229.1 "$@"; }
round() { # the newest round (ids sort by time; the stand-in earlier rounds use rr-000...)
  local all=("$HOMEDIR"/ravi-standalone-proof/runs/rr-*)
  printf '%s\n' "${all[${#all[@]}-1]}"
}
fail() { echo "FAIL [$NAME] $*"; echo "$OUT" | sed 's/^/    /' | tail -n 15; FAILURES=$((FAILURES + 1)); }
expect_rc() { [ "$RC" = "$1" ] || fail "exit $RC, expected $1"; }
called() { grep -q -- "$1" "$FAKE/calls" 2>/dev/null; }
expect_called() { called "$1" || fail "expected a call matching '$1'"; }
expect_not_called() { ! called "$1" || fail "unexpected call matching '$1'"; }
field() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); exec("print(" + sys.argv[2] + ")")' "$(round)/result.json" "$1"; }
expect_field() { local got; got="$(field "$1" 2>/dev/null || echo "<none>")"; [ "$got" = "$2" ] || fail "$1 = $got, expected $2"; }
expect_no_leak() {
  local f
  for f in "$(round)/result.json" "$(round)/summary.md"; do
    if grep -E -q "$HOST_IP|$ACCOUNT_ID|SENTINEL|sk-ant-" "$f"; then fail "private value in $(basename "$f")"; fi
  done
  if printf '%s' "$OUT" | grep -E -q "$HOST_IP|$ACCOUNT_ID|SENTINEL|sk-ant-"; then fail "private value on stdout"; fi
}

# --- what is proven is named, and only what can be named exactly
new_case "no --console"; run run --ravi release:3.261229.1; expect_rc 2; expect_not_called terraform
new_case "no --ravi"; run run --console "sha:$FEATURE"; expect_rc 2; expect_not_called terraform
new_case "short sha"; run run --console "sha:${FEATURE:0:12}" --ravi release:3.261229.1; expect_rc 2; expect_not_called terraform
new_case "channel instead of version"; run run --console "sha:$FEATURE" --ravi release:next; expect_rc 2; expect_not_called terraform
new_case "ravi from a commit"; run run --console "sha:$FEATURE" --ravi "sha:$FEATURE"; expect_rc 2; expect_not_called terraform
new_case "unknown scenario"; ok_run --scenarios ravi-os-c1; expect_rc 2; expect_not_called terraform
new_case "commit on no branch"; run run --console "sha:$LOCAL_ONLY" --ravi release:3.261229.1; expect_rc 2; expect_not_called terraform
new_case "not the PR head"; printf '%s\n' "$DEV" >"$FAKE/pr_head"; ok_run --pr filipexyz/ravi#7; expect_rc 2; expect_not_called terraform
new_case "PR from a fork"; echo someone/ravi >"$FAKE/pr_repo"; ok_run --pr filipexyz/ravi#7; expect_rc 2; expect_not_called terraform

new_case "executor not on origin/dev"
git -C "$WORK" checkout -q --detach origin/feature
ok_run; expect_rc 2; expect_not_called terraform
git -C "$WORK" checkout -q --detach origin/dev

# --- the round
new_case "passes"
ok_run --pr filipexyz/ravi#7
expect_rc 0
expect_field 'd["status"]' pass
expect_field 'd["requested"]["console"]' "sha:$FEATURE"
expect_field 'd["tested"]["console"]["sha"]' "$FEATURE"
expect_field 'd["tested"]["console"]["revision_on_machine"]' "$FEATURE"
expect_field 'd["tested"]["ravi"]["version_on_machine"]' 3.261229.1
expect_field 'd["executor"]["sha"]' "$DEV"
expect_field 'd["install_mode"]' fresh
expect_field '"update_from_previous" in d["not_covered"]' True
expect_field '"executor_changed" in d["not_covered"]' False
expect_field 'd["pr"]["head_at_end"]' "$FEATURE"
[ "$(head -n 1 "$(round)/summary.md")" = "Coverage: fresh install only. An update from an earlier version was not tested." ] \
  || fail "summary does not open with the coverage"
expect_called "terraform destroy"
expect_no_leak
[ ! -d "$HOMEDIR/ravi-standalone-proof/runs/.lock" ] || fail "lock left behind"
[ "$(stat -c %a "$(round)" 2>/dev/null || stat -f %Lp "$(round)")" = 700 ] || fail "round directory is not 0700"

new_case "a commit that changes the executor"
run run --console "sha:$EXEC_CHANGE" --ravi release:3.261229.1
expect_field '"executor_changed" in d["not_covered"]' True

new_case "PR head moves during the round"
printf '%s\n' "$DEV" >"$FAKE/pr_head_end"; ok_run --pr filipexyz/ravi#7
expect_rc 1; expect_field 'd["status"]' stale_head; expect_called "terraform destroy"

new_case "machine installed another commit"
printf 'RESULT install.exit pass zero\nRESULT console.revision pass %s\nRESULT daemon.status pass ready\n' "$DEV" >"$FAKE/vm_install"
ok_run; expect_rc 1; expect_field 'd["status"]' artifact_mismatch; expect_called "terraform destroy"

new_case "machine installed another Ravi"
echo 3.261229.2 >"$FAKE/vm_version"; ok_run; expect_rc 1; expect_field 'd["status"]' artifact_mismatch

new_case "anchor differs from main"; touch "$FAKE/anchor_bad"; ok_run; expect_rc 2; expect_not_called "terraform plan"
new_case "attestation fails"; touch "$FAKE/attest_fail"; ok_run; expect_rc 2; expect_not_called "terraform plan"
new_case "two release runs"; echo '[{"databaseId":42,"attempt":1,"conclusion":"success"},{"databaseId":43,"attempt":1,"conclusion":"success"}]' >"$FAKE/runs"
ok_run; expect_rc 2; expect_not_called "terraform plan"

new_case "plan replaces something"; echo delete >"$FAKE/plan_action"; ok_run
expect_rc 2; expect_not_called "terraform apply"; expect_not_called "terraform destroy"
[ ! -f "$(round)/private/APPLY_STARTED" ] || fail "apply marked as started"

new_case "apply fails halfway"; touch "$FAKE/apply_fail"; ok_run; expect_rc 1; expect_called "terraform destroy"
new_case "drift after apply"; echo 2 >"$FAKE/replan_exit"; ok_run; expect_rc 1; expect_called "terraform destroy"

new_case "a step on the machine fails"
printf 'RESULT console.login fail code_200\n' >"$FAKE/vm_curls"; echo 1 >"$FAKE/vm_curls.rc"
ok_run; expect_rc 1; expect_field 'd["status"]' fail; expect_not_called "vm-steps.sh browser"; expect_called "terraform destroy"

new_case "a result line of the wrong shape"
printf 'RESULT owner.onboarding pass ../../x\n' >"$FAKE/vm_onboarding"
ok_run; expect_rc 1; expect_field '"owner.onboarding" in d["missing"]' True; expect_called "terraform destroy"

for private in "$ACCOUNT_ID" "$HOST_IP" sk-ant-oat01-abc 10.0.0.9; do
  new_case "a private value in a result code ($private)"
  printf 'RESULT ravi.login pass approved\nRESULT ravi.whoami pass %s\nRESULT ravi.project pass created\nRESULT ravi.bases pass exit_zero\n' "$private" >"$FAKE/vm_link"
  ok_run; expect_rc 1; expect_field 'd["status"]' fail; expect_no_leak
  grep -q '"check":"ravi.whoami","result":"inconclusive","code":"redacted"' "$(round)/receipts.jsonl" || fail "code not redacted"
  if grep -q -- "$private" "$(round)/receipts.jsonl"; then fail "private value in the receipts"; fi
done

# The report is the second barrier: given receipts that carry a private value, it writes neither file's content.
report_case() { # name receipt-code -> runs report.py on a hand-made round
  new_case "report refuses ($1)"
  local d="$FAKE/round"; mkdir -p "$d"
  printf '{"schema":1,"requested":{"console":"sha:%s","ravi":"release:3.261229.1"},"tested":{"console":{"sha":"%s","tree":"t"},"ravi":{"kind":"release","version":"3.261229.1","assets":{}}},"executor":{"sha":"%s"},"install_mode":"fresh","not_covered":[]}\n' \
    "$FEATURE" "$FEATURE" "$DEV" >"$d/meta.json"
  printf '{"phase":"proof","check":"ravi.whoami","result":"pass","code":"%s","at":"x"}\n' "$2" >"$d/receipts.jsonl"
  RC=0; python3 -I "$SRC/report.py" "$d" "$HOST_IP" "$ACCOUNT_ID" 0 >/dev/null 2>&1 || RC=$?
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
grep -q '"code":"deadline"' "$(round)/receipts.jsonl" || fail "no deadline receipt"

new_case "destroy fails"; touch "$FAKE/destroy_fail"; ok_run; expect_rc 3; expect_field 'd["status"]' cleanup_unproven
new_case "something is left after destroy"; echo 1 >"$FAKE/leftover"; ok_run; expect_rc 3
new_case "the account cannot be read after destroy"; touch "$FAKE/aws_down"; ok_run; expect_rc 3

# --- one round at a time, and the next one starts by destroying an unfinished one
new_case "another round is running"
mkdir -p "$HOMEDIR/ravi-standalone-proof/runs/.lock"; sleep 120 & holder=$!
echo "$holder" >"$HOMEDIR/ravi-standalone-proof/runs/.lock/pid"; echo rr-other >"$HOMEDIR/ravi-standalone-proof/runs/.lock/run-id"
ok_run; expect_rc 2; expect_not_called terraform
kill "$holder" 2>/dev/null || true

pending_round() { # id owner-of-state
  local d="$HOMEDIR/ravi-standalone-proof/runs/$1"
  mkdir -p "$d/private/tf" "$d/logs"; chmod -R 700 "$HOMEDIR/ravi-standalone-proof"
  echo "$1" >"$d/private/run-id"; : >"$d/private/APPLY_STARTED"; echo '{}' >"$d/private/run.tfvars.json"
  python3 -c 'import json,sys; json.dump({"resources":[{"mode":"managed","type":"aws_instance","instances":[{"attributes":{"tags_all":{"ravi:run":sys.argv[2]}}}]}]},open(sys.argv[1],"w"))' \
    "$d/private/tf/terraform.tfstate" "$2"
}

new_case "an unfinished round is destroyed before the next one plans"
pending_round rr-000000000000-1 rr-000000000000-1
ok_run; expect_rc 0
[ -f "$HOMEDIR/ravi-standalone-proof/runs/rr-000000000000-1/private/CLEAN" ] || fail "earlier round not cleaned"
first_destroy="$(grep -n 'terraform destroy' "$FAKE/calls" | head -n 1 | cut -d: -f1)"
first_plan="$(grep -n 'terraform plan' "$FAKE/calls" | head -n 1 | cut -d: -f1)"
if ! { [ -n "$first_destroy" ] && [ -n "$first_plan" ] && [ "$first_destroy" -lt "$first_plan" ]; }; then fail "destroy did not come before the plan"; fi

new_case "an unfinished round that cannot be destroyed blocks the next one"
pending_round rr-000000000000-1 rr-000000000000-1; touch "$FAKE/destroy_fail"
ok_run; expect_rc 2; expect_not_called "terraform plan"

new_case "a state that is not the round's is never destroyed"
pending_round rr-000000000000-1 rr-someone-else
ok_run; expect_rc 2; expect_not_called "terraform destroy"

new_case "sweep destroys an unfinished round"
pending_round rr-000000000000-1 rr-000000000000-1
run sweep; expect_rc 0; expect_called "terraform destroy"
printf '%s' "$OUT" | grep -q "sweep rr-000000000000-1 destroyed" || fail "sweep did not report the round"

new_case "status"; run status; expect_rc 0; [ "$OUT" = free ] || fail "status: $OUT"

echo "aws-proof: $CASES cases, $FAILURES failed"
[ "$FAILURES" -eq 0 ]
