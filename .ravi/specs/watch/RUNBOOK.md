# Watch / RUNBOOK

## Publish Or Reconcile A PR

From the publishing Ravi session and clean committed worktree:

```bash
ravi pr publish --repo owner/repo --base dev --title "Fix description" --body-file /tmp/pr-body.md --dry-run --json
ravi pr publish --repo owner/repo --base dev --title "Fix description" --body-file /tmp/pr-body.md --execute --json
```

This command uploads verified Git objects, advances the work branch without
force, creates/reuses a ready PR, and reconciles CI follow through the shared
primitive. Success requires the existing live runner to confirm its local CI
producer and loaded trigger configuration. The JSON result includes both
SHAs, PR URL and watch/trigger IDs. See `cli/pr` for limits and error recovery.

If publication reports paused local polling, the PR can already exist while
CI delivery is unavailable. Check the PR directly until recovery. Follow the
local snapshot upgrade procedure below. A persisted warning remains through
a failed provider call even after the files have been repaired. Wait for a
successful cursor advance before retrying. Do not recreate the producer.

After recovery from a partial failure, repeat with the same `--expect-sha` in the same session.
The PR/follow are reused; do not create another trigger or reinstate Review Gate.
Record independent current-head review in the PR description before merge.

An older selected follow ending in `ravi.watch.github.*` is repaired in place
to `ravi.watch.github.>` during reconciliation. The former cannot receive the
two-token PR/CI event suffixes in NATS. After updating the runtime, republish
each affected PR from its owning session to repair its existing subscription.

## Recover an unavailable pending follow queue

If maintenance reports an unavailable queue, inspect the logged cause and the
installation's `gh-follow/pending.json`. Existing PR subscriptions still receive
repairs. Automatic watch removal is suspended. A new creation may have failed
to queue, so check the affected PRs and their subscriptions directly.

For a storage error restore access first. Before repairing content, stop the
daemon and other queue writers and preserve a byte-for-byte copy. Restore a
verified complete array including the original timestamps, recipients, heads
and revisions. Keep unversioned entries intact. Never clear the queue or
invent missing owner or time data. If provenance is uncertain, preserve the
original and reconcile the affected PRs with their owners.

After writers resume, check the next maintenance cycle for a successful read,
one subscription per resolved PR and healthy producers. Expiry still uses the
original 15-minute window. Verify expired or missed follows separately.

## Review Burst Delivery

Inspect the generated trigger with `ravi triggers show <trigger-id> --json`:
`cooldownMs` and `debounceMs` must both be zero. After deploying the fix, the
normal follow maintenance tick repairs existing generated subscriptions in
place and refreshes the runner, retaining paused state and recipients. Reusing
or republishing the selected PR also reconciles these settings.

Every distinct matching event produces its own prompt. Diagnose retries using
`dedupeKey`, not timestamps: multiple comments can share one second. Repair
prevents future window drops; it does not recover comments already discarded.

## List Connectors

```bash
ravi watch connectors
ravi watch connectors --json
```

Check local and Console placement support before creating a watch.

## Create A Watch

Examples:

```bash
ravi watch create npm @scope/pkg --event package.version_published
ravi watch create github owner/repo --event release.published
```

The command should print:

- watch id;
- connector;
- placement;
- event subjects;
- next trigger command.

## Attach A Trigger

From a group chat, prefer the watch helper when available:

```bash
ravi watch trigger <watch-id> --event release.published --message "Resume a release e diga se precisamos agir." --execute
```

Without `--execute` the command is a dry-run (exit 3) that only prints the
resolved trigger plan; nothing is created.

Equivalent low-level form:

```bash
ravi triggers add "GitHub release" \
  --topic "ravi.watch.github.release.published" \
  --filter "data.watchId == '<watch-id>'" \
  --message "Resume a release e diga se precisamos agir."
```

## Debug Events

Subscribe broadly while debugging:

```text
ravi.watch.>
```

For Console-produced watches, also inspect Console delivery. Current commands
may still be compatibility aliases:

```bash
ravi inbox status
ravi inbox items --limit 25
```

## Disable

```bash
ravi watch disable <watch-id>
ravi triggers disable <trigger-id>
```

