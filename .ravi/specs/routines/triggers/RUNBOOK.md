---
id: routines/triggers
title: "Trigger Topics And Filters Runbook"
kind: capability
domain: routines
capability: triggers
status: draft
---

# Trigger Topics And Filters Runbook

## Pick A Subject Before Creating A Trigger

1. Look the subject up in the catalog instead of guessing it:

```bash
ravi triggers topics
ravi triggers topics --json
```

2. Prefer a cataloged subject. It comes with a payload schema, common filters, and sometimes a default message template, which lets `triggers add` omit `--message`.
3. A custom subject is allowed, but the CLI warns about it. Confirm that some publisher actually emits it before relying on the trigger.

## Write A Filter

- Values must be quoted strings; event values are coerced to strings before comparison:

```bash
ravi triggers add "PR 42 events" \
  --topic "ravi.watch.github.*" \
  --filter 'data.payload.repository == "owner/repo" && data.payload.number == "42"' \
  --message "PR 42 changed. Review the event."
```

- `triggers add --filter` and `triggers set <id> filter` reject invalid syntax before saving it. The usual cause is an unquoted value (`data.number == 42`, `data.branch == main`).

## Find Triggers That Will Not Fire

1. List triggers and read the `STATE` column. Anything other than `active` is not loaded by the runner:

```bash
ravi triggers list
```

2. For machine-readable output, including the parse error and the warnings with fix commands:

```bash
ravi triggers list --json | jq '{warnings, inactive: [.items[] | select(.runtimeState != "active") | {id, name, executionType, runtimeState, filterError}]}'
```

3. Inspect one trigger. For `invalid_filter`, `show` prints `State reason`, `Filter error`, and the `Fix` command:

```bash
ravi triggers show <id>
```

4. Confirm what the daemon did at boot or on the last refresh:

```bash
ravi daemon logs -t 500 | grep -E "invalid filter|Subscriptions set up"
```

A skipped trigger logs `Skipping trigger with invalid filter (fail-closed); fix or clear the filter to activate it` at ERROR level, and the `Subscriptions set up` line reports `skippedInvalidFilter=<n>`.

## Recover A Trigger With An Invalid Filter

1. Fix the filter (preferred). The CLI validates it before saving and emits `ravi.triggers.refresh`:

```bash
ravi triggers set <id> filter 'data.payload.number == "42"'
```

2. Or clear it. On a `--shell` trigger this makes the command run for every event on the topic, so check that the topic is narrow enough first:

```bash
ravi triggers set <id> filter -
```

3. Or take the trigger out of service:

```bash
ravi triggers disable <id>
ravi triggers rm <id> --execute
```

4. Verify: `ravi triggers show <id>` reports `State: active`, and the next `Subscriptions set up` log line no longer counts it in `skippedInvalidFilter`. No daemon restart is needed.

If the CLI reports `active` but the daemon still skips the trigger, the CLI is probably pointing at a different state directory than the daemon. Re-run with the repo wrapper (`./bin/ravi`) that targets the live runtime.

## `gh-follow` Triggers

- Triggers named `gh-follow:<owner>/<repo>#<number>` are generated. Do not hand-edit their filters.
- The follow maintenance sweep rewrites two kinds of filter on triggers for open PRs to the canonical form, and emits one refresh: a filter that does not compile, and a canonical filter an earlier release generated and this one has superseded (a follow created before the release that changed what a follow listens to). A filter written by hand is left alone. It runs about 5 seconds after the daemon starts, then every `RAVI_GH_FOLLOW_MAINTENANCE_MS` (default 60000, minimum 10000). A repair shows up in the `gh follow maintenance` log line as `triggersRepaired`; after an upgrade that changes the filter, expect one pass with a count equal to the open follows, then zero.
- A follow does not report two things, by design: the `workflow_run.completed` the local poller emits beside the `succeeded`, `failed` or `cancelled` event of the same run, and every run of the `PR Description` workflow (it checks the PR body and is not a merge gate). If an owner needs a PR Description failure, read it with `gh pr checks <number>`. A `completed` with no outcome event (`action_required`, `neutral`, `skipped`, `stale`) is still delivered. A `completed` the Console delivers is always delivered: the Console sends no outcome event, so it is the only CI signal when the local poller produces nothing. With both sources active the owner can hear one run twice, the local outcome and the Console completion.
- If a follow reports no CI result, check in this order: `ravi watch list` shows an active `local` watch on the repo (the sweep does not take over a local watch someone else deactivated; the daemon logs `Local watch for this repo is disabled and belongs to the user; not taking it over`, and `Could not create local CI watch` when creation fails); then the daemon log shows `Local watch published events` for it and no `Local watch poll failed` (an active watch whose poller cannot read the repo, for example after the `gh` login expired, produces nothing). Meanwhile the Console `completed` still reaches the owner.
- The same sweep ensures the repo watch for every repo that still has a follow (`watchesEnsured` in the log line). That is what heals a follow whose local CI/comment watch was deleted or never created: without it, the trigger stays enabled and mute forever.
- Following a PR covers PR lifecycle, CI results (`workflow_run.*`), new PR comments (`pull_request_comment.created`) and merge conflicts (`pull_request.conflict`, `pull_request.conflict_resolved`, derived by the local poller from `mergeable`; no webhook exists for them). A PR in conflict gets no CI, so the follow tells its owner to integrate the base and publish again instead of waiting for a quality gate. Maintenance moves a follow still carrying the previous canonical message to the current one (`supersededGhFollowMessages`); a customised message stays. The Console watch delivers lifecycle and `workflow_run.completed`; the local poller derives the CI outcome events and comments. If a follow reports no CI and no comments, check `ravi watch list` for an active `local` watch on that repo before touching the trigger.
- If maintenance is off (`RAVI_GH_FOLLOW_ENABLED=0`), nothing repairs these triggers. Fix them with `ravi triggers set <id> filter ...`, using the same shape `ghFollowFilter` produces.

