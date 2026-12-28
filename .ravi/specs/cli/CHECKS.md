# Global CLI Contract / CHECKS

- Gateway regression tests preserve throw-site required-flag guidance, fall back from malformed body request IDs to safe headers, classify HTTP 405/413 as usage errors, and suppress repeated diagnostics even with debug logging enabled.

These are acceptance obligations, not a record of green results. The current
pull-request (PR) head is unverified until continuous integration (CI)
completes successfully; an older green run does not satisfy this file. Terms
and transport names follow [`SPEC.md`](./SPEC.md).

## Required checks

- Remote profile-discovery regressions preserve more than one database page of
  choices through a real local error envelope, bound the relay to 512 validated
  identifiers, preserve truncation across multiple relays, and reject malformed
  values and commands outside the two declared inspection operations. Existing
  issue-less validation and complete usage-error redaction assertions stay intact.

- Logger and unchanged `session-goals` tests verify SQLite capacity retries keep
  `sqliteCode`, `sqliteErrno`, `willRetry`, operation and memory instrumentation.
  Logger negatives reject malformed typed metadata, secrets and throwing getters.
  Library conflict tests retain the actionable diff while removing URL query secrets.
- Typed resolution controls preserve version/scopes/retry/import guidance without
  copying row content, arbitrary nested provider properties or malformed values.
  CLI `[options]` remains readable; malformed/opaque payload containers stay redacted.
- The existing `themes publish` validation test stays unchanged and retains
  contrast feedback. More than 32 contrast pairs are truncated; invalid ratios,
  extra properties and credential-bearing pair labels do not bypass projection.
- Runtime intake/trace tests preserve typed lifecycle controls and the event's
  failure cause, with raw provider body, stack and cookie sentinels absent.
- Diagnostic limits include the truncation marker and any path anonymization;
  repeated projections MUST preserve normalized text. Core, relay (explicit
  cause and denial fallback), and SDK regressions exercise the 4096-character
  boundary after credential redaction.
- `bun test src/cli/remote-gateway.test.ts src/cli/redaction.test.ts` covers
  issue-less permission-profile HTTP 400 errors and safe next-action copy,
  preserves field paths, and rejects secret/provider dumps and unsafe names.
- `bun test src/sdk/gateway/dispatcher.test.ts` checks unknown `json` and
  `subjects` fields from gateway dispatch through remote CLI projection; field
  values and unsafe field names MUST remain absent from responses and audits.
- Unknown identifier-shaped keys classified as secret keys (including
  `password-hunter2`) MUST be hidden in flat and nested gateway validation
  issues and remote CLI errors. Ordinary names such as `json`, `subjects`,
  `secretary` and `passwordless` MUST remain visible.

- `bun test src/sdk/gateway/dispatcher.test.ts` verifies that a missing task
  decision table produces HTTP 500 with caller-visible normalized cause and
  bounded diagnostic logging without a stack, and that restoring the schema
  DDL in a fixture recovers show and dry-run dispatch.
- Unexpected-error diagnostics apply the ingress field allowlist and shared
  egress redactor. Sentinel credentials, arbitrary properties, headers,
  cookies, query/body payloads and stacks are absent even in local/debug logs.
- The user-failure constructor rejects missing cause/context, and its type
  contract has no message-only overload. Catch paths preserve the actual
  throwable; expected refusals provide their concrete precondition/origin.
- The AST gate rejects new unannotated bindingless catches/rejection handlers
  and unused bindings at recognized error surfaces. Tests prove that a new
  violation fails, removing it passes, and baseline entries/counts cannot grow
  or be reintroduced after removal. The generated inventory is git-ignored and not tracked.
- The table-driven corpus has 14 rows and nine required sinks: CLI, tool,
  gateway, relay, gateway log, trace event, trace blob, TypeScript SDK and
  mocked Slack `chat.postMessage`. Every row checks all sinks for exact
  expected cause/code and absence of each sentinel. Missing a sink fails the
  harness. The vectors include query key, signed URL, cookie, Authorization,
  a real APIError with body/PII, password tail, escaped-quote password tail,
  DSN, token-bearing path, credential-directory path, arbitrary properties,
  high-entropy base64, Omni media failure and an exact original-cause positive.
- Swift/Dart tests verify diagnostic envelope typing/decoding; the nine-sink
  corpus exercises TypeScript SDK redaction, not native redactor equivalence.

- Every migrated JSON failure has one canonical envelope and the correct
  operation path.
