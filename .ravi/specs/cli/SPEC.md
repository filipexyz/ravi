---
id: cli
title: "CLI Contract"
kind: domain
domain: cli
capabilities:
  - agent-first-ux
  - machine-json
  - listing-contracts
  - confirmation-policy
  - transport-equivalence
  - permission-integrity
  - audit-integrity
  - sdk-return-contracts
tags:
  - cli
  - agents
  - json
  - safety
  - sdk
applies_to:
  - src/apps
  - src/cli
  - src/cli/commands
  - src/cli/agent-contract.ts
  - src/cli/command-access.ts
  - src/cli/registry.ts
  - src/cli/tools-export.ts
  - src/sdk/gateway
owners:
  - ravi-dev
status: active
normative: true
---

## Intent and precedence

This is the global source of truth for the agent-first command-line interface
(CLI) contract. It binds the process CLI, exported tools, gateway/software
development kit (SDK) calls, authorization and audit.

Specs under `.ravi/specs/cli/<domain>/` may define domain-specific operation
names, entity resolution, risk classification, failure codes and focused
checks. They MUST NOT redefine the global envelope, exit taxonomy,
confirmation policy, authorization semantics or transport behavior. If a
domain spec conflicts with this file, this file wins.

The rules in this document are normative. `draft` means that implementation
evidence is still pending for the current pull-request head. `active` means
that every required check in [`CHECKS.md`](./CHECKS.md) and the pull-request CI
passed before promotion, with the evidence recorded in
[`MIGRACAO-LEDGER.md`](../../../MIGRACAO-LEDGER.md).

## Canonical failure contract

The canonical failure value is a `ContractError` and its envelope:

```json
{
  "success": false,
  "op": "<group> <operation>",
  "error": {
    "code": "STABLE_MACHINE_CODE",
    "message": "Human-readable explanation",
    "cause": "Original failure reason after diagnostic normalization",
    "context": { "operation": "<group> <operation>", "code": "PROVIDER_OR_OS_CODE" },
    "retryable": false,
    "suggestedAction": "Concrete next action"
  }
}
```

- `op` MUST identify the real operation path.
- The envelope MAY add bounded structured details such as `suggestions`,
  `acceptedFlags`, `acceptedPositionals`, `dryRun` and `plan`.
- Permission-profile discovery retains `acceptedValues` and `inspectCommands`
  through the local envelope and remote usage-error relay. The remote projection
  admits at most 512 validated profile identifiers, each at most 128 characters;
  if more valid choices exist, `acceptedValuesTruncated: true` MUST survive later
  relays. The listing command remains the complete discovery path. Inspection
  commands are an allowlist of `ravi skills show permissions` and
  `ravi tags list --kind system --source permissions --json`, not arbitrary shell
  text. Malformed/credential-bearing choices and other commands are excluded.
- The envelope is transport-independent. The process carries the exit code in
  the OS status; tools carry `exitCode` and `outcome` beside the content; the
  gateway adds `exitCode` and `outcome` to the JSON body.
- A failure MUST be rendered exactly once. A transport MUST NOT append a
  generic `Error:` line, stack trace or second envelope.
- Complete remote usage-error envelopes without structured issues MUST preserve
  their bounded, sanitized public reason and server correlation id. The relay
  MUST NOT require a sentence/prefix allowlist to expose an expected handler
  failure; issue-first projection and unsafe-payload filtering still apply.
- Exit codes are: `0` success; `1` execution, provider or entity failure; `2`
  invalid usage; `3` blocked by confirmation policy. Exit `3` is a safe block,
  not an execution failure.
- Root parser, domain parser, handler and bootstrap paths MUST preserve this
  taxonomy. Unknown commands are usage errors (`USAGE_ERROR`, exit `2`) at the
  root and under every migrated domain group, including when Commander can
  suggest a valid command and when a help flag follows the unknown command:
  Commander looks for help before it looks for an unknown command, so the root
  hands the parser the arguments without the help flags
  (`argsForUsageContract`, which follows the operands down the command tree)
  and `ravi task --help` and `ravi tasks lsit --help` fail like `ravi task` and
  `ravi tasks lsit` instead of printing help with exit `0`. A group that has
  not migrated reports the unknown command the way Commander does by default,
  and the help flag no longer hides it there either. A help flag in front of
  the unknown command, a known command, and a node that takes an argument or an
  option of its own (`ravi crm contact <id> --help`, where the next operand may
  be that argument) keep Commander's help.
- Expected handler failures that still use the compatibility `fail()` helper
  are normalized at the shared transport boundary as `COMMAND_FAILED`, exit
  `1`. JSON CLI, tools and gateway MUST receive one canonical envelope whose
  `message` keeps the sanitized expected/daemon cause (or the generic headline
  only when that cause is empty). Text CLI keeps the same concise
  message. A throw-site `suggestedAction` (for example
  `--allow-runtime-mismatch`) MUST reach the envelope. This fallback is not a
  substitute for a domain-specific code or `USAGE_ERROR` when the handler can
  classify the failure more precisely.
- `ContractError` is the shared user-failure constructor. It requires an
  explicit diagnostic `cause` and typed `context`; there is no message-only
  overload. `contractFail` requires its `diagnostic` argument. A caught
  exception MUST supply the actual throwable to the diagnostic projection;
  an expected refusal without a throwable MUST state the concrete failed
  precondition and its operation/origin.
- An unexpected exception is normalized as `UNHANDLED_ERROR`, exit `1`, with
  the real operation and its original failure reason. The headline states that
  redacted reason (`<op> failed: <cause>`); the generic "failed internally"
  sentence is reserved for a failure with no cause at all. Known infrastructure
  failures (internal bus timeout or no responder, full disk) are classified
  before this fallback (`quality/error-contract`).
  Internal throws retain the original throwable and nested cause chain.
  Integration wrappers may attach typed context and known credential values
  for later redaction; they MUST NOT replace the throwable with a sanitized
  string before the output boundary.
