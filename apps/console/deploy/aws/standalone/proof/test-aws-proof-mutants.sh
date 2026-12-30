#!/usr/bin/env bash
# Break one guarantee of aws-proof at a time and check that test-aws-proof.sh fails.
#
#   proof/test-aws-proof-mutants.sh list         # the mutant names
#   proof/test-aws-proof-mutants.sh run <name>   # exit 0 when the suite fails on that mutant (killed)
#   proof/test-aws-proof-mutants.sh all          # every mutant, one after the other
#
# Each mutant edits one line, found by its "# guard:<name>" marker, in a copy of the scripts; the marker has to be on
# exactly one line, so a mutant that no longer applies stops here instead of passing for a killed one.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# name|file|marker|perl substitution on the marked line (single quotes on purpose: perl reads the $)
# shellcheck disable=SC2016
MUTANTS=(
  'console-default|aws-proof|console-required|s/\|\| refuse .*$/|| REQ_CONSOLE="sha:\$(git -C "\$REPO" rev-parse HEAD)"/'
  'ravi-default|aws-proof|ravi-required|s/\|\| refuse .*$/|| REQ_RAVI="release:3.261229.1"/'
  'short-sha|aws-proof|full-sha|s/^.*$/:/'
  'channel-version|aws-proof|exact-version|s/^.*$/:/'
  'no-in-dev|aws-proof|in-dev|s/\|\| refuse .*$/|| true/'
  'pr-head-start|aws-proof|pr-head-start|s/^.*$/:/'
  'executor-anywhere|aws-proof|executor-on-dev|s/^.*$/:/'
  'sweep-anywhere|aws-proof|sweep-tree|s/^.*$/:/'
  'no-lock|aws-proof|lock|s/^.*$/:/'
  'no-resume|aws-proof|resume|s/! reconcile/false/'
  'no-account-check|aws-proof|account|s/^.*$/:/'
  'no-state-owner|aws-proof|state-owner|s/if .*; then/if false; then/'
  'no-plan-check|aws-proof|plan-check|s/^.*$/:/'
  'no-replan|aws-proof|replan|s/"\$drc" -eq 0/0 -eq 0/'
  'no-destroy|aws-proof|destroy|s/ destroy -auto-approve/ version/'
  'retry-any-failure|aws-proof|retry-only-disassociate|s/ && only_disassociate_refused "\$attempt"//'
  'no-retry|aws-proof|retry-only-disassociate|s/if .*; then/if false; then/'
  'no-state-empty|aws-proof|state-empty|s/^.*$/:/'
  'no-balance|aws-proof|balance|s/^.*$/:/'
  'one-read-only|aws-proof|balance-again|s/^.*$/:/'
  'no-time-limit|aws-proof|time-limit|s/^.*$/:/'
  'no-transport-check|aws-proof|transport|s/"\$rc" -ne 0/0 -ne 0/'
  'any-check-name|aws-proof|check-list|s/if .*; then/if true; then/'
  'no-output-limit|aws-proof|vm-output-limit|s/ulimit -f "\$VM_OUTPUT_KIB" && //'
  'ssh-user-config|aws-proof|ssh-config|s/^.*$/:/'
  'ssh-forwarding|aws-proof|ssh-forward|s/^.*$/:/'
  'cleanup-not-first|aws-proof|cleanup-first|s/^.*$/:/'
  'report-ignored|aws-proof|report|s/FAILED=1;/:;/'
  'anchor-ignored|aws-proof|anchor|s/; return 1//'
  'attestation-ignored|aws-proof|attestation|s/; return 1//'
  'run-title-prefix|aws-proof|run-title|s/x.get\("displayTitle"\)==sys.argv\[2\]/x.get("displayTitle","").startswith(sys.argv[2])/'
  'approval-any-state|aws-proof|approval-state|s/^ok = .*$/pass/'
  'approval-any-environment|aws-proof|approval-env|s/^ok = .*$/pass/'
  'toolhash-whole-log|aws-proof|toolhash|s/prepare\.log/run.log/'
  'no-received-check|aws-proof|received|s/if .*; then/if true; then/'
  'filters-run|aws-proof|filters|s/^.*$/:/'
  'links-allowed|aws-proof|no-links|s/^.*$/:/'
  'bundle-from-dev|aws-proof|bundle-source|s/"\$CONSOLE_SHA:/"\$TRUSTED_SHA:/'
  'console-source-from-dev|aws-proof|console-source|s/"\$CONSOLE_SHA:/"\$TRUSTED_SHA:/'
  'bundle-revision-from-dev|aws-proof|bundle-revision|s/"\$CONSOLE_SHA"/"\$TRUSTED_SHA"/'
  'no-redaction|aws-proof|redact|s/^.*$/:/'
  'reader-without-root|vm-steps.sh|root-reader|s/sudo -n python3/python3/'
  'any-resource-type|state-owner.py|known-types|s/if kind not in [^:]*:/if False:/'
  'rule-any-group|state-owner.py|rule-link|s/if kind in RULES and/if False and/'
  'association-anywhere|state-owner.py|association-link|s/if kind == ASSOCIATION and/if False and/'
  'no-console-match|report.py|artifact-console|s/ == revision//'
  'no-ravi-match|report.py|artifact-ravi|s/ == version//'
  'no-image-match|report.py|artifact-image|s/and tested.*$/and True/'
  'executor-exit-ignored|report.py|executor-exit|s/executor_exit != "0"/False/'
  'no-stale-head|report.py|stale-head|s/stale = not \(/stale = False and (/'
  'no-leak-values|report.py|leak-values|s/leaks = \[value/leaks = [] and [value/'
  'no-leak-patterns|report.py|leak-patterns|s/leaks \+= \[p.pattern/leaks += [] and [p.pattern/'
)