- Exit `0/1/2/3` survives handler, root/domain parser, bootstrap, tool and
  gateway paths; an unknown root command is `USAGE_ERROR`, exit `2`.
- An unknown command exits `2` and never prints help, with or without a help
  flag after it. The spawned CLI (`src/cli/root-version.test.ts`) checks:
  `ravi task` and `ravi task --help` (`unknown command 'task'`, `(Did you mean
  tasks?)`, no root help); `ravi tasks lsit --help` and
  `ravi tasks profiles lsit -h` (`unknown command 'lsit'`, `(Did you mean
  list?)`, no group help); `ravi task --foo -- --help` (`unknown command
  'task'`); `ravi --json task --help` (`USAGE_ERROR`, `unknown option
  '--json'`, as without the help flag). The same file checks that
  `ravi tasks --help`, `ravi tasks list --help`, `ravi crm contact <id> --help`
  and `ravi --help` still print help with exit `0`.
- `argsForUsageContract` (`src/cli/agent-contract.test.ts`) alone covers the
  other shapes: `task -h`, an alias, `help`, a help flag in front of the unknown
  command, `--` in front of the operand, and a node with an argument or an
  option of its own. Run both files with
  `bun test src/cli/root-version.test.ts src/cli/agent-contract.test.ts`.
- Tool and gateway adapters preserve known `ContractError` values; neither
  appends a generic error nor replaces the envelope with a generic HTTP 500
  body. `UNHANDLED_ERROR` and `RETURN_SHAPE_ERROR` may retain HTTP status `500`.
- Audit distinguishes `blocked`, `usage_error`, `denied` and `failed`; policy
  blocks are not recorded as execution failures.
- CLI, tool and gateway authorize the same semantic operation and produce the
  same stable code for the same failure.
- A denied operation produces one `PERMISSION_DENIED` envelope, exit `1` and
  outcome `denied` on every transport. Remote context/transport failures are
  canonical and redact credentials while preserving provider/OS cause.
- Remote dispatch is authorized by the target gateway, accepts only a complete
  coherent contract body for the expected `op`, preserves exit `1/2/3`, and
  fails closed on invalid gateway configuration with exit `2`.
- The Codex `PreToolUse` hook exception preserves caller stdin in gateway
  `payload`, never reads daemon stdin, and returns provider-native deny JSON
  with exit `0` for transport, payload and authorization failures. Synthetic
  subprocess tests cover automatic socket dispatch, the compatibility alias,
  malformed responses, Bash permissions and payload audit redaction.
- Remote detail projection preserves only bounded stable identifiers,
  canonical flag/positional shapes, HTTP `status`, sanitized validation
  `issues`, and explicitly projected typed plan metadata; sentinel free text,
  paths, URLs, tokens and arbitrary nested objects MUST be absent from the
  plan projection. Diagnostic cause/context preserve actionable paths. 400/422 gateway validation failures MUST keep `status`
  and `issues` visible in both CLI text and `--json`. Isolated `media send`
  catalog codes (`MEDIA_SEND_FAILED`, `OMNI_AUTH_FAILED`, `FILE_NOT_FOUND`)
  MUST keep the code and use the local catalog message / `suggestedAction`;
  generic `COMMAND_FAILED` preserves the sanitized source message.
- Non-success binary responses and return-shape failures produce canonical,
  redacted gateway envelopes and matching `failed`/`denied` audit outcomes.
- A handler using the compatibility `fail()` helper produces one parseable
  `COMMAND_FAILED` envelope in JSON CLI, tool and gateway calls. The envelope
  `message` MUST preserve the sanitized expected cause; the generic headline is
  only used when the cause is empty. A throw-site `suggestedAction`
  MUST survive the envelope. An unexpected raw exception produces one redacted
  `UNHANDLED_ERROR` envelope, exit `1`, and the same operation/error code in
  audit. Gateway HTTP status may remain `500`, but its response body must not
  expose credentials, stacks or arbitrary exception properties.
- Every implementation with persistent mutation, outbound effect, paid
  generation, provider mutation or triggered execution uses
  `@CommandAccess({ kind: "mutate" })`.
- A global static registry check cross-correlates `CommandAccess.kind`,
  `requiresConfirmation`, the declared `--execute` option and the documented
  policy. Per-domain spot checks alone do not satisfy this gate.