- Diagnostic ingress is an allowlist: only normalized `code`, `message`,
  `cause`, and typed `context` may cross from an exception/provider object.
  Context admits `status`, `provider`, `model`, `operation`, typed `actor`
  (`type`, `id`), `file`, `syscall`, and provider/OS `code`. Headers, cookies,
  query objects, bodies, arbitrary properties and stack are excluded by
  default. Provider payload normalization may extract declared reason/code
  fields; it MUST NOT serialize the rest of the payload, including body/PII
  already embedded in an SDK error message. Domain-owned envelope details
  such as validation issues and dry-run plans retain their separate typed
  projections; they do not widen the diagnostic allowlist.
- Allowed text is still untrusted. The single versioned redactor in
  `packages/ravi-os-sdk/src/diagnostic-redactor.ts` runs at diagnostic egress:
  tool/CLI/gateway envelopes, remote relay, logs, trace events/artifacts and
  the TypeScript SDK envelope. Its finite patterns cover URL/DSN userinfo,
  URL queries/fragments, sensitive query assignments (`key`, `token`, `sig`,
  `secret`, `password`), bearer/API-key credentials, cookies, password tails,
  key-shaped strings and long high-entropy encoded values. Version 2 also
  removes the suffix after a slash/backslash-delimited `secret(s)`,
  `credential(s)`, `password(s)` or `token(s)` directory, including whitespace
  in quoted paths. Safe paths and the prefix before that suffix stay readable;
  this rule does not identify arbitrary short secrets in unlabeled paths.
  Structured or opaque embedded payloads are projected or replaced with a
  field marker.
  Markers such as `[redacted:url-query]` identify the removed field; the
  remaining diagnostic reason and original stable code MUST stay readable.
  A new unrecognized credential encoding requires a corpus row and a shared
  redactor update, not a claim that a finite pattern set detects every secret.
- Agent-turn text (the readable form of a read that `--json` returns whole) is
  not diagnostic egress: its reader is the same agent that receives the same
  bytes through `--json`. It redacts context keys, context ids, API keys
  shaped `sk-`, `rk-` or `pk-` followed by 12+ characters, `Authorization`
  and `Proxy-Authorization` values and bearer tokens of 16+ characters with a
  digit (`src/cli/redaction.ts`, `redactSecretsInText`) as defense in depth.
  Other token shapes (Slack `xox?-`, GitHub `ghp_`, AWS `AKIA…`, a bare
  `password=` or cookie value) are not recognized and pass as written. An `Authorization` value is redacted whole whatever its
  scheme, in the listed forms only: a quoted value (JSON, single quotes) up
  to its closing quote on the same line; every item of a list on the same
  line, separators and the fields after the list kept; a header line
  (`Authorization: …`) up to the end of the line; the `=` form and a bare
  value after a quoted key as one token. A known scheme (`Bearer`, `Basic`,
  `Digest`, `Negotiate`, `AWS4-HMAC-SHA256`, …) stays in front of the
  marker. The field ends at its line break: an empty header leaves the next
  line as written, and one-line previews are redacted before their lines are
  flattened. Its cleaning of third-party
  text MUST take time linear in the length of the value (one pass for
  terminal control sequences, no backtracking regex over attacker-chosen
  characters): a contact's message must not make a read slow. It MUST NOT run the diagnostic redactor over quoted content: that
  redactor removes the rest of a line after the word "bearer" and every URL
  query, which rewrites prose, skills and logs the agent asked to read.
- CLI text, exported tools, gateway, remote relay and client error envelopes
  MUST retain normalized cause/context. Human text prints these after the
  headline. Permission denial retains its supplied operation and typed actor.
  An HTTP status, including 422 or 500, MUST NOT replace the failure reason.
- Logger output is an egress sink, including local/debug output. Raw stacks,
  headers, bodies and arbitrary exception properties MUST NOT be logged or
  persisted in diagnostic trace rows/artifacts. Correlation by request ID,
  bounded context and rate limiting remain available; private logs are not a
  substitute for the caller-visible reason. Audit remains a separate,
  content-minimized projection.
  SQLite retry instrumentation keeps its explicit typed fields (`sqliteCode`,
  `sqliteErrno`, `willRetry`, `attempt`, `statementsAgeMs`, `rssMb`, `heapUsedMb`,
  `heapTotalMb`, `externalMb`) alongside normalized `operation`. Invalid types,
  non-finite/negative metrics, arbitrary metadata and database paths are excluded;
  diagnostic projection MUST NOT discard these operational facts.
  Domain conflict diffs remain bounded, redacted text in the separate control
  projection so callers can choose how to resolve a Library update conflict.
  Resolution controls retain validated scopes/identifiers/hashes and nonnegative
  retry/schema/import counters. A version conflict exposes only the current row
  ID/version and instructs the caller to re-read it; it MUST NOT copy row values
  or body into the failure. Organization guidance projects only its redacted name.
  Theme validation keeps `contrast: {ok, failed}` with at most 32 failed pairs.
  Each pair has two redacted strings bounded to 160 characters, a finite
  nonnegative ratio and minimum; arbitrary nested properties are excluded.
  SDK drift, publication verification, proposal status, candidate machines and
  watch setup keep their declared bounded control shapes. Environment metadata
  exposes permitted key names, never values. Raw provider reason objects remain
  excluded; the local daemon classification `admin_context_exists` is an enum.
  The command/wrapper audit is recorded in `design/error-control-inventory.md`.
  Failure trace payloads retain typed lifecycle controls (intake reason/stage,
  agent ID, recovery/abort classification, retry counters and boolean state).
  A payload containing only those controls uses the event's error as its cause;
  nested provider events contribute normalized diagnostics, never raw payloads.
- TypeScript shares the versioned redactor. Swift and Dart preserve the same
  typed diagnostic envelope received from the server; their shape/decoding
  contract is not evidence of an identical native redaction implementation.