Disabling a watch stops event production. Disabling a trigger only stops the
chat reaction; the watch may continue producing events for other consumers.

## Local snapshot upgrade

A merge to dev can publish a new npm `next` after CI. Inventory each installation
before updating. The package contains this guide at
`dist/bundle/watch-local-state.md` and the standalone Bun tool next to it.
Use the candidate package in a staging directory to check the upgrade before
switching releases. No checkout or daemon startup is needed for the tool.

From the current installation, collect watch metadata with
`ravi watch list --status all --fields id,placement,status,createdAt,lastErrorCode --limit 500 --json`.
Follow pagination and keep local rows including disabled watches. Match each
ID individually. Resolve disabled monitors before enabling them. A monitor can
remain configured active while polling is blocked. Look for `polling paused`
in text list/show and `WATCH_STATE_*` in JSON lastErrorCode. A successful
cursor advance clears the warning automatically. Do not toggle or recreate
a monitor to bypass a warning.

Before rollout, take a consistent backup of the watch rows and the entire
`watch-local` tree. Work on a private offline copy with no pollers or other
writers. Keep files with their installation. Never delete or flatten a directory.
Publishing a candidate does not perform this check on any installation.
Resolve each active local watch with legacy files before switching releases.
An installation that updates early will pause those monitors and cannot
confirm their CI follows until recovery.

Verify that the offline copy belongs to the intended installation. A missing
root is rejected. An empty existing directory is valid, so compare the expected
inventory even when the tool reports no files.
Set `ROOT` to the absolute installation state root of that copy and `PKG`
to the extracted package directory containing package.json. The first command lists file metadata only in the two known directories.
It counts unrecognized entries separately. Unmatched IDs, retired generations
and temporary files stay in place. The offline tool never opens SQLite or calls GitHub.

```bash
bun --no-env-file --config=/dev/null "$PKG/dist/bundle/watch-local-state.js" "$ROOT"
bun --no-env-file --config=/dev/null "$PKG/dist/bundle/watch-local-state.js" "$ROOT" "$ID" "$CREATED_MS"
```

For the second command, obtain the exact local watch ID and integer `createdAt`
from the corresponding trusted watch record. The tool relies on this input.
It reads the named candidates for hashes and checks any generation cursor.
Keep output private. For each record use the following rules.

| Status | Action |
| --- | --- |
| empty | First poll records a baseline. |
| bound | Keep the existing cursor. No import needed. |
| unbound | Verify the last successful poll from this lifecycle against backup or audit evidence. Even identical files lack a generation. |
| conflict | Establish which source is the last valid reading of this generation. Never select by date or merge fields. |

If proof is missing, leave the watch paused and investigate. The runner reports
`WATCH_STATE_UNBOUND` for unconfirmed files. For a verified decision only, set
`CHOICE` to `single` or `nested`. Use `fresh` only with evidence that no source
belongs to the current lifecycle. Set both hashes from the inspection, using
a literal dash for each missing file. Keep the recorded decision with its proof.

```bash
bun --no-env-file --config=/dev/null "$PKG/dist/bundle/watch-local-state.js" "$ROOT" "$ID" "$CREATED_MS" --execute "$CHOICE" "$SINGLE_SHA" "$NESTED_SHA"
bun --no-env-file --config=/dev/null "$PKG/dist/bundle/watch-local-state.js" "$ROOT" "$ID" "$CREATED_MS"
```

Expect `bound`. Repeat the same command after interruption. A temporary file
alone has no authority. Installation uses a create-only hard link on the same
filesystem. A different choice, changed source, wrong generation, symlink,
invalid selected JSON or a file over 8 MiB requires investigation. Preserve
all copies and re-inventory instead of forcing a retry. Keep both v1 files
unchanged after binding because the runner verifies their hashes.

Before an authorized cutover, quiesce writers, recheck identities and hashes
against the final backup, and repeat verified decisions on the matching state.
Do not run old and new writers concurrently. A rollback requires the matching
database and file backup with writers stopped. An old runner can replay stale
v1 history against a newer database. Account separately for events already
delivered since the backup. This procedure does not replay events.