- The read-to-mutate compatibility inventory exactly matches the corrected
  live authorization metadata. Exact legacy grants migrate idempotently in
  agent defaults, permission tags, observer rules and observer bindings;
  matching read wildcards produce only exact mutate grants. Active,
  non-revoked runtime context snapshots receive the same exact grants, while
  expired or revoked snapshots remain unchanged.
- Every braked operation matches at least one confirmation-policy row; local
  reversible writes, authority reductions, emergency containment and
  cost-only operations below/no configured threshold are not braked.
- A conditional operation is tested both with and without its risky option.
- Trigger and runtime tests prove that synthetic trigger emission,
  session-delivery hooks, follow-up, rollback and fork are braked, while
  non-delivering hooks and emergency interrupt remain immediate.
- Dry-run tests spy on every effect boundary and prove zero database writes,
  provider calls, events, queue publications and worker spawns.
- Cost-based plans contain estimate, unit/currency, basis, confidence and the
  applicable threshold; unknown monetary cost is not presented as estimated.
- Invalid input and side-effect-free entity checks happen before the brake.
  Any deferred entity lookup is documented by the plan and proven to be
  side-effecting if attempted earlier.
- Plans, envelopes, suggestions and audits pass redaction tests. This includes
  URL pathnames, standalone paths under unknown field names, common aliases
  such as `cwd`, `outputDir`, `endpoint` and `credential`, structured CLI
  provenance, and plans received from the remote gateway.
- CLI provenance tests place sentinels in option values, `--key=value`
  arguments and positionals such as invite links. Neither process nor parent
  `argv` may retain raw values; both expose only an argument-count marker.
- Native runtime permission denials persist and publish only a bounded command
  marker; the denied command body and its arguments never enter the denial
  database or `ravi.audit.denied` event.
- A pure-read invocation is authorized as `read` without a confirmation flag.
  `whatsapp dm read` never emits a receipt; `whatsapp dm ack` remains the sole
  confirmed receipt operation.
- `--execute` is the last declared option and every consumer example/smoke of a
  braked operation includes it.
- Static consumer checks also reject obsolete `--execute` flags on immediate
  operations.
- Migrated roots match `AGENT_CONTRACT_DOMAINS`; list JSON supports bounded
  `--fields` projection.
- Every registered root is in `AGENT_CONTRACT_DOMAINS` or in
  `AGENT_CONTRACT_UNMIGRATED_ROOTS`, never both, and both lists name only
  registered roots (`usage-exit.smoke.test.ts`); `ravi mcp` usage errors
  (missing argument, unknown option or subcommand, a group without a
  subcommand, in `mcp`, `mcp calls` and `mcp skills`) exit 2 with the
  envelope.
- Process cost in the audit event: the ten cases the SPEC names in
  `src/cli/audit.test.ts`, the three in `src/cli/registry.test.ts`, the three
  in `src/cli/remote-gateway.test.ts`, the four in
  `src/sdk/gateway/server.test.ts` and the one in
  `src/sdk/gateway/dispatcher.test.ts` pass, each file in its own `bun test`
  process.
- Public SDK commands keep concrete return contracts and do not increase a
  return-schema baseline.
- CI comparisons use failing test identities and platform evidence, never only
  aggregate counts.

## Focused validation

Run these as independent groups so a failure identifies its contract layer.

### Envelope, exit taxonomy and transport parity

```bash
bun test src/cli/error-egress-corpus.test.ts
bun test src/utils/error-diagnostic.test.ts
bun test scripts/error-cause-scan.test.ts
bun scripts/error-cause-scan.ts
bun test src/cli/commands/usage-exit.smoke.test.ts
bun test src/cli/agent-contract.test.ts
bun test src/cli/transport-contract.test.ts
bun test src/cli/tools-export.test.ts
bun test src/sdk/gateway/dispatcher.test.ts
bun test src/cli/remote-gateway.test.ts
bun test src/cli/commands/context-hook-gateway.test.ts
bun test src/cli/redaction.test.ts
bun test src/cli/audit.test.ts
bun test src/cli/provenance.test.ts
bun test src/cli/registry.test.ts
bun test src/cloud-auth/errors.test.ts
bun test src/permissions/audit-provenance.test.ts
bun test src/permissions/denials.test.ts
bun test src/runtime/skill-gate.test.ts
```

### Authorization and compatibility migration

```bash
bun test src/cli/command-access.test.ts
bun test src/cli/confirmation-policy.test.ts
bun test src/cli/commands/command-access-kind.test.ts
bun test src/permissions/command-access-kind-migration.test.ts
bun test src/permissions/command-access-kind-migration.store.test.ts
```