- A return-shape violation is `RETURN_SHAPE_ERROR`, exit `1`, outcome `failed`
  and MAY retain HTTP `500`. A non-success binary response is normalized to a
  safe stable code before it reaches SDK callers or audit; provider response
  bodies are not forwarded as contract details.

## Postcondition contract

A command that mutates state or verifies it promises an effect. It MUST read
that effect back from the same store or function the live path uses, and MUST
fail with a stable code and exit `1` when the effect does not hold. Success
with a false field inside (`delivered: true` for a dropped return, a
"verified" for a route the live router never consults) is a contract
violation, not a softer success.

- A no-op is a success only when the promised state already holds: detaching
  a chat that is not attached answers `detached: false, attached: false`,
  exit `0`. A detach that leaves the chat attached is `DETACH_NOT_APPLIED`.
- A requested side effect that this call did not perform is a failure:
  `close-thread --return` on a thread that is already closed is
  `THREAD_CLOSED` unless the text is the stored return of the close that
  closed it (a retry). The same rule binds automation-run children.
- A verification that fails names what it read: the PR publication's head and
  CI-follow checks list each mismatched field in the message, so the caller
  never reruns blind on a bare `PR_PUBLICATION_INCOMPLETE`.
- A truncated listing says so (`pagination.hasMore`, `total`), never a page
  presented as the whole. `sessions list` and `pages published` do this today.
  `sessions threads --json` pages with `--state open|closed|all`, `--limit`
  (1-500, default 50) and `--offset`, and returns `total` (the state asked) and
  `openTotal` from one read; it has no `pagination.hasMore` yet (follow-up).
  Its agent-turn text names the slice and the `total`, and the next `--offset`
  only when another page exists. In that text each open thread keeps its queue
  record in brackets, rebuilt from its fields (the producer's `queue` text
  embeds a wait ref unquoted, so it is not printed; an older record without the
  fields keeps its text, quoted), and an open thread with no record says so
  instead of reading as idle. A wait ref is printed quoted and redacted like a
  preview, and the wait always prints it (the queue record rebuilt from its
  fields leaves out the wait the line already shows). An older record with only
  its text is opaque: the ref may appear twice on that line (once on the wait,
  once inside the quoted text), never zero times; the renderer never tests
  whether one text contains the other. On a thread line every value that is not a token (letters, digits,
  `_ . : / # @ + -`) is quoted: name, status, title, runtime, turn state and
  reason, wait kind, tool name, host reason, request id. Provider, model,
  name and parent are each redacted as written, line breaks included, and only
  then joined or flattened.

Each guard has a test that fails when the guard is removed (mutant check).

## Mechanical regression gate

`scripts/error-cause-scan.ts` scans the non-test `src` AST and blocks unannotated
catch clauses without bindings, rejection callbacks without bindings, and
unused catch bindings when the block emits a recognized failure surface.
It also rejects logging a caught binding while constructing an unrelated failure,
and manufacturing a recognized failure envelope outside the shared constructor.
Intentional non-error fallbacks require `// no-cause: <concrete reason>`.

Existing debt is enumerated in `scripts/error-cause-baseline.json` against the
frozen baseline. Entries/counts can only decrease; new entries, increased
counts, and debt reintroduced after removal fail CI. Every scan writes the
git-ignored `design/error-cause-inventory.md` (CI artifact `error-cause-inventory`) with directory counts and site states
(`no-cause`, `fixed`, `triaged-follow-up`). Do not maintain a parallel handwritten
follow-up list. A `fixed` static site means the configured AST rules pass; it
does not establish end-to-end propagation through dynamic or aliased code.

`src/cli/error-egress-corpus.test.ts` supplies that complementary behavioral
proof for 14 corpus rows across nine required sinks: process CLI envelope,
exported tool, gateway response, remote relay, gateway log, trace event, trace
blob, TypeScript SDK envelope, and the Slack `chat.postMessage` payload captured
by a mock. Each row asserts exact expected cause/code and absence of every
sentinel at every sink. The harness rejects a missing required sink. This is
finite corpus coverage, not a claim that every application failure boundary or
live chat transport has been exercised.

## Transport equivalence

All public invocation surfaces MUST preserve the same `op`, `error.code`,
details and policy outcome:

- Process CLI: `--json` writes the envelope to stdout and exits with the
  canonical code without adding stderr output. Text mode stays concise and
  keeps the same exit code.
