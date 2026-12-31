# Verified PR publication / CHECKS

- `bun test src/cli/commands/pr-approval.test.ts src/cli/command-access.test.ts`
  exercises `pr.publish` through the real gateway dispatcher with a signed
  external authority requiring approval. HTTP 403 / `PERMISSION_DENIED`,
  and both denial-guidance inputs MUST name the same way out. Persistence and
  emission retain their existing sanitization of those inputs.
- `bun test src/pr/service.test.ts src/hooks/gh-watch.test.ts src/channels/slack/thread-lifecycle.test.ts`
  proves the thread owner rule: a publisher that is the child of an open Slack
  thread gets a follow addressed to that child with the thread id in its reply
  source; a thread that closes or is pruned during the upload resolves to the
  durable parent; closing the thread hands only its `gh-follow:*` triggers to the
  parent and refreshes the trigger runner, and any other trigger still blocks the
  close; a closed thread, a missing parent and a missing lifecycle never arm a
  follow on a child.
- `bun test src/cli/commands/pr.test.ts src/pr/context.test.ts src/cli/command-access.test.ts`
  proves both callers. A runtime context with no authenticated session
  (unauthenticated, ambient identity, sessionless) stops with
  `PERMISSION_DENIED` before body/GitHub/health/journal IO, whatever
  `--reply-session` names; expired/revoked contexts fail; a session names only
  itself; authenticated preview/execution succeed with the public context ID
  and no key in the journal. The terminal is admitted at command admission and
  stops before any IO, with or without a stored default credential: with
  `PUBLICATION_SESSION_REQUIRED` (exit 2) when it names no session and with
  `SESSION_NOT_FOUND` when the session it names is not there. It publishes
  into the session it names, recorded as `local-operator` with no context ID.
  A session store the daemon has not prepared is refused for both callers and
  for the follow with `STATE_SCHEMA_NOT_READY` and the command that prepares
  it; it is never reported as a missing session, and refusing does not create
  the store.
- `bun test src/cli/commands/pr.test.ts` covers an expired or revoked session
  context returning `RUNTIME_CONTEXT_INACTIVE` (never `PERMISSION_DENIED`) while
  a missing grant stays `PERMISSION_DENIED`.
- `bun test src/jobs/detach.test.ts src/hooks/jobs-promote.test.ts` covers
  `ravi pr publish` (every shell form agents use) never being wrapped into a
  job, provider background turned off and the tool timeout raised to 600 s,
  while other commands still detach.
- `bun test src/pr/follow-health.test.ts` covers a runner that loads the new
  follow after 5 s (publish waits) and one that never does (retryable failure).
- `bun test src/cli/commands/pr-process.test.ts` runs the real CLI as a
  process and verifies that a terminal refusal is printed once, as the JSON
  envelope on stdout or as text on stderr, with its exit code.
- `bun test src/pr/ src/cli/commands/pr.test.ts` verifies real temporary Git
  databases on both ends, binary/path/mode fidelity, deletions, merges and
  identity offsets; preview, authority, caller cwd, leases and interrupted
  upload/ref/PR/follow recovery. No production repo/ref is mutated by tests.
- `bun test src/pr/service.test.ts` verifies that a follow failure reports its
  phase, cause and the exact rerun command, journals the cause, and reports a
  policy refusal as `PERMISSION_DENIED` that is not retryable.
- `bun test src/pr/service.test.ts` verifies that a push-protection refusal of a
  blob is `GITHUB_SECRET_DETECTED` with the file path and token type, journaled
  `failed`, with no bypass placeholder in the error, the journal or the parsed
  body (also through a stand-in `gh` on PATH); any other refusal carries the
  phase, the object and GitHub's message; a 5xx stays retryable and uncertain.
- `bun test src/pr/concurrency-publish.test.ts` verifies, against real Git
  databases and a GitHub stand-in with latency: an 846-object branch publishes
  with 4 to 8 requests in flight (the policy is 8, fixed in the test) in
  dependency order; a failure at the 300th upload is uncertain, moves no ref,
  and the rerun plans none of the objects GitHub accepted; after the first
  upload failure at most 8 uploads started; a push-protection refusal and a
  502 together (both orders) lead with `GITHUB_SECRET_DETECTED`, make the
  attempt uncertain and journal each object's own outcome; after the first
  failed read no read is sent and no rejection is unhandled; a new submodule is
  refused before its tree's entries are read; a secondary rate limit is waited
  out and the publication completes.
- `bun test src/pr/rate-limit.test.ts src/pr/budget.test.ts` verifies the
  rate-limit headers, the order of waits, the shared pause, the attempt cap,
  the deadline that ends a wait, the preflight's budget, the total budget
  (120 s + 250 KiB = 301 s, saturation at 900 s) and the override.
