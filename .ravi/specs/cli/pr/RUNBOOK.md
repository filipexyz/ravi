# Verified PR publication / RUNBOOK

From the clean, committed worktree in a publishing Ravi session, through its
gateway/agent:

```bash
ravi pr publish --repo owner/repo --base dev --title "Fix publication" --body-file /tmp/pr.md --dry-run --json
ravi pr publish --repo owner/repo --base dev --title "Fix publication" --body-file /tmp/pr.md --expect-sha <full-local-sha> --execute --json
```

From the operator's own terminal, with the installed CLI, name the session
whose chat receives the CI follow:

```bash
ravi pr publish --repo owner/repo --base dev --title "Fix publication" --body-file /tmp/pr.md --reply-session <session> --dry-run --json
ravi pr publish --repo owner/repo --base dev --title "Fix publication" --body-file /tmp/pr.md --reply-session <session> --expect-sha <full-local-sha> --execute --json
```

Preview exits 3. The publishing or named session must have a chat destination;
thread publications hand CI to their durable parent.

- `PERMISSION_DENIED` with `pr publish requires an authenticated session
  context; run through the gateway/agent.`: a runtime context that belongs to
  no session ran the command. It cannot name another session; run it in a
  session, or from the operator's terminal.
- If `PR_PUBLICATION_INCOMPLETE` reports paused polling in follow or final
  verification, check CI directly. Use the installed package's
  `dist/bundle/watch-local-state.md` for individual history checks. Keep the
  watch and trigger. A diagnosed pause requires a successful poll before
  retrying with the same expected SHA.
- `PR_PUBLICATION_INCOMPLETE` naming `head.sha`, in phase `pr` or `verify`: the
  branch reached GitHub but the pull request's own head still trailed it after
  the bounded re-reads. The wait itself uploaded nothing and edited nothing
  on the PR. In `pr` the follow was not touched yet; in `verify` the follow is
  already reconciled and a draft this publication found was already promoted,
  so those effects exist even though the publication is incomplete. Either way, rerun the same command with the
  same `--expect-sha`. If it keeps trailing, read the
  PR on GitHub (`gh api repos/<r>/pulls/<n> --jq .head.sha`) before anything else.
- `PR_PUBLICATION_INCOMPLETE` saying the PR "was put back to draft while
  publishing" (phase `pr` or `verify`, never retryable): a person returned a
  ready PR to draft while the publication ran. It was not promoted again; ask
  them before running the same command, which would promote the draft it now
  finds. "PR is still draft" (retryable) is different: the PR was a draft when
  found and this publication promoted it, but the final read does not show it
  yet; rerun the same command.
- `REMOTE_REF_CHANGED` after a wait for `head.sha`: the branch moved or was
  removed while the PR head trailed. Read the remote branch before anything else;
  this is not a lag and a rerun does not fix it.
- `pr.bodyHead: "stale"` in the result: the PR was reused and its description
  still names an earlier head. The publication is complete and the description
  was left as it was; correct it by hand when the SHA matters to a reader.
- `PR_PUBLICATION_INCOMPLETE` in the `follow` phase: the PR exists and the ref
  is published. Read `details.cause`: it is the reason, not load. If it is
  retryable, run `details.suggestedAction` (the same publication with the same
  `--expect-sha` repairs the same PR and follow, creating nothing twice). A
  `PERMISSION_DENIED` there is a refusal and repeating it changes nothing: do
  what `suggestedAction` says (the operator sets the follow up).
- `RUNTIME_CONTEXT_INACTIVE`: the context that started publish is no longer
  live (revoked, e.g. its turn ended, or expired), possibly mid-upload. The grant is not the problem; do not ask for
  one. Rerun the same command with the same `--expect-sha` from a live turn and
  keep that turn open until it exits. A push that already moved the branch is reused. Run it in
  the foreground: the runtime does not detach `pr publish` into a job and
  turns provider background off, so do not wait for it with a Monitor or a
  detached job.
- `PUBLICATION_SESSION_REQUIRED` from a terminal: `--reply-session` is missing
  (exit 2), or the session has no chat destination. `--reply-session` names a
  destination and grants no authority.
- `STATE_SCHEMA_NOT_READY` from a terminal: the installed daemon has not
  prepared state for this release. Run `ravi daemon restart -m "prepare state"`
  and rerun.
- A CLI run from a checkout or a worktree cannot open runtime state and cannot
  publish or preview. Do not point it at real state.
- If the refusal says `Approval required`, obtain approval and a reissued scope
  from that authority, or have the operator run the command.

Do not repair a refusal by bypassing the journal or bootstrapping an admin key.
Runtime and client must both contain this feature.
`FOLLOW_RUNTIME_UNAVAILABLE` means update/start the normal Ravi
runtime; never start a second runner or disable this check.

After a partial failure, rerun in the same session/worktree, with the same
`--expect-sha`. Keep title/body when PR creation may not have happened. Existing
PR text is preserved. Ref already uploaded and PR already created are recovery
states, not reasons to skip CI follow. Use `partial.phase`, `refPublished`,
`prNumber`, `uncertain`, `publicationId` and `attemptId` for diagnosis.

`GIT_OBJECT_MISMATCH`: stop and inspect hashes; never accept the remote SHA as
a replacement. `NON_FAST_FORWARD`/`REMOTE_REF_CHANGED`: integrate the remote
work explicitly or choose a new work branch. `PR_CONFLICT`: resolve the
existing PR explicitly. `GIT_PUSH_FAILED`: read the git lines in the result
(a failing pre-push hook or a GitHub rule), fix, commit and rerun with the new
`--expect-sha`. No force, `--no-verify`, auto-rebase or automatic retry loop is
part of publication.

`PUBLICATION_AUDIT_FAILED` from local journal access: the installed daemon
prepares the journal. Run `ravi daemon restart -m "prepare state"`, then rerun
with the same `--expect-sha`.

The result's CI state is a snapshot; the returned trigger follows later events.
Record independent current-head review in the PR; use the live repository's
required checks, not the retired Review Gate. The replaced
`scripts/publish-pr.ts` entrypoint is removed; use this registered command.