- Agent-turn text (`src/cli/agent-text.ts`): when the process runs for an
  agent turn (a runtime context key plus a runtime session; not an app, not a
  spawned automation, not `RAVI_CLI_OUTPUT=json`) and `--json` is absent, the
  commands in its renderer table print text rendered by the client from the
  same gateway JSON: the fact on the first line (receipt, id, state), then what
  makes a repeat safe and the next step. The text MUST NOT carry a field the
  JSON did not, a payload without the expected shape MUST fall back to the
  JSON, and an error prints its code first, then whether it may have run and
  what to check before repeating, with the same exit code. A claim needs its
  evidence in the answer (a remote head equal to the local one and a verified
  follow for `pr publish`, a queue receipt for `thread-send`); a partial answer
  says it is incomplete, what to check, and prints the JSON. The text MUST NOT
  print an idempotency key (a shortened or retyped key names another request)
  and MUST state a dedupe window only when a fresh `queued` receipt has one
  (the window starts at the first accepted send; a duplicate does not renew
  it). `pr publish` confirms only a 40-hex head equal on both sides and equal
  to the call's `--expect-sha`, taken as typed: a `--expect-sha` that was
  passed empty or malformed verifies nothing, and without the option the text
  says the head was not checked against an expected one. Only reads say
  "repeat with --json"; a write says to pass `--json` on the next call. A stop
  request is not a stopped job. `--json` output, the gateway, the SDK and the
  OpenAPI do not change; `--json` stays the only contract for scripts, crons
  and apps. `RAVI_CLI_OUTPUT=json` in a process with a runtime context key
  behaves as `--json` for the result and for errors. The operator's terminal
  keeps its output. Fatia 2 (`src/cli/agent-text-reads.ts`) adds the reads
  measured next in the turn audit: `sessions threads|read|trace`, `self
  whoami`, `daemon status|logs`, `apps run`, `skills show|list`, `cron
  list|show` and `permissions inventory`. A read's own content (a message, a
  log line, a skill, an app's stdout and stderr, a cron message) is quoted:
  multi-line as written, every line opening with the quote mark `│ ` (line
  breaks CR, VT, FF, NEL, U+2028 and U+2029 included), so content written by
  someone else MUST NOT produce a line of the frame (a message header, a
  label, the footer), and without terminal control sequences; `sessions read`
  names the chat each message came from. Every other
  value stays one bounded line, cut on a code point. The text MUST NOT print
  context ids or keys, credential ids or fingerprints, runtime session
  parameters (except the skill catalog `sessions read --visibility` asked
  for), trace payloads and blobs, or process bundle paths from a structured
  field, even when the JSON carries them; free text (a message, a log line, a
  trace preview, an error or reason) has context keys, context ids, bearer
  tokens and the `sk-`/`rk-`/`pk-` API keys above redacted after control
  characters are removed, each one replaced by a visible `[REDACTED…]` marker, and prose that only names a
  bearer token stays as written. A one-line value someone else wrote (a
  display name, a thread title, a cron name, a trace preview) is printed
  between JSON quotes, so it MUST NOT close them, and NEL and the other C1
  controls never reach a one-line value. A
  call with `--fields` keeps the JSON and `skills show --raw` keeps its bytes:
  the text MUST NOT drop a column or frame raw bytes. `apps run` is never
  worded as a repeatable read, whatever `mutating` says (an omitted
  declaration reads as `false`): the text says the operation already ran and
  to check its effect before any new call, and MUST NOT state that it wrote
  or did not write; what changed is what the app reports (the manifest
  declaration proves no write), and its footer says the same. `cron list|show` MUST say an
  ownership error or an unresolved delivery target instead of presenting the
  job as running or delivering, and give the next run; `cron show` of a shell
  job points at `--json` for the command, error action and timeout. `sessions
  read` names the source message id; `sessions trace` marks a new UTC day and
  keeps each event's turn, run and message ids; `self whoami` with only the
  turn's source says the chat is partial and names it; `daemon status`
  prints each distinct warning once; `permissions inventory` without its
  totals keeps the JSON. A failed app operation reaches the
  agent as an error envelope; any `apps run` answer that is not a completed one
  keeps the JSON. `skills show --file` prints the requested file, not the
  SKILL.md, under the `# <name>` and `Path:` lines the loaded-skill detection
  reads; a skill selected by `--source`, `--installed` or `--project` keeps
  the JSON (that detection resolves the name against the catalog, and a
  source URL may carry credentials); a suggestion to open another file of a
  catalog skill is left out when the call cannot be rebuilt; a source URL is
  printed without its user info; and a Library skill names its ref and version and warns
  when the answer came from the offline cache (`stale`), with or without
  `--file`. `sessions threads` names answers with uncertain delivery and the
  wait deadline; `sessions threads --audit` and `sessions handoffs --audit`
  keep the JSON, so the audit report is never dropped from the text. `daemon logs --clear|--path`, `permissions inventory --code`
  and `sessions trace --raw|--show-system-prompt|--show-user-prompt|--include-stream`
  keep the JSON.
- Exported tool: returns the canonical envelope as tool content without a
  duplicate generic error, plus the canonical `exitCode` and `outcome`. A
  policy block has `outcome: "blocked"` and is not marked as an execution
  error.
- Gateway/SDK: returns the canonical envelope plus `exitCode` and `outcome`.
  HTTP status MAY communicate the broad class, but a known `ContractError`
  MUST NOT become a generic HTTP 500 body.
- Codex PreToolUse hook invocations retain their provider-required hook JSON
  contract. Remote hook calls MUST carry the process stdin in an explicit,
  redacted request field. Transport/authentication failures and invalid remote
  replies MUST become a hook `deny`, never an empty success or generic CLI
  failure that the provider could ignore. See `cli/context`.
- Audit: records the same operation and outcome as `succeeded`, `blocked`,
  `usage_error`, `denied` or `failed`. A policy block MUST NOT be recorded as
  an executed mutation or generic failure.
- Permission denial is `PERMISSION_DENIED`, exit `1`, outcome `denied` across
  CLI, tool, gateway and audit.
- Remote CLI mode delegates authorization to the target gateway instead of
  pre-authorizing against a possibly different local principal. It accepts a
  remote contract body only when `success`, `op`, `exitCode`, `outcome` and the
  error shape are coherent; partial, mismatched or legacy failures are
  normalized to the same safe envelope. Invalid gateway configuration is a
  usage error (`REMOTE_GATEWAY_INVALID`, exit `2`). Remote failure diagnostics
  use the same ingress allowlist and egress redactor; safe provider/OS reason
  text and actionable path components survive the relay.
