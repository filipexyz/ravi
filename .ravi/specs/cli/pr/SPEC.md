---
id: cli/pr
title: "Verified PR publication"
kind: capability
domain: cli
capabilities:
  - pr
tags:
  - cli
  - github
  - watch
  - write-brake
applies_to:
  - src/cli/commands/pr.ts
  - src/pr
  - src/hooks/gh-pr-publish.ts
  - src/cli/remote-gateway.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Verified PR publication

`ravi pr publish` pushes the current committed branch with one ordinary `git push`
(the repository's pre-push hook runs, nothing is forced), creates or reuses its
ready PR, and reconciles CI follow. It MUST NOT upload objects one GitHub API
call at a time: until 31/12 it did, and a 785-object branch ran out of the
900-second ceiling after 647 objects (Luís: "o pr publish deveria só empacotar
o git push"). Push, verification,
PR reconciliation and follow are internal helpers, not separate public commands.
After successful `ravi pr publish --execute`, agents MUST verify the returned
ready PR and active CI follow. They MUST NOT repeat PR creation or follow
registration as separate post-publication steps. A partial result follows the
recovery procedure below; verification must not turn partial publication into
a success claim.

## Contract

- `--repo owner/repo` and `--base branch` are required. New PRs also require
  `--title` and `--body-file`; an existing PR keeps its human title/body.
- GitHub moves the branch ref before the pull request's own `head.sha`
  (22/12, #1503: two publications stopped in phase `pr` on `head.sha` alone and
  the next read was right). When `head.sha` is the ONLY field that differs from
  the verified publication, the PR MUST be re-read a bounded number of times
  (4, after 250/500/1000/2000 ms), in the `pr` phase and again in the final
  verification. The waits add at most 7.5 s of sleeping in total (3.75 s per phase),
  not counting the I/O, and inside the publication budget: the budget is a wall-clock deadline that the sleeping consumes. Before each re-read the branch ref MUST still be exactly the
  published SHA, the PR MUST still be the same pull request (number and node
  id), and any other difference MUST fail at once naming it. Before concluding,
  the ref MUST be read again, and the publishing context is revalidated before
  every re-read. The ref is read with the validated reader (a removed branch,
  another ref name or a non-commit object is not the published ref): a ref that
  moved or was removed is `REMOTE_REF_CHANGED` on any re-read AND once more after
  the last re-read, so a branch that changed during the last read is never
  reported as a lag. Every read of the PR, in both phases, MUST be the pull
  request the follow was registered for (number and node id). A PR that this
  publication saw ready at any read (the plan, the first read, a re-read, in
  either phase) and that reads as a draft later was put back by a person: it is refused with
  `PR_PUBLICATION_INCOMPLETE` (not retryable, and its next step is to ask
  that person, since a rerun finds a draft and promotes it) and never promoted
  again, in the `pr` phase and in the final verification alike, including a
  draft on the first final read, which is refused without waiting. A draft that
  was already a draft in the `pr` phase is still promoted exactly once; if the
  final verification still reads it as a draft, that is a retryable
  `PR_PUBLICATION_INCOMPLETE` ("still draft"), because the promotion was this
  publication's own.
  Once the PR is known to be this publication's, its number is recorded in the
  partial result even if its head never converges. Exhaustion is a
  retryable `PR_PUBLICATION_INCOMPLETE` whose phase says where the wait ran:
  - phase `pr`: the PR was found or created and the follow has NOT been touched;
    nothing was registered, and a rerun creates the watch and trigger once.
  - phase `verify`: the follow is already reconciled and the PR was marked ready
    if it was a draft; a rerun finds both done and changes nothing again.
  The wait uploads nothing and writes nothing to the PR, so a person's
  concurrent edit of its title or description is never overwritten.
- An existing PR keeps its description, and `pr publish` writes its head SHA
  only into a PR it creates. `pr.bodyHead` reports whether the final PR
  description names the published head: `current`; `stale` (a reused PR still
  names an earlier head, which is a divergence to correct by hand, never
  rewritten here); or `unmarked` (no publication line, no claim). Both
  human-facing renderings of a result (the terminal line and the agent-turn
  text) MUST say so when it is `stale`, since only the JSON carries the field.
- `--expect-sha` optionally pins full HEAD. Default is capture HEAD during
  preflight and verify it again before moving the ref and before success.
- Without `--execute`, including explicit `--dry-run`, return exit 3 and a
  typed plan with no GitHub writes, journal, watch or trigger mutations.
  Combining the flags is usage error, exit 2. Failure/partial is exit 1;
  complete publication is exit 0. `--json` preserves the native error envelope.
- Publication writes the daemon-prepared journal in runtime state and has two
  callers, told apart by the transport of the running context and never by
  flags, environment or a credential file:
  - **A Ravi session**, through the gateway/agent (transport `gateway` or
    `tool`). It MUST carry a resolved authenticated runtime context bound to an
    agent and a session. Session/source identity MUST come from that record,
    not ambient aliases. CI follows the publishing session (a Slack thread child while its thread is open, its durable parent once it closes),
    and `--reply-session`, when given, MUST be that session. A runtime context
    that belongs to no session MUST fail before body/worktree, GitHub, health
    or journal IO with `PERMISSION_DENIED` (exit 1) and `pr publish requires an
    authenticated session context; run through the gateway/agent.`, whatever
    `--reply-session` names: it never becomes a terminal and never publishes
    into another session.
  - **The operator's terminal**, with the installed CLI and no runtime context
    (`quality/state-boundary`). It acts as the local operator with admin
    access and MUST pass `--reply-session <session>`: the session whose chat
    receives the CI follow. That names a destination and grants no authority.
    A missing flag MUST fail with `PUBLICATION_SESSION_REQUIRED` (exit 2); the
    session MUST exist, be accessible and have a chat destination; all of it
    is checked before body/worktree, GitHub, health or journal IO.
  A CLI run from a source checkout or a worktree cannot open runtime state,
  including the read of the reply session, so it cannot publish or preview.
- Read the caller worktree and body file, never silently the gateway cwd.
- A refusal MUST be shown to whoever ran the command. A gateway client and a
  tool caller render the returned failure; in a terminal the command renders
  it itself, once, as the JSON envelope or as text.
- Declare `@CommandAccess(kind:mutate, resource:pr, action:publish, risk:high,
  requiresConfirmation:true, localOperator:true)` and concrete `@Returns`;
  no `@CliOnly`. Authorization runs before filesystem/network reads and
  before effects. `--execute` grants neither capability nor review approval.
  No auto-grants.
- When authorization requires approval, response and permission-audit recovery
  guidance MUST name the same way out: request approval/reissuance from the
  authority, or have the operator run the command.

## Integrity and supported scope

- Require a clean named SHA-1 work branch, github.com origin matching repo,
  existing base, and head distinct from base/default. No implicit fetch,
  checkout, commit, merge, force update, fork destination or hook changes.
- Push the exact local commit SHA to `refs/heads/<head>` with one `git push`
  to `https://github.com/<repo>.git` (`<sha>^{commit}:refs/heads/<head>`, so a
  local branch or tag named like the SHA cannot stand in for it; never
  `--force`, never `--no-verify`, no hook or `core.hooksPath` change,
  `--no-follow-tags` so only the branch moves, `--recurse-submodules=no` so no
  submodule is pushed). The branch name comes from the
  full `HEAD` ref (`refs/heads/<head>`), never its `--short` abbreviation. Git
  sends every missing object in one pack, byte for byte: binary content, modes,
  symlinks, parent order, signatures, messages and timestamps are the local
  objects. The credential is `gh`'s own login (`credential.helper=!gh auth
  git-credential`, set on the command only); the REST calls and the push run
  with the same filtered environment, so they use one credential source (a
  `GH_TOKEN` in the daemon environment reaches neither). Nothing is written to
  Git config.
- The repository's own Git config (local or worktree scope) that rewrites or
  reroutes the push (`url.*`, `http.*`, `include*`, `credential.*`,
  `protocol.*`, `core.askPass`, `core.sshCommand`, a `remote.<name>` whose name
  looks like a URL or a path) is refused with `LOCAL_GIT_CONFIG_REFUSED` at the
  start of the preflight, before any command that reads history, and again
  before the push. Every git call of a publication runs with the filtered
  environment (no `RAVI_*`, no `GIT_*` override, no daemon secret), and the
  plan's `git log` runs with `--no-show-signature`. The
  user's global config is the operator's own and stays.
- After the push, whatever git's exit code, read the remote branch: the push is
  confirmed only when GitHub's branch is at the local SHA. After git exited 0,
  a read that fails (403, network) or shows another commit or no branch leaves
  the push uncertain, never failed: `PR_PUBLICATION_INCOMPLETE` with
  `uncertain: true` and `refPublished: true`, journaled `uncertain`, stopped
  before the PR; the same command with the same arguments and `--expect-sha`
  reconciles it, never forcing the branch (a branch another writer advanced is
  then `NON_FAST_FORWARD`). A publication deadline during that read keeps
  `PUBLICATION_TIMEOUT`, with the push still uncertain. Then read the remote
  commit and require its SHA AND tree to equal the local ones before any PR
  write. An equivalent tree with a different commit SHA is failure, never a
  substitute. A write already confirmed is never reported as not having
  happened: messages and headlines follow `partial.refPublished` and
  `partial.prNumber` (a PR already published is named, never denied).
- The push and the repository's pre-push hook run in their own process group;
  a deadline stops the whole group. A descendant that left the group can keep
  the output pipes open; the publication waits at most 5 seconds for them after
  git exited. Only the last MiB of output is kept, so a long hook log never
  fails the push. The hook is worktree code: the push gets the environment an
  agent shell gets (`filterAgentRuntimeBaseEnv`), never the daemon's secrets,
  plus the automation marker `RAVI_AUTOMATION_PRINCIPAL=automation:job:pr-publish`,
  so a `ravi` the hook calls is never taken for the operator's terminal (the
  hook's own `sdk:check` and typecheck run without it).
- SHA-256 repositories are refused.
- A missing commit whose author or committer e-mail has no dotted domain (for
  example `r@x`) is refused with `COMMIT_IDENTITY_INVALID` before any write; the
  details carry the SHA of the first refused commit and, only when every refused
  commit has the same single bad role, that role; with both roles in one commit
  or different roles across commits the role is omitted (the "two bad commits"
  case covers the mixed one). Remote ancestry is not checked.
  The scope is the placeholder identity, not equality with the operator's
  e-mail. The walk collects every refused commit before any write. The local
  text lists up to three of them by short SHA, counts the rest, names the role
  (author, committer or both) and says the verified operator's identity is
  expected. Through the gateway the refusal names at least the first refused
  commit, and the role when it is a single one; when roles differ it says
  author and/or committer. The received e-mail is never echoed and no git
  command is prescribed (where the commit sits in the branch decides how to redo
  it). The next step is one text shared by the terminal and the gateway: redo
  the refused commits with your own identity and publish the new HEAD with
  `--expect-sha <new HEAD>`; repeat until it is accepted. The old SHA no longer
  matches.
- Bound: 100 missing commits (the commits reachable from HEAD that neither the
  remote branch, the base nor the local tracking ref of the base reaches; that
  tracking ref counts only when GitHub answers that the repository holds it).
  Exceeding it fails. The plan counts the objects and bytes of that range
  locally (`git rev-list --objects`, `--disk-usage`); it makes no GitHub call
  per object.
- The time budget is never unbounded. It is 480 seconds, which covers the
  pre-push hook (SDK drift and typecheck) and stays under the 600 seconds
  an agent's Bash call can wait, plus 1 second per 250 KiB to push, at most 900
  seconds. `RAVI_PR_PUBLISH_TIMEOUT_MS` in the publishing
  process replaces the computed value and obeys the same ceiling; an invalid
  value is a usage error. The push is bounded only by that budget; each GitHub
  API subprocess gets 20 seconds plus 1 second per 250 KiB it carries. The
  journal lease and the gateway client outlive the budget they wait for.
- `PUBLICATION_TIMEOUT` MUST carry `timeout`: phase and budget. A timeout while
  the push ran is phase `ref` with null totals and says the branch may already
  be on GitHub; a rerun for the same SHA reads the remote branch and reuses a
  push that already moved it.
- A push that does not move the branch is `GIT_PUSH_FAILED` (not retryable,
  journaled `failed`) with the end of what git printed (the last 1,500
  characters, terminal control sequences and any push-protection unblock link
  removed) in `details.cause` and its
  last lines in the message, so a failing pre-push hook or a GitHub rule (push
  protection, `GH013`) is readable without rerunning. The decision comes from
  the remote ref, not from the text: a branch that moved to another commit is
  `REMOTE_REF_CHANGED`.
- `PUBLICATION_TIMEOUT` MUST mean the publication deadline ended, including
  between the preflight and the first write. A subprocess stopped by its own
  limit MUST fail with `PUBLICATION_REQUEST_TIMEOUT`, and one stopped by the
  output cap with `PUBLICATION_RESPONSE_TOO_LARGE`; neither may report the
  budget as expired nor recommend raising `RAVI_PR_PUBLISH_TIMEOUT_MS`.
- Read the remote branch before the push; if it moved since the plan, stop
  without pushing. A plain push is refused by Git when the branch moved in
  between (not a fast-forward); nothing is forced. A same-SHA ref still requires
  PR/follow reconciliation and final verification.

## Failure and recovery

- Publication re-authorizes before every write, so a runtime context revoked or
  expired mid-publication (the turn that launched a detached `--execute` ended)
  MUST fail as `RUNTIME_CONTEXT_INACTIVE` (message covering revoked and expired) with a `suggestedAction` to rerun the
  same command with the same `--expect-sha` from a live turn and keep it open
  until it exits. It MUST NOT surface as `PERMISSION_DENIED`: a missing grant is
  fixed by the operator, an ended context is not, and mistaking one for the
  other sends the operator after a grant that is already there. The refusal
  MUST be audited (`cli_command_access_context_inactive`). This holds for `pr
  publish` only: the gateway preflight (`src/sdk/gateway/dispatcher.ts`) still
  answers an inactive context with `PERMISSION_DENIED` 403 carrying the tag in
  `details`, next to the existing `runtime_context_not_live` and `CONTEXT_EXPIRED`
  401 names. Unifying those names is a follow-up, not part of this contract.
  Through the remote gateway the CLI replaces the server's `suggestedAction`
  with `publicationRecoveryAction(code)`, so that catalog MUST carry the
  live-turn rerun instruction for `RUNTIME_CONTEXT_INACTIVE`; otherwise the
  instruction this code exists to deliver is lost on the real path.
  The ref write MUST rethrow `RUNTIME_CONTEXT_INACTIVE` like `PERMISSION_DENIED`,
  without reading the ref back or journaling "ref confirmed".
- `pr publish --execute` MUST stay in the turn that launched it. The Bash
  detach (`src/jobs/detach.ts`, `TURN_BOUND_COMMAND_PATTERNS`) MUST NOT wrap it
  into a job, and the job hook MUST turn provider `run_in_background` off and
  raise the tool `timeout` to at least 600 s. A detached publish lets the tool
  return while it still runs on the turn's context; the runtime then releases
  the queued message (`after_tool`) and interrupts the turn, or the turn ends,
  and the next write fails with `RUNTIME_CONTEXT_INACTIVE` where no one reads it
  (#1124, 30/11: two publishes died in the `follow` phase in the same second as
  `tool_barrier_released`). In the foreground the tool stays running until
  publish exits, so the queue waits and the result returns as tool output.
- The follow check waits up to `FOLLOW_LOAD_WAIT_MS` (20 s) for the runner to
  load the follow it just wrote. Five seconds was not enough under load (#1122:
  `FOLLOW_RUNTIME_UNAVAILABLE`, passed on rerun). A runtime that never loads it
  still fails, retryable.
- Do not roll back someone else's ref. Rerun the same command, preferably with
  `--expect-sha`, observing actual remote state.
- Tree/SHA divergence stops before any PR write. Local head changes, remote
  branch movement and non-fast-forward updates fail explicitly.
- Reuse the unique open PR for this repo/head/base. Another base, multiple open
  matches or only closed/merged PRs is conflict. Never retarget or reopen.
- A lost ref/PR creation response is reconciled by reading the exact remote
  resource. A 422 alone is not success. Ref success followed by PR/follow
  failure returns partial phase, SHA, PR number when known and uncertainty.
- A failure that is not a contract error or a GitHub refusal MUST say which
  phase stopped and why (`details.cause`, the message, the journal row) and the
  exact command that completes it (`details.suggestedAction`:
  `ravi pr publish --repo <repo> --base <base> --expect-sha <sha> --json --execute`).
  A policy refusal (`PERMISSION_DENIED`) is reported as such and not
  retryable: repeating the same publication gives the same refusal. A reason
  hidden behind "rerun the same publication" is what hid, on 24/11, a
  deterministic refusal of the follow in every thread turn.
- A GitHub API refusal MUST carry the phase and GitHub's own message, in the
  message, `details.cause` and the journal row. A definitive 4xx refusal (not 408/429) is not retryable and is
  journaled `failed`, not `uncertain`: GitHub answered and nothing was written.
  A secret-scanning refusal of an API request is `GITHUB_SECRET_DETECTED`; the
  bypass placeholders GitHub returns MUST NOT leave the GitHub client. A push
  that push protection refuses is `GIT_PUSH_FAILED` with GitHub's lines. On
  01/12 a test fixture shaped like a Slack token was retried four times. Test
  fixtures build token-shaped strings at runtime.
- Reconcile through `ensureGhWatchFollow`, with a local active CI producer,
  using its local-only path without requiring or creating a Console watch,
  enabled correctly routed trigger and live runner confirmation of the loaded
  subscription fingerprint. Missing or old runtime fails preflight; a lost
  runner after mutation returns partial failure. `fireCount=0` is legitimate
  before the first event. Never start another runner to make a probe pass.
- A local producer with unreadable generation history or a persisted
  WATCH_STATE_* pause MUST yield PR_PUBLICATION_INCOMPLETE, even before
  a diagnostic tick. Check the cursor read-only during reconciliation, after
  the live runner probe and before success. Never record completion or return
  verifiedAt on failure. Preserve the existing PR, trigger and generation.
  Only a successful advance clears a persisted pause. The remote CLI MUST
  render the guide and retry order from the typed partial.localPollingPaused
  flag (literal true), without forwarding remote diagnostic text.
- Preflight MUST validate durable publisher ownership before any GitHub call,
  using read-only lifecycle/session access so preview cannot bootstrap state.
  Execute MUST revalidate the original publisher before the push and PR writes,
  before follow registration and before success. A thread closing or being
  pruned is safe while its saved lifecycle and durable parent remain; missing
  or ambiguous lineage MUST fail closed. When the publisher is the child of an
  open Slack thread the follow addresses that child and its thread (reply
  session = the child, reply source with the thread id), because the thread that
  published is the one that must react to the CI result. The follow is resolved
  again before it is registered: a thread that closed or was pruned during the
  upload resolves to its durable parent, never to a frozen child destination.
  Closing the thread hands the follow to the parent (see
  `channels/slack/threads`). Verification and reported replySession MUST refer
  to the owner resolved at registration.
- Follow verification MUST compare expected and persisted `replySource` through
  the same `serializeReplySource` projection used by trigger persistence:
  `channel`, `accountId`, `chatId`, and a nonempty optional `threadId`.
  Context-only `instanceId` and `canonicalChatId` MUST NOT be persisted or cause
  a false mismatch. A missing/invalid destination or a real difference in any
  persisted destination field MUST fail verification. Watch, trigger, ownership,
  repository/PR filter and loaded-runner checks MUST remain required.
- New PRs are ready; legacy drafts become ready after follow verification.
  Final result includes repo/head/base, local and remote SHA/tree, PR URL,
  watch/CI-watch/trigger IDs, publishing session, verification time and current
  CI snapshot. Publication success does not assert that CI has passed.

## Audit and Review Gate

Persist an intent before each remote mutation and follow reconciliation, then
confirmation or uncertain failure, in `pr_publication_events` in the runtime
SQLite database. Use a dedicated synchronous FULL connection and a bounded
local repo/head lease. Audit failure prevents further effects. The logical
publication ID is repo/head/base/SHA; attempts have distinct IDs. Record actor,
executor, public context ID, session, phase, object IDs and final PR/follow IDs;
exclude credentials, context keys, file contents, PR body and raw subprocess
output. The journal is evidence, never the authority for remote state.

Ready only makes a PR eligible for review. Record independent review against
the current SHA in the PR and respect the repository's actual required checks.
Review Gate is retired; publication MUST NOT introduce a review check/ruleset.
This command cannot approve, resolve discussions, merge or alter rulesets.
New PR descriptions carry `Publication: ravi pr publish; head <sha>.` and make
no claim about the pre-push hook: what the hook printed is part of git's
output. The author supplies honest local/CI validation.