- `bun test src/pr/service.test.ts` verifies that a tree GitHub creates with
  another SHA is journaled `failed` with both IDs, never `confirmed`.
- `bun test src/hooks/gh-pr-publish.test.ts src/hooks/gh-watch.test.ts`
  verifies PR reuse/ready, conflicts and existing follow reconciliation.
- `bun test src/hooks/gh-pr-publish.test.ts` (block "PR head.sha trailing the
  published ref") verifies, with a simulated GitHub whose PR trails the ref and
  an injected sleep: convergence in the `pr` phase and in the final read with
  exactly the bounded re-reads and delays and no write; exhaustion as a
  retryable `PR_PUBLICATION_INCOMPLETE` in phase `pr` before any follow, and in
  phase `verify` with the follow already reconciled and no second one on rerun;
  a thread closed between two re-reads (`PUBLICATION_SESSION_REQUIRED`, no new
  follow); the `stale` notice in the terminal line and in the agent-turn text; a rerun that creates
  one watch and one trigger and a third that changes nothing; a ref that moves
  before a re-read or after the PR converged (`REMOTE_REF_CHANGED`); a PR that
  changes number or node id; another field differing on first read or on a
  re-read (named, no waiting); a person's edit of the description left alone;
  and `pr.bodyHead` as `current`, `stale` or `unmarked` on a reused PR. The
  same block proves, each failing against the previous implementation: a ready
  PR put back to draft during the wait is not promoted (with and without the head
  trailing) while an initial draft is promoted exactly once; a PR that was ready
  and reads as a draft in the final verification (first read, with or without
  the head trailing, or on a re-read) is refused as not retryable with the next
  step "ask the person", while a draft this publication promoted and the final
  read still shows is the retryable "still draft"; a ref that moves during the last read, is removed,
  has another name or is not a commit is never reported as a lag; the final read
  is anchored to the followed PR (number and node id), with and without lag.
  `bun test src/pr/service.test.ts` proves the journal rows of a `verify`
  exhaustion (follow rows present, failure booked in `verify`) and that a PR the
  publication just created is named in the partial result when its head never
  converges.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/hooks/gh-pr-publish.test.ts src/triggers/triggers.test.ts`
  verifies publication and reconciliation from a channel context carrying
  `instanceId`/`canonicalChatId` against actual trigger persistence. Only the
  existing destination fields are stored. Real destination or repository/PR
  mismatches and missing destinations still fail before the runtime probe.
- `bun test src/triggers/__tests__/runner-delete.test.ts src/watch/local-runner.test.ts`
  verifies actual loaded trigger fingerprints versus unconsumed DB changes,
  stop state and local CI producer behavior.
- `bun test src/cli/remote-gateway.test.ts` preserves safe publication plans and
  partial failure details while excluding secret/unrelated payload fields.
- SDK/OpenAPI generation and drift checks include `pr.publish` and its typed
  output; the command is available to gateway and tool consumers.
- Rendered command help and the runbook describe both callers and state that
  `--reply-session` names a destination and grants no authority.
- A live authorized smoke must verify remote SHA/tree against local Git,
  ready PR, active follow and receipt of CI events in the selected session.
  Build and the complete test suite belong in CI, not the production machine.
- `bun test src/pr/follow-broker.test.ts` starts an isolated in-memory NATS
  broker on an ephemeral loopback port and verifies actual delivery of PR,
  CI and comment subjects. It skips explicitly when `nats-server` is absent;
  topic reconciliation remains covered by the always-on helper tests.
- Run `bun test src/hooks/gh-pr-publish.test.ts` and `bun test src/pr/service.test.ts`
  separately. Prove rejection before and after the diagnosis, after the
  live probe and during final check reads. Assert no completion in the journal
  until retry succeeds with the same watch and trigger. Use temporary SQLite,
  simulated GitHub requests and an injected runtime probe.
- In `src/cli/remote-gateway.test.ts`, verify the pause headline, phase, PR
  number and packaged guide. Reject string flags and private remote text.
- In `src/pr/service.test.ts`, the "commit identity guard" cases prove that a
  bad author or a bad committer e-mail alone is refused with its own role and
  no mutating GitHub call, and that noreply `[bot]` addresses are accepted. Two cases (refused commit at the top, and under a valid top commit) prove the
  text names no git command, is the shared one, fits inside 400 characters, and
  that after the commits are redone the old `--expect-sha` is refused with
  `LOCAL_HEAD_CHANGED` and preparing with the new HEAD is accepted (preparation,
  not the full publication). A case with two bad commits proves the first
  refusal names the top one, the second names the one still bad, and preparing
  after both are redone is accepted. Another case proves the list of three plus
  "and N more" in the local text.
