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
- `bun test src/hooks/gh-pr-publish.test.ts src/hooks/gh-watch.test.ts`
  verifies PR reuse/ready, conflicts and existing follow reconciliation.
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
- `bun test src/pr/service.test.ts`: "publishes only commits authored and
  committed as the publishing GitHub account"; "accepts the account's noreply
  address and suggests it when the profile email is hidden"; "never checks
  commits GitHub already holds, only the ones it uploads"; "uploads nothing
  when the publishing account cannot be read"; "authors every published commit
  as the configured identity, with the operator allowed only as committer";
  "requires the configured identity's noreply address, from its GitHub user
  id, for a bot and for a user account" (profile email and legacy noreply
  refused, Bot/User type checked); "reconciles a branch with nothing new to
  upload without reading any identity or requiring the trailer"; "names only a
  command-scoped identity, so following it never touches a sibling worktree or
  the shared config"; "requires the Ravi co-author trailer on every uploaded
  commit, in both identity modes, unless the owner turns it off" (exact
  default trailer, fork override, malformed override refused, trailer in the
  body or with another display name refused); "recognizes Ravi's trailer only
  in the final trailer block, with the exact name, next to the model's"; "ends
  an attributed PR body with the footer once as its last line, and adds
  nothing of Ravi's when off"; "ends a new PR body with the Ravi footer once,
  unless the owner turns attribution off"; and "projects only a well-formed
  authorCheck and names commit, field and account in Portuguese" (what crosses
  the gateway and the next step).
- `bun test src/cli/commands/settings.test.ts` "lets only the installation
  owner set or delete the commit identity of pr publish, and only to a GitHub
  login" (also `pr.publish.attribution`, only on/off).