- Remote details MUST be projected through a local allowlist instead of copied
  blindly. `cause` and diagnostic `context` are explicit members of that
  projection and use the shared egress redactor, separately from dry-run plans.
  `suggestions` may preserve only bounded stable identifiers. A
  remote `plan` may preserve typed booleans/numbers and identifier/ref/enum
  strings that match restricted grammars; free text, paths, URLs,
  token-shaped values, commands and arbitrary objects are discarded. Flags
  and positionals must match their canonical grammars, and `suggestedAction`
  is either bounded, sanitized public copy or a safe local action. Remote command failures MUST NOT discard a safe public message solely because the operation lacks a custom catalog. For `media send`, catalog codes
  `MEDIA_SEND_FAILED`, `OMNI_AUTH_FAILED` and `FILE_NOT_FOUND` MUST keep the
  remote code and use the local catalog message and action; other codes preserve bounded, sanitized public contract copy or name the operation/code and next action. Library and Console-backed refusals
  (`skills`, `themes`, `widgets`, the Library `agents` commands and `pages
  read`), when the outcome is `failed` or `blocked` (not the write brake),
  MUST keep the remote message and `suggestedAction` (bounded, without
  control characters, sanitized again) plus the typed details `conflict`,
  `proposalStatus`, `turn`, `currentVersion`, `baseVersion`, `errors`,
  `warnings`, `existing` (file names), `ref` (`<scope>/<slug>`), `scope`
  (`org`/`project`), `project`, `viewProject`, `archived` and `view`
  (`organization`, `project`, `source` as short names): the daemon already built that envelope as public copy.
  Text mode then prints `Next: <suggestedAction>` when no issue carries it.
  HTTP `status` and structured `issues`
  (`path`, `code`, sanitized `message`) from 400/422 validation failures MUST
  be projected so CLI text and `--json` stay actionable. Unknown-field issues
  MUST retain bounded identifier-shaped field names (for example `json` or
  `subjects`), never their submitted values; unsafe names remain redacted.
  A field name matching the shared secret-key classifier MUST be redacted even
  when it fits the identifier grammar (for example `password-hunter2`).
  When no issue is available, usage errors MUST preserve safe bounded public
  message and next-action copy using the shared contract sanitizer, without
  depending on a domain-specific prefix or a duplicated error catalog. This privacy
  projection is the permitted exception to byte-for-byte detail parity;
  semantic fields and taxonomy still remain equivalent.

## Authorization and confirmation are different controls

`CommandAccess.kind` controls authority. `--execute` controls confirmation.
One MUST NOT be inferred from the other.

- Every operation that exposes an `--execute` barrier MUST declare
  `requiresConfirmation: true`. This metadata means that the operation has a
  confirmable execution path; for conditional commands it does not mean that
  every invocation is blocked. The handler still classifies the actual
  invocation before deciding whether the flag is required.
- `kind: "read"` is allowed only when the implementation is side-effect-free:
  no persistent mutation, outbound communication, paid generation, provider
  mutation or triggered execution.
- A reversible local write is `kind: "mutate"`, even when it intentionally
  runs without `--execute`.
- Authorization MUST run before entity disclosure and before a confirmation
  plan is returned. In remote mode, the target gateway owns this decision.
- After authorization, every side-effect-free validation and entity lookup
  MUST run before the brake. An invalid argument exits `2`; an unknown visible
  entity exits `1`; neither is replaced by exit `3`.
- A lookup that initializes storage, creates schema or performs another effect
  MUST NOT run during dry-run. Validate its selector without effects, mark the
  deferred resolution in the plan, and perform the lookup only after
  `--execute`. This exception preserves the stronger zero-effect invariant; it
  MUST NOT be used to defer validation that can safely run first.

Changing `kind` is a permission-surface change. It requires a consumer scan,
focused relationship-based access control (REBAC) tests and explicit release
notes; it MUST NOT be deferred as documentation debt when the implementation
already performs the effect.

When this migration corrects an existing `read` operation to `mutate`, Ravi
preserves exact least-privilege grants by appending the corresponding mutate
grant in provider-owned agent defaults, system permission tags, observer rules
and durable observer bindings. The migration MUST preserve the original read
grant and be idempotent. Active, non-revoked runtime context snapshots MUST
receive the same exact compatibility grants so a context issued before the
upgrade does not lose access; expired or revoked contexts MUST remain
unchanged. A legacy read wildcard MUST expand only to exact mutate grants for
reclassified operations that it already authorized; it MUST NOT become a broad
mutate wildcard. The versioned compatibility inventory in
`src/permissions/command-access-kind-migration.ts` MUST stay mechanically
aligned with the live `CommandAccess` metadata.

## Risk-based confirmation policy

`--execute` exists only when a second call adds material safety. Classify the
actual effect, not the command verb.

| Actual effect | Default |
| --- | --- |
| Reversible local persistence or local file creation | Execute immediately |
| Public/outbound communication, publication or sharing | Require `--execute` |
| Relevant state change in an external service or provider | Require `--execute` |
| Irreversible destruction, secret rotation or authority escalation | Require `--execute` |
| Starting, dispatching or replaying work that continues independently | Require `--execute` |
| Emergency stop, authority reduction or containment that reduces exposure | Execute immediately |
| Paid local generation below the configured confirmation threshold | Execute immediately |
| Reliably estimated cost at or above the configured threshold | Require `--execute` |

Cost alone MUST NOT create a two-call loop unless both a trustworthy estimate
and an applicable limit exist. A cost-based plan MUST include the estimate,
unit/currency, basis, confidence and threshold. When the provider cannot be
estimated reliably, report billable input units where possible and do not
claim a monetary estimate.

Conditional effects are classified per invocation. For example,
`audio generate` writes a local file and runs immediately, while
`audio generate --send` reaches a live chat and requires confirmation.
`artifacts publish` uploads/releases externally and always requires it.
`agents permissions` requires confirmation only when it expands authority;
revocation, capability removal and no-op updates run immediately.

Commands named `test` are not automatically safe. `triggers test` emits a
synthetic event that can start agent or shell execution and is braked. `hooks
test` is braked only for action types that deliver into sessions. Runtime
`follow-up`, `rollback` and `fork` are braked because they queue work or change
runtime history; an emergency interrupt remains immediate.

## Brake behavior

- The dry-run MUST happen before every side effect: no database/resource
  creation, provider call, event emission, queue publication or worker spawn.
- It MUST return `WRITE_REQUIRES_EXECUTE`, exit `3`, `dryRun: true` and a
  bounded plan identifying the target and material effect.