### Confirmation policy, dry-run and redaction

```bash
bun test src/cli/commands/agents.test.ts
bun test src/cli/commands/triggers.test.ts
bun test src/cli/commands/hooks.test.ts
bun test src/cli/commands/sessions-runtime.test.ts
bun test src/cli/commands/artifacts.test.ts
bun test src/cli/commands/prox-calls.test.ts
bun test src/cli/commands/media-json.test.ts
bun test src/cli/commands/image-contract.test.ts
bun test src/cli/commands/pages.test.ts
bun test src/cli/commands/heartbeat.test.ts
bun test src/cli/commands/video.test.ts
bun test src/cli/commands/transcribe.test.ts
bun test src/cli/commands/group.test.ts
bun test src/cli/commands/slack.test.ts
bun test src/cli/commands/youtube.test.ts
bun test src/cli/commands/cron-commands.test.ts
bun test src/cli/commands/devin.test.ts
```

### Consumers, discovery and SDK schemas

```bash
bun test src/cli/execute-consumers.test.ts
bun test src/cli/schema-inference.test.ts
bun test src/apps/router.test.ts
bun test src/sdk/client-codegen/codegen.test.ts
bun src/cli/index.ts sdk client check
bun src/cli/index.ts sdk openapi check --against docs/openapi.json
bun src/cli/index.ts sdk openapi check --against openapi.json
bun src/cli/index.ts sdk swift check
```

### Repository gates