names() { local m; for m in "${MUTANTS[@]}"; do printf '%s\n' "${m%%|*}"; done; }

run_one() {
  local name="$1" entry="" m file marker subst dir count
  for m in "${MUTANTS[@]}"; do [ "${m%%|*}" = "$name" ] && entry="$m"; done
  [ -n "$entry" ] || { echo "unknown mutant $name" >&2; return 2; }
  IFS='|' read -r _ file marker subst <<<"$entry"
  dir="$(mktemp -d)"
  cp "$HERE"/aws-proof "$HERE"/report.py "$HERE"/plan-check.py "$HERE"/state-owner.py "$HERE"/vm-steps.sh "$dir/"
  count="$(grep -c "# guard:$marker\$" "$dir/$file" || true)"
  [ "$count" = 1 ] || { echo "mutant $name: marker guard:$marker found $count times in $file" >&2; rm -rf "$dir"; return 2; }
  MARK="# guard:$marker" SUBST="$subst" perl -pi -e 'if (index($_, $ENV{MARK}) >= 0) { chomp; my $l = $_; eval "\$l =~ $ENV{SUBST}"; die $@ if $@; die "no change\n" if $l eq $_; $_ = "$l\n" }' "$dir/$file"
  if bash "$HERE/test-aws-proof.sh" "$dir" >"$dir/out.log" 2>&1; then
    echo "SURVIVED $name"; tail -n 3 "$dir/out.log"; rm -rf "$dir"; return 1
  fi
  # Killed means a case failed: a suite that stops without a FAIL line is a broken harness, not a killed mutant.
  if ! grep -q '^FAIL' "$dir/out.log"; then echo "BROKEN $name: the suite stopped without a failing case"; tail -n 5 "$dir/out.log"; rm -rf "$dir"; return 1; fi
  echo "killed $name: $(grep -m 1 '^FAIL' "$dir/out.log")"
  rm -rf "$dir"
}

case "${1:-}" in
  list) names ;;
  run) run_one "${2:?mutant name}" ;;
  all)
    rc=0
    while IFS= read -r n; do run_one "$n" || rc=1; done < <(names)
    exit "$rc" ;;
  *) echo "usage: $0 list|run <name>|all" >&2; exit 2 ;;
esac