- Plans, envelopes, suggestions and audits MUST NOT contain tokens, passwords,
  secrets, secret refs, raw invite codes, full prompts/messages/commands,
  secret-bearing paths, provider response bodies or unnecessary personal
  data. Use identifiers and paths only when needed for the decision, plus
  counts, lengths, presence booleans, masked values and bounded non-sensitive
  previews.
- Audit provenance MUST NOT persist raw process or parent-process `argv`
  values. The canonical command and redacted `input` are already recorded;
  `argv` retains only a bounded structural count.
- `--execute` MUST be the last declared option of the operation.
- Existing equivalent confirmation contracts (`--apply`, explicit `--dry-run`
  or confirmation token) may remain when documented; do not rename them only
  for uniform spelling.

## Entity resolution and compact output

- Entity lookups return a stable `<RESOURCE>_NOT_FOUND` code and at most three
  suggestions from the same visibility-filtered source used by list/search.
- Omit suggestions when they could enumerate another scope; point to the safe
  listing command instead.
- Migrated list operations accept `--fields a,b,c` and project every array
  alias in the JSON payload. Human output is unaffected.
- Lists are bounded by default. History-sized reads support explicit filters,
  pagination and sorting.
- Per-operation help stays compact. Every skill, runtime hint, smoke fixture
  and documentation example that invokes a braked operation includes the
  confirmation flag.
- Consumer checks MUST also reject obsolete `--execute` flags on operations
  that now execute immediately; safety and low friction are both contract
  properties.
- Every migrated Commander root is registered in `AGENT_CONTRACT_DOMAINS`
  (`src/cli/agent-contract-domains.ts`, installed by `src/cli/index.ts`). A
  registered root that is not migrated yet is named in
  `AGENT_CONTRACT_UNMIGRATED_ROOTS`, a list that only shrinks; a test fails
  for a root in neither list, so a new root is migrated from the start.

## SDK return contracts

- Public SDK/OpenAPI commands declare `@Returns(...)` or
  `@Returns.binary()`. Commands that cannot be request/response calls use
  `@CliOnly()`.
- A command that Ravi itself invokes from inside a session turn (a hook, the
  job detach wrapper, a generated script) MUST NOT be `@CliOnly()`: in a turn
  the CLI carries `RAVI_CONTEXT_KEY` and goes through the gateway, which refuses
  CLI-only commands with `CLI_ONLY_COMMAND`. `jobs register` and `jobs finish`
  were CLI-only until 30/11 and almost no detached job was ever registered.
  Such a command validates its inputs when the call arrives through the gateway
  (`ToolContext.transport === "gateway"`), since the daemon acts on them.