## Task Automations

- Task automations share the filter primitive. When an automation filter is invalid, the run is recorded as `skipped` with `Filter is invalid: <error>`, and the daemon logs `Task automation filter is invalid; skipping (fail-closed)`:

```bash
ravi tasks automations show <id>
```

- `tasks automations add --filter` does not validate the expression yet, and there is no `set` command. To fix a filter, delete the automation and add it again with a valid `--filter`, then check the next run in `show`.

## Avoid

- Do not use `ravi triggers test <id> --execute` to check a filter. It fires the trigger directly with synthetic data, bypassing both the filter and the activation state, and a `--shell` trigger really runs its command.
- Do not re-enable an `invalid_filter` trigger and expect it to fire; `enable` warns that it still will not.
- Do not write filters directly into the database; that skips validation.
- Do not clear the filter on a wildcard-topic `--shell` trigger just to make it fire again.

## Publication from a thread

Distinguish the publication paths before checking completion:

- **`ravi pr publish`:** the command already creates/reuses a ready PR and
  reconciles its follow. Use the successful result's `pr.ready` and
  `follow.watchId`, `follow.ciWatchId`, `follow.triggerId` and
  `follow.replySession` as the authority. Verify the returned ready state and
  inspect the returned trigger ID for an active follow and durable reply owner;
  do not create or register another trigger or repeat ready promotion. After a
  partial failure, repeat the command in the same session/worktree with the
  same `--expect-sha` to reconcile the existing PR/follow, as described in
  `cli/pr` and `watch/RUNBOOK.md`.
- **Manual Git Data API publication:** raw API calls alone create no follow.
  Ensure/register the PR's follow with a durable parent reply session, then
  verify ready state and inspect `ravi triggers list --json` for its
  `gh-follow:<repo>#<number>`. `gh pr create`, `gh pr ready` and `gh pr edit`
  express follow intent. A read-only `gh pr view` does not.
- **Creating from the shell.** Run `gh pr create` directly as the last
  command on one line. It may follow `cd`, `git switch`, `git checkout` or
  `git push` joined by `&&`. Leave the returned PR URL visible. The host
  needs the same tool ID in the authorization and successful shell result.
  A push suggestion ending in `/pull/new/<branch>` can precede the single
  numbered PR URL. The sweep verifies that number. A retry with identical
  text needs its own observation and result. Two authorization passes on the
  same execution share one receipt. When diagnosing a missing follow, compare
  the execution item or tool call ID with the stored ID. The approval dialog
  ID identifies a separate message. Pi starts the original command before
  asking for permission. For an app edit, verify the approved command before
  wrapping and the revision recorded at approval. An edit without a matching
  start and live revision leaves the receipt unconfirmed.
  Never fill in a missing ID by hand.
  Wrappers, pipes, redirected or ambiguous output, a missing session key or tool ID
  or lost completion can leave the intent unconfirmed until its 15-minute
  expiry. Older entries without an operation also expire without guessing.
  Only one intent is kept per repo and checkout. Verify the trigger before
  creating another PR there. If missing, use the confirmed repo and number
  to register the follow explicitly.

Before closing, verify `enabled`, `runtimeState` and `replySession` on the
selected trigger and inspect `fireCount`; zero is legitimate before the first
event and is not a reason to create another trigger. Generated follows
reconcile old thread owners and frozen thread sources during reuse and
maintenance.