The pull-request workflow in
[`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml) is authoritative.
It runs dependency installation followed by the four validation steps: build,
typecheck, the repository test script and the diff-based quality gate.

The CI MUST also invoke every focused group above, either through `bun run test`
or a dedicated step. A green legacy suite is insufficient if a transport,
permission-migration or static-policy test was not selected.

Do not mark this spec `active`, update the ledger as passed, or approve the PR
until the focused groups and the four validation steps (build, typecheck, test
and quality gate) are green for the exact current head. Compare failures by
test identity and platform evidence, not only totals.

- `bun test src/utils/error-diagnostic.test.ts` proves idempotent finite-pattern
  redaction, safe path/cause-chain preservation, and allowlisted metadata.
- `bun test src/cli/transport-contract.test.ts` proves an OS exception reaches
  exported tool content and the gateway with its original cause.
- `bun test src/cli/remote-gateway.test.ts src/sdk/gateway/error-contract.test.ts`
  proves cause/context survive the daemon-to-CLI relay and permission reasons
  retain actor/operation while real credential values are redacted.
- Postcondition contract: `bun test src/cli/commands/sessions.test.ts -t "already closed|detach fails"`
  proves a dropped `close-thread --return` is `THREAD_CLOSED` and a detach that
  leaves the chat attached is `DETACH_NOT_APPLIED`; `bun test src/hooks/gh-pr-publish.test.ts -t "names"`
  proves the publication checks name each mismatched field. Removing any of
  the guards makes its test fail.
- Turn-side commands: `bun test src/jobs/register-through-gateway.test.ts src/jobs/detach-wrapper.test.ts`
  proves `jobs register`/`jobs finish` are routed by the gateway (not
  `@CliOnly()`), that a remote register refuses a log outside
  `<state>/jobs/runs/run_<n>_<n>/log` (symlink included), a run whose `job_id`
  is not the registered id, a pid that is not the runner the run recorded, a
  runner whose command line does not END with that run's fixed arguments (a
  session naming another run's log in its own command text is refused), a log
  or id owned by another job, and that `--exit` records no unchecked pid; and
  that the real wrapper's run passes those checks. Re-adding `@CliOnly()` or
  removing any check makes a test fail.
- Agent-turn text: `bun test src/cli/agent-text.test.ts src/cli/agent-text-cli.test.ts` proves, for the fatia 1
  commands (`sessions create-thread|thread-send|handoffs|handoff-ack|report|close-thread`, `pr publish`,
  `jobs list|show|tail|wait|kill`), that fixtures parsed by the real return schemas print the fact on the first line;
  `--json` from the real CLI process is byte for byte the gateway JSON; an app, a shell cron, a key without a session
  and `RAVI_CLI_OUTPUT=json` keep JSON (errors included); an empty gateway answer exits non-zero saying it may have
  run; no idempotency key is echoed (a valid 200-character one included). Guards with a killed mutant: the gate, the
  `--json` path, the error text, may-have-run, transient and its #1075 notice, retryable, dry-run and its plan (and the
  cut notice), the outbox key, each of the nine `pr publish` evidence fields (url, number, ready, localSha, remoteSha
  equal to localSha, follow trigger, reply session, verifiedAt, checks state) and the reused label, the thread-send
  receipt state, dedupe window and dedupe kind, reopened, continued, confirmed-after-timeout, open decision waits,
  the create-thread status and replayed and pending card, close-thread already closed, the report wait error, the
  read/write footer, the stop request of `jobs kill`, the session-key fallback, the 40-hex shape of the returned head,
  the returned head equal to the call's `--expect-sha` (otherwise "NÃO conferido" naming both), a `--expect-sha`
  passed empty, blank or padded verifying nothing, no "conferido" without `--expect-sha`, `pr.reused` as a
  boolean, and the thread-send window promised only on a fresh `queued` receipt with a known dedupe kind (a
  duplicate or a send confirmed after a timeout says the time left is unknown). The create-thread replay window
  reads `SLACK_THREAD_REPLAY_WINDOW_MS`; its mutant to a literal `2 min` is equivalent while the constant is 120 s.
- Agent-turn text, fatia 2: `bun test src/cli/agent-text-reads.test.ts src/cli/agent-text-cli.test.ts` proves, for
  `sessions threads|read|trace`, `self whoami`, `daemon status|logs`, `apps run`, `skills show|list`, `cron list|show`
  and `permissions inventory`, that fixtures with the live gateway's shapes print the fact on the first line and the
  read footer; a payload without the expected shape (and a body that is not JSON) keeps the JSON; planted context
  ids, credential ids and fingerprints, runtime session params, trace payloads and blobs and bundle paths never reach
  the text; terminal control sequences are stripped from multi-line content and every line of it is quoted (`│ `), so
  a contact message carrying `--- assistant · …` (the security review's PoC) yields exactly the real headers, and a
  forged header or footer in an app's stdout, stderr or JSON result, a cron message, a log line or a skill stays
  quoted, and each line break CR, VT, FF, NEL, U+2028 and U+2029 inside a message is quoted too (one helper,
  `quoted()`, serves all five reads); `sessions read` names the source chat; a long or
  multi-line value never breaks
  the first line; `apps run` is never offered as a repeatable read and never claims a write; `daemon logs --clear|--path`,
  `permissions inventory --code`, `sessions trace --raw|--show-*-prompt|--include-stream` and `sessions threads|handoffs --audit` (the audit in the payload or the flag in the call) keep the JSON; through the real CLI, `sessions threads --json` is byte for byte the gateway JSON
  and an app process and `RAVI_CLI_OUTPUT=json` keep it, and `self whoami` never prints the context id. Guards with a
  killed mutant: the thread turn state, a message kept multi-line, the trace time order, `codeStale`, the `daemon
  logs` action gate, `apps run` never offered for a second run, the app's stderr, control sequences stripped, the orphaned
  grant warning, the first line of a skill description, the context id out of `whoami`, and the cron owner when it
  does not run as the operator; and (review of `dac9e297`) the quote mark, U+2028 as a break, the quoting of the
  message, of the log line, of the app stdout, result and stderr, of the skill and of the cron message, and the source
  chat in the `sessions read` header; and (correctness review of `dac9e297`) `skills show --file` printing the requested
  file, the `# <name>` line that keeps the loaded-skill detection (tested through `markLoadedFromRaviSkillToolCall`),
  answers with uncertain delivery and the wait deadline in `sessions threads`, `closedAt`, `stale`, `envStale` and
  `matchesCli` in `daemon status`, the route pattern in `self whoami`, and a non-completed `apps run` answer keeping
  the JSON; and (Codex review of `dac9e297`) `apps run`
  never a repeatable read (also through the real CLI, with `--json` byte for byte), `skills show --raw` keeping the
  bytes path, `--fields` keeping the JSON (also through the real CLI), the cron ownership error, the unresolved
  target and the next run, the trace hint for uncertain answers, the source message id and the `--visibility`
  catalog in `sessions read`, the new UTC day and the run key in the trace, the partial chat in `self whoami`, the
  redaction of keys in quoted content and in the trace preview, one line per distinct `daemon status` warning, the
  inventory totals, and the code-point cut; and (Codex re-read of `2da658d1` and the lenses' notes) `apps run` never
  claiming a write when declared mutating (also through the real CLI, with `--json` byte for byte), the `--source`
  kept in the next-file suggestion of `skills show` (real CLI), the offline-cache warning and version of a Library
  skill with `--file` (real CLI), `--file SKILL.md` not labelled auxiliary, the context id redacted in free text, a
  third party's one-line value between JSON quotes with NEL dropped, controls removed before redaction, the error
  fields redacted, prose naming a bearer token kept, and the trace flags that keep the JSON. After the reviews of
  `4da0a75`: control-sequence cleaning and redaction grow linearly on adversarial input (each C1 control, ESC without
  a terminator, long CSI, long OSC, trailing line breaks, repeated secret prefixes): the check times about 2,048 and
  32,768 characters and fails when the larger takes 64 times the smaller or more, not on an absolute time; the
  `Authorization` value redacted in its JSON, `=` and `Basic` forms, `apps run` rendered only when completed, the
  trace footer naming the flags that load prompts and blobs, `sessions read` naming a chat or metadata fallback, the
  daemon state not claimed without PM2, the PM2 exit warning of `daemon logs`, the inventory warnings, the
  unavailable history line, a skill name kept whole, and the tag and partial visibility of `cron list`. After the
  reviews of `980298c`: every item of an `Authorization` list redacted (quoted, or bare under a `key=` or JSON key:
  separators and later fields kept; on an `Authorization:` header line the value is redacted to the end of the line,
  list or not; linear in the number of items), a quoted value that never crosses a line break even after a backslash, the
  `Authorization` value redacted whole when it holds a context key or id, and no PM2 alignment or infrastructure
  default printed as a reading when PM2 is unavailable. After the reviews of `8f5dee6`: `sessions threads` from an older
  gateway without `total`, at its 50-thread cap, says the count is the newest page, `sessions read --workspace` keeps the JSON even with an empty
  history, `skills show` with `--source`, `--installed` or `--project` keeps the JSON, a skill source URL is printed
  without its user info and a next command that would repeat it is left out, and the `sessions queue` text ends with
  the read footer. After the reviews of `acf3435` (`agent-text-reads.test.ts` and, through the real CLI with a return
  parsed by `sessionThreadsReturnSchema`, `agent-text-cli.test.ts`): the paged header offers the next `--offset` only
  when another page exists; each open thread keeps its queue record in brackets (from its fields since `e0ddb10`), and an open thread without
  one prints `[fila não informada]`; a wait ref is quoted and redacted (a planted context key never printed);
  `sessions threads|handoffs --audit` keep the JSON byte for byte. Mutants killed: brackets dropped, no-record line
  dropped, queue text not redacted, wait ref not redacted, plural kept on the empty page, each `--audit` guard removed. After the reviews of `e0ddb10` (B4): a free wait ref holding `]`, `[`, `queue=`, quotes and a line break, set
  both on the wait and on the producer's queue record (`describeSessionQueueState`), prints once, quoted, in the unit
  test and through the real CLI; the queue record comes from its fields; a status, title, model, turn reason, wait
  kind, tool name and request id holding `]` or `·` are quoted. Mutants killed: wait ref in the queue record
  unquoted, token values always bare, the producer's text printed again, the wait repeated inside the queue record.
  After the review of `1e47f20` (R2): an empty `Authorization:` header
  followed by a public line in the model, the thread name, the parent and the title keeps that line in `sessions
  threads` and `sessions trace` (unit test; title and model also through the real CLI), and a real token after the
  header is still redacted. Mutants killed: provider/model flattened before redaction, name flattened before redaction,
  parent flattened before redaction. After the review of `cb6c2ba` (R4, replacing R1 of `1e47f20` and R3 of `f89f26b`):
  with an older queue record that has only its text, the wait always prints its ref, whatever the text holds (the ref
  whole, a count equal to it, a count holding its digits, nothing, a ref past the 200-point cut), in the unit test and
  through the real CLI with `describeSessionQueueState`; the same child with 27 saved and 2 claimed gives different
  stdout for ref `27` and ref `2`. Mutants killed: ref dropped from the wait when the text holds it whole, ref dropped
  when the text holds it as a count.

## Detached job outcomes

- `bun test src/jobs/continuation.test.ts` sends a refused poll through the gateway with two jobs in one turn. Both exit zero. Only the poller fails, even if delivery of the publisher's outcome fails. Missing, unknown, foreign and terminal ids leave jobs unchanged.
- `bun test src/jobs/detach-wrapper.test.ts -t "passes the reserved"` checks that the command inherits its own future handle before the detach threshold.