- A turn that ends while a detached job it registered still runs MUST NOT
  revoke the job's authority outright, and MUST NOT hand the job more than the
  turn had. The turn context becomes a job continuation
  (`jobs/continuation.ts`): held, capped at 2 h, valid only through the CLI
  command gate, and only for a short allowlist of reads named one by one
  (`JOB_CONTINUATION_ALLOWED_READS`: only what scripts actually call from a
  long command, today `contacts find`, `daemon status` and `self whoami`;
  never the declared `kind: "read"` label, and never a command that returns
  other conversations or an automation's prompt, such as `sessions
  list|threads|read|trace` or `cron show`). Every entry MUST have a
  behavioural probe that runs it on an isolated state and finds every SQLite
  table unchanged (`cli/job-continuation-allowlist.test.ts`); an entry without
  one fails the suite. Then the job's own `jobs finish|tail|show|wait` (the
  `id` must be one of the jobs holding it); dead (as if revoked) to every other consumer
  (host tools, credential broker, apps, MCP, child issue, approvals). Its
  dependents are revoked at the turn boundary as before; it is revoked when the
  last job holding it ends (`dbFinishJob`) or by the runner sweep. An
  eligibility revocation (actor blocked, agent deleted, profile reduced, context
  no longer live) is never turned into a continuation.
- The detach wrapper reserves an id before launching the command and only
  registers it on detach. The CLI carries that id from `RAVI_DETACHED_JOB_ID`
  in `x-ravi-detached-job` as caller-declared correlation. It MUST NOT confer
  authority, select a command target or extend the hold.
- On a continuation or inactive-context refusal at the command gate, record
  the refusal only on a live detached job matching both that id and the
  resolved context. A missing, malformed, foreign, unknown or finished id
  MUST NOT charge another job, even the last one running. The command
  denial stands independently. Authentication failures before the gate
  have no authenticated caller to charge.
- A job with an attributed refusal closes `failed` even on exit 0 and its
  outcome names the refused command. Preserve the process exit code.
  Delivery failures MUST NOT change the result. Callers should stop polling
  on terminal query errors and check effects before retrying writes.
- New public commands MUST NOT increase either return-schema debt baseline.
- A public return schema is concrete: no final `unknown`, `any`, unknown array,
  empty passthrough object or arbitrary `additionalProperties` contract.
- OpenAPI preserves declared response types; binary responses use
  `application/octet-stream` with `format: binary`.

## Return schema migration

The `ravi sdk returns` state machine uses `discovered`, `in_progress`,
`blocked`, `typed`, `validated`, `reviewed`, `not_applicable` and `removed`.
A command is complete only when `reviewed` and its stored schema hash matches
the live registry. `not_applicable` is limited to foreground processes,
unbounded streams/watchers and interactive terminal handlers.

Use `ravi sdk returns validate --strict --json` for final review. Strict mode
MUST fail on weak-schema baseline growth, unreviewed typed schemas and
unreviewed `@CliOnly()` exceptions.

## Process cost in the audit event

The statements below are the whole contract of the fields `startupMs`,
`cpuUserMs`, `cpuSystemMs` and `callerDeclaredProcessCost` of the audit
event, and of the three request headers `x-ravi-cli-startup-ms`,
`x-ravi-cli-cpu-user-ms` and `x-ravi-cli-cpu-system-ms`. Each names its
case: `R` is `src/cli/registry.test.ts`, `A` is `src/cli/audit.test.ts`, `G`
is `src/cli/remote-gateway.test.ts`, `D` is
`src/sdk/gateway/dispatcher.test.ts` and `S` is
`src/sdk/gateway/server.test.ts`.

The two readers, which both kinds of process use:

- With the uptime of the process stubbed at 1.234 s and its CPU counters at
  76 000 µs of user and 8 000 µs of system time, the uptime reader gives 1234
  and the cost reader, given that uptime, gives `startupMs` 1234, `cpuUserMs`
  76 and `cpuSystemMs` 8 (A, "gives 1234, 76 and 8 ms for an uptime of
  1.234 s, 76 000 µs of user and 8 000 µs of system CPU time").
- In the test process, with no stub, the uptime reader gives a non-negative
  whole number, and a second reading is not less than the first. The cost
  reader gives three fields: `startupMs` is the number it was given, and
  `cpuUserMs` and `cpuSystemMs` are non-negative whole numbers (A, "reads the
  uptime and the CPU time of this process as non-negative whole numbers of
  milliseconds").

A process that ran the method itself:

- When a CLI process with no context key calls a command's method itself
  and the method returns, the one event it publishes, `completed` on
  `ravi._cli.cli.<group>.<command>`, carries `startupMs`, `cpuUserMs` and
  `cpuSystemMs`, each a non-negative whole number of milliseconds (R,
  "publishes the cost of the process with the completed event of a command
  the process ran itself").
- In that case `startupMs` is the uptime of the process, read before the
  method is called: it is not less than the uptime the case reads before it
  hands over the command line, and not more than the uptime the method reads
  when it is called (same case).
- In that case `cpuUserMs` and `cpuSystemMs` are the user and system CPU
  time of the whole process, read after the method returned: each is not
  less than what the method reads as its last step, and not more than what
  the case reads after the event (same case).
- Given a `completed` event and a cost of 412, 903 and 127, the event
  builder adds the three fields with those values and no other field, and
  every field but `timestamp` and `cliInvocation` equals the one of the
  same event built without the cost; given three zeros, it adds three zeros
  (A, "adds the three numbers it was given to a completed event, and no
  other field").
- It adds none of the three when it is given no cost, or when the event has
  status `started` or no status (A, "publishes no process cost when none was
  given, or when the event is not a completed one").
- It adds none of the three when one of them, whichever, is `NaN`, positive
  infinity, `-1` or `1.5` (A, "publishes none of the three numbers when one
  of them is not a non-negative whole number").

A process that forwards the command to the gateway:

- A CLI process that has a gateway URL and a context key, forwards the
  command to the gateway and gets 200, does not call the command's method
  and publishes no event. The one request it sends has three headers whose
  name starts with `x-ravi-cli-`, and they are the three named above (R,
  "declares its cost to the gateway in three headers, and publishes no
  event, for a command it forwards").
- In that case the three values are a declaration the header reader accepts,
  and they are read before the request is sent, so the CPU time goes only up
  to the sending: the startup number is not less than the uptime the case
  reads before it hands over the command line and not more than the uptime
  read when the request reaches `fetch`, and each CPU number is not less
  than the CPU time the case reads before it hands over the command line and
  not more than the one read when the request reaches `fetch`. The stubbed
  gateway of the case keeps the processor busy for 30 ms after that reading,
  before it answers (same case).
- In that case, of the JSON serializations and the readings of the CPU clock
  that the process makes before the request reaches `fetch`, the last two
  are a serialization and then a reading of the CPU clock (same case).
- A CLI process in the same conditions whose uptime reads 3 600.001 s, one
  millisecond over the ceiling, forwards the command and gets 200, does not
  call the command's method and publishes no event, and the one request it
  sends has none of the three headers (R, "forwards a command with none of
  the three headers when the uptime of the process is over one hour").
- The gateway client is given a body whose serialization the case observes
  and a cost reader that returns the three headers with `412`, `903` and
  `127` and also `x-ravi-cli-extra`, `x-ravi-cwd`, `authorization` and
  `content-type`. It serializes the body once, then calls the reader once,
  then hands one request to `fetch`. That request has six headers: the three
  with the reader's values, and `authorization`, `content-type` and
  `x-ravi-cwd` with the client's own values, which are `Bearer` with the
  caller's context key, `application/json` and the caller's working
  directory. The names the client copies from a reader are the three names
  of the header writer (G,
  "reads the cost after it serialized the body and before it hands the
  request to fetch, and sends only the three named headers").
- Over a Unix socket, with a reader that returns the three headers,
  `x-ravi-cli-extra` and `authorization`, the gateway client serializes the
  body once, then calls the reader once, and then the listener on the socket
  gets one request. That request has the three headers with the reader's
  values, no `x-ravi-cli-extra`, and the `authorization` of the caller's
  context key (G, "reads the cost after it serialized the body and before the gateway
  gets the request over a unix socket").
- Given no cost reader, the one request the gateway client hands to `fetch`
  has three headers, `authorization`, `content-type` and `x-ravi-cwd` (G,
  "sends none of the three headers when it was given no cost reader").
- The header writer writes a cost of 412, 903 and 127 as the three headers
  with the values `412`, `903` and `127`. The header reader reads back the
  same three numbers from what the writer wrote for that cost, for three
  zeros and for a cost whose user CPU time is 3 600 000, which is the
  ceiling (A, "writes a cost as three headers and reads the same three
  numbers back, from zero to the ceiling").
- The header writer writes no header when it is given no cost, or when one
  of the three numbers, whichever, is `NaN`, positive infinity, `-1`, `1.5`
  or 3 600 001 (A, "writes no header when there is no cost or one of its
  numbers is not one the gateway accepts").
- The header reader reads no declaration from no header at all, or when one
  of the three headers, whichever, with the other two valid, is missing, was
  appended a second time (its value then reads as the two joined by a
  comma), or has one of the values `-1`, `NaN`, `Infinity`, `3600001`,
  `99999999999999999999999`, `abc`, the empty string, `1.5`, `1e3`, `0x10`,
  `+5`, `007`, `5 5` and `5;rm` (A, "reads no declaration when one of the
  three headers is missing, malformed, over the ceiling or sent twice").
- Given a `completed` event with a `durationMs` of 12 and a declared cost of
  412, 903 and 127 in an object that also has a fourth property, `cwd`, the
  event builder adds one field, `callerDeclaredProcessCost`, an object with
  `startupMs`, `cpuUserMs` and `cpuSystemMs` of those values and no other
  property. It adds no other field, `durationMs` stays 12, and every field
  but `timestamp` and `cliInvocation` equals the one of the same event built
  without the declared cost (A, "puts a declared cost
  on a completed event under one name of its own, and changes no other
  field").
- It adds no `callerDeclaredProcessCost` when the event has status `started`
  or no status, or when one of the three declared numbers, whichever, is
  `NaN`, positive infinity, `-1`, `1.5` or 3 600 001 (A, "puts no declared
  cost on an event that is not a completed one, or when a number is out of
  bounds").

The gateway, for a `POST` of `demo echo` over a socket:

- With the context key of a caller that may run the command and the three
  headers `3000000`, `2000000` and `1000000`, the gateway answers 200 with
  the body it gives the same request without the three headers, and the one
  event it publishes has `callerDeclaredProcessCost` with those three
  numbers. That event has the fields of the event of the request without the
  headers plus that one, each equal but `timestamp`, `cliInvocation` and
  `durationMs`; its `durationMs` is a non-negative whole number under
  60 000, and it has none of `startupMs`, `cpuUserMs` and `cpuSystemMs` (S,
  "copies what an authenticated caller declared to the event of an answered
  command, and to nothing else").
- With one of the three headers, whichever, forged and the other two as
  above, the gateway answers with the status and the body, but its
  `requestId`, that it gives the same caller without the three headers, and
  the one event it publishes has the fields of that caller's event without
  the headers, each equal but `timestamp`, `cliInvocation` and `durationMs`,
  and no `callerDeclaredProcessCost`. The forged values are `-1`, `NaN`,
  `99999999999999999999999`, `3600001`, `a lot` and two header lines of
  `3000000`; the callers are one that may run the command (200) and one
  whose context has no capability (403). None of
  `99999999999999999999999`, `3600001`, `a lot` and `3000000, 3000000` is in
  what the gateway process wrote to its standard output and standard error
  during the request, in the event or in the answer (S, "answers the same,
  publishes the same event and writes no forged value when a declared
  header is forged").
- With the context key of a caller whose context has no capability and the
  three headers `3000000`, `2000000` and `1000000`, the gateway answers 403
  with the body, but its `requestId`, that it gives the same request without
  the three headers, and the one event it publishes, `denied` with
  `PERMISSION_DENIED`, has `callerDeclaredProcessCost` with those three
  numbers and otherwise the fields of the event of the request without the
  headers, each equal but `timestamp`, `cliInvocation` and `durationMs` (S,
  "refuses a command the same with a declaration, and the denied event
  carries it").
- With no `authorization` header and the same three headers, the gateway
  answers 403 with the body, but its `requestId`, that it gives the same
  request without the three headers, and the one event it publishes has the
  fields of the event of the request without the headers, each equal but
  `timestamp`, `cliInvocation` and `durationMs`, and no
  `callerDeclaredProcessCost` (S, "ignores the declaration of a caller that
  sent no context key").
- The `completed` event the gateway dispatcher publishes for a command it
  answered with 200, when it was handed no declared cost, carries
  `durationMs` and none of `startupMs`, `cpuUserMs`, `cpuSystemMs` and
  `callerDeclaredProcessCost` (D, "publishes the completed event of an
  answered command with its duration and without a process cost").

Not part of this contract, because no case observes it:

- That a declared number is true. `callerDeclaredProcessCost` is what the
  sender of the request wrote in three headers, and any holder of a context
  key can write them.
- Readers of the declared numbers. The cases observe only that the answer is
  the same with and without them.
- What a forwarding CLI process spends after it handed the request to the
  transport: sending it, waiting for the answer, reading it and printing it.
- A command the registry forwards over a Unix socket. The Unix socket case
  observes the gateway client alone.
- What the two readings themselves cost a process, with audit events
  published or suppressed. No case measures it, and nothing here says it is
  zero.
- Requests the CLI sends to the gateway outside the forwarding of a
  `ravi <group> <command>` (the hook transport, the MCP bridge, `context`
  and `update`), and requests on the Console listener and on streaming
  routes.
- The declared cost on a gateway event of an outcome other than the two
  above (a usage error, a command that failed).
- CPU time of the gateway for one request. The gateway serves many requests
  in one process.
- The events of a command refused before its method was called, of a command
  whose method threw, and of the root commands (`setup`, `stream`, `tui` and
  the others that are not `ravi <group> <command>`), in a process that runs
  the method itself.
- Session events on `ravi.<sessionKey>.cli.<group>.<command>`.
- Time spent before the process started (a launcher or a shell) and CPU time
  of child processes.
- Totals or percentiles over events, and the field list of the trigger topic
  catalog, which names none of these fields.

## Change protocol

Any cross-domain contract change follows this order:

1. Capture the failing process/transport case and the exact baseline identity.
2. Update this spec and the affected domain classification.
3. Implement the smallest shared fix before domain-specific workarounds.
4. Run focused tests, transport parity tests, consumer smokes and static policy
   checks.
5. Run the repository quality gate and compare failures by test identity, not
   only by count.
6. Update [`MIGRACAO-LEDGER.md`](../../../MIGRACAO-LEDGER.md) with observed
   evidence; never call a regression pre-existing solely because its test file
   was unchanged.
7. Keep the spec `draft` and the PR unapproved until the current head passes
   the global checks and CI. Evidence from an older head does not satisfy this
   gate.
