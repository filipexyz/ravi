---
id: credentials/broker
title: "Credential Broker"
kind: capability
domain: credentials
capabilities:
  - broker
tags:
  - secrets
  - keychain
  - vault
  - approval
  - audit
  - controls
applies_to:
  - src/credentials/broker.ts
  - src/credentials/backends
  - src/cli/commands/credentials.ts
  - pocs/credential-broker
owners:
  - rbbt-credentials
status: active
normative: true
---

# Credential Broker

## Intent

The credential broker is the boundary that turns an authorized provider action
request into a provider call using a secret that is never returned to the
caller.

The broker protects provider secrets from agents, chats, generic CLIs, logs and
audit surfaces while still allowing Ravi to perform approved external actions.

## Invariants

- The broker MUST be the only generic component that resolves provider secret
  values.
- The broker MUST NOT expose a user-facing command that prints or returns a
  provider secret.
- The broker MUST load connection metadata before resolving a secret.
- The broker MUST load lifecycle metadata before resolving a secret.
- The broker MUST reject disabled, missing or mismatched connections before
  resolving a secret.
- The broker SHOULD reject expired connections before resolving a secret.
- The broker MUST check `use:credential:<provider>:<connection>` before
  resolving a secret.
- The broker MUST check `execute:<provider>:<action>` before resolving a secret.
- A sensitive action (a write of a provider outside the no-approval list)
  MUST NOT ask anyone. From an agent turn it MUST fail before resolving the
  secret, as `approval_required` with a detail that names the action and says
  to run it from the operator's terminal; from the operator's terminal (no
  agent context) it runs. Why: 04/12/2026, the owner: "essas autorizações não
  podem mais chegar. ou passa, ou falha"; the card went to the turn's chat,
  inside a WhatsApp group too. Proof: `broker-authorization.test.ts` "fails a
  write that needs approval at once in an agent turn, and asks nobody";
  mutant "skip the refusal" fails it.
- The broker MUST write audit events without secret values.
- Provider adapters MUST receive secrets only inside the broker operation
  boundary.
- Provider adapters MUST return redacted action results.
- Backend adapters MUST return typed/redacted errors.
- Vault backend writes MUST preserve sibling keys at the same KV v2 path.
- Vault production writes SHOULD use KV v2 CAS/version checks.
- Keychain production writes MUST NOT pass secret values through process
  arguments.
- `broker exec --dry-run` MUST NOT resolve secrets.
- Public connection serialization MUST redact sensitive parts of secret refs.
- Public connection serialization SHOULD expose a stable `secretRefAlias` or
  redacted ref, not raw Vault paths by default.
- Successful broker use SHOULD update `lastUsedAt` without storing secret
  material.

## Consumption Authority

- Every secret resolution MUST enforce the two capabilities through the
  Permission Provider Runtime. Command authorization alone is insufficient.
- Runtime callers MUST resolve their explicit key or in-process context against
  the current persisted context and executor. Invalid, expired, revoked or
  missing contexts MUST NOT fall back to a default credential or local operator.
- The issued capability snapshot and current executor ceiling MUST both cover
  the request. Provider denial or `needs_approval` MUST stop before backend read.
- Operation approval MUST bind durably to the exact caller context. Its deadline
  MUST NOT exceed that context's remaining lease. Revocation or deletion MUST
  atomically expire pending requests, including cascaded child revocation; a
  lost waiter MUST NOT leave a claimable request behind.
- Approval schema MUST participate in daemon state preparation/readiness. CLI
  and channel consumers MUST NOT migrate the approval store on first use.
- Delivery adapters MUST persist approval message correlation independently of
  request-reply listeners and finalize terminal requests even on late delivery.
- Approval decision claims MUST revalidate caller liveness. Active waiters MUST
  settle and finalize delivered cards when the caller ends, including when it
  ends during delivery. A late click MUST NOT revive the caller or read secrets.
- Caller invalidation MUST surface as `caller_invalid` with a fixed, non-secret
  explanation to start a new attempt, distinct from `approval_denied`.
- Missing origin MUST fail closed as `approval_denied` with the fixed detail
  "Não há chat de origem para pedir aprovação." Delivery/adapter failure MUST
  also return a fixed diagnostic, never raw transport errors or human text.
- Approval routing and lifetime MUST use generic channel/account/chat/thread
  metadata. No provider-specific condition may grant authority or extend a
  caller's life. Existing legacy requests without caller linkage expire at
  their original deadline; no caller may be guessed from a session's latest turn.
- Slack never asks (owner decision, 01/12/2026 15:28Z: "nenhuma dessas
  aprovações", "até de outros canais não deve pedir aprovação"). Every action
  of the bot through a `slack` connection runs without an approval card:
  posting in any conversation (including ones the session does not serve),
  editing or deleting its own messages, uploading files, creating, renaming
  and inviting to channels, canvases, views, and the reads that used to ask
  (`files.list`, `slack.topology`). `explainCredentialPolicy` returns
  `{ required: false, reason: "provider_without_approval" }` for every Slack
  action and the audit row has `approval_required = 0` and no
  `approval_status`. Authorization still applies in full: the caller MUST
  hold `use:credential:slack:<connection>` and `execute:slack:<action>`, the
  executor ceiling and the external provider decision still bind it. The list
  of providers without approval is `PROVIDERS_WITHOUT_APPROVAL` in
  `src/credentials/broker.ts`; adding a provider is an owner decision.
- With Slack out of the approval path, the Slack-only exceptions that used to
  skip the card (`actor_authorized` on the author's own turn,
  `turn_origin_delivery` for an upload into the turn's own chat,
  `host_link_message` for the `ravi link` DM) and the caller's `destructive`
  mark are removed: nothing could reach them.
- Every other provider keeps the card for every action that is not read-only.
  The card names the action and, when the host declares it, the write's
  `target` (see Broker Flow step 6).
- An approval refusal MAY reach the caller as `detail` only when it is fixed
  text the approval service wrote for that request
  (`isFixedApprovalRefusalReason`). Exception messages and a rejecting
  person's words MUST NOT leave the broker.
- Read-only actions do not require operation approval on any provider:
  `auth.check`, `auth.test`, `whoami`, `blocks.validate`,
  `canvases.sections.lookup`, `channels.list`, `channels.info`,
  `conversations.list`, `conversations.info`, `conversations.history`,
  `conversations.replies`, `conversations.members`, `users.list`,
  `users.info`, `users.lookupByEmail`, `users.conversations`, `team.info`,
  plus the reads a provider integration registers
  (`registerProviderReadOnlyActions`). Every other action of a provider that
  is not in `PROVIDERS_WITHOUT_APPROVAL` is sensitive.
- What stops a secret from leaving through a Slack upload is not a card but
  a refusal: `sendSlackMedia` (the single Slack uploader) and the outbound
  media router refuse, before any credential or byte is read, a file under
  the Ravi state directory or `~/.ravi`, under `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.config/gh`, the files
  `~/.netrc`, `~/.npmrc`, `~/.pgpass`, `~/.git-credentials`, a secret by name
  (`.env`, `.env.*` except `.example`/`.sample`/`.template`, SSH private
  keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`) and a
  regular file with more than one hard link (`realpath` cannot tell a hard
  link from its protected original). The path as given and its real path are
  both checked. Rule and messages: `src/security/sensitive-upload-path.ts`.
- Every action `src/cli/commands/slack.ts` sends to the broker MUST be listed
  in `src/cli/commands/slack-credential-actions.test.ts` with its number of
  call sites, and each MUST explain as not requiring approval. The test reads
  the TypeScript AST of `slack.ts` (comments and strings never count) and
  guarantees:
  - every call to `createSlackOpsContext`, `this.mutationOpsContext`,
    `this.mutationCredentialContext`, `resolveSlackCredentialContext` and
    `resolveSlackCredentialConfigFromEnv` is either one of the four known
    forwarding calls inside those helpers, with its arguments pinned as
    source text, or a listed site; any other call fails;
  - every identifier spelling one of those five names is its single
    declaration (or the import of `resolveSlackCredentialConfigFromEnv`) or
    the callee of a direct call; an alias, another receiver, `.bind`/`.call`
    or passing the function as a value fails;
  - the object passed to `this.mutationOpsContext` and
    `this.mutationCredentialContext` has no spread;
  - none of the five entry points is exported or re-exported from
    `slack.ts`, and the two mutation methods are `private`;
  - a site's action is a string literal, a conditional of string literals, or
    a `const` in the same function initialized to one of those;
  - the number of sites per action, and in total, equals the table exactly.
  Code review owns what the AST does not show (computed keys, mutation of the
  argument after it is built).

- Trusted host entrypoints MAY explicitly select operator-control for direct
  local operator commands or named Slack infrastructure services. Internal
  service authority MUST be limited to its provider/action allowlist, MUST NOT
  be accepted from command arguments and MUST NOT override an active runtime
  invocation. Missing context alone MUST NOT authorize secret access.
- Local CLI provenance MUST distinguish a default credential loaded for
  convenience from an explicit runtime caller. A scoped default MUST NOT turn
  explicit host bootstrap into an agent invocation, and an invalid explicit
  key MUST NOT fall back to that default.
- Approval-card finalization MUST use the host delivery boundary instead of
  recursively consuming credentials under the waiting agent's context. That
  boundary MUST derive targets, terminal state and grant outcome from persisted
  approval records, never arbitrary text or destinations from an event payload.
- Audit MUST distinguish denied authorization, pending provider approval,
  operation approval, a provider without approval (`approval_required = 0`)
  and explicit operator-control. It MUST NOT manufacture an
  `allow` decision or retain backend exceptions that could contain plaintext.
- The current diagnostic `broker exec` MUST remain `@CliOnly` until it executes
  a real provider adapter. This fix does not make it a generic agent tool.

## Broker Flow

1. Resolve caller context from `RAVI_CONTEXT_KEY`.
2. Load connection metadata by provider and connection id.
3. Explain required capabilities.
4. Authorize credential usage.
5. Authorize provider action execution.
6. Request approval if required. The call blocks until the decision: the
   secret is not read while the card is pending, and an approval resumes the
   same call (it does not re-run the command). The card names the action and,
   when the host declares it, the write's `target`: where it lands, the item
   it changes and the first characters it writes. The target is host-declared
   from the same request sent to the provider, flattened to one bounded line
   per field with `<`, `>` and `&` neutralized, and it never changes the
   decision.
7. Resolve the secret through the configured backend.
8. Execute the provider adapter.
9. Clear secret material from local scope as soon as possible.
10. Persist audit event.
11. Return action result without secret material.

## Backend Contract

Backend adapters MUST implement this internal shape:

```ts
interface CredentialSecretBackend {
  kind: "file" | "keychain" | "vault";
  write(input: SecretWriteInput): Promise<SecretRef>;
  read(ref: SecretRef): Promise<string>;
  delete(ref: SecretRef): Promise<boolean>;
}
```

The `read` method is internal only. It MUST NOT be exported as a public CLI
command or SDK endpoint.

Backends MAY also describe a secret without reading it
(`describeSecret(ref)` in `src/credentials/backends.ts`):

- Vault uses only the KV v2 metadata endpoint (`GET <mount>/metadata/<path>`)
  and returns version, created/updated times and whether the current version
  is deleted or destroyed. It MUST NOT call the data endpoint, and a refusal
  (403 `forbidden`, 503 `sealed`, network `unreachable`, missing
  `VAULT_ADDR`/`VAULT_TOKEN` `not_configured`, other `error`) MUST degrade to
  `{ available: false, reason }` with a fixed reason. It never throws and never
  falls back to a data read.
- Backends without metadata (`file`, `keychain`) return
  `{ available: false, reason: "unsupported" }`, which is not a degradation.

## Inventory

`ravi credentials connections inventory --json` (and
`buildCredentialInventory()`) is the metadata-only snapshot that the Console
shows. It MUST:

- list every connection, active and disabled, up to 500;
- carry lifecycle metadata (`owner`, `purpose`, `rotatedAt`, `expiresAt`,
  `disabledAt`), `lastUsedAt` and the backend description;
- name each secret by `secretRefAlias` = `<backend>:<provider>:<connection>`,
  never by the backend coordinate (no Vault path, no key, no keychain account);
- derive `lastUsedAt` from the audit trail (latest `secret_resolved`), so the
  broker hot path writes nothing extra and cannot race the `updated_at` that
  its host guard compares;
- include at most 200 recent audit rows without `actorContextId` or `agentId`;
- set `degraded: true` with sorted `degradedReasons` when a backend refuses
  metadata, and still return every item.

`expiresAt` is recorded and shown; the broker does not yet deny an expired
connection (the SHOULD in the invariants above stays open).

### Console publication

The daemon publishes the inventory through the Console sync bridge
(`src/credentials/inventory-sync.ts`, called from the sync runner tick):

- It is opt-in: only with `RAVI_SYNC_CREDENTIALS_INVENTORY=1` (in addition to
  `RAVI_SYNC_RUNNER_ENABLED=1` and a Console login). Without the flag nothing
  is built or enqueued. Existing installations keep their egress unchanged.
- Event: domain `credentials`, type `credentials.inventory`, entity
  `credential_inventory/installation`, payload schema `credentials.inventory/v1`.
  A snapshot is split into pages of at most 48 KiB of UTF-8 JSON (the Console
  rejects a sync payload over 64 KiB): every page carries `snapshotId` (the
  content hash), `page`, `pages` and the header; page 1 carries the audit. The
  Console shows a snapshot only when it holds all `pages` of one `snapshotId`.
  Pages are sized after the sync redactor, as the outbox stores them. Page 1
  MAY carry the audit with no item, when the first item does not fit beside
  it; an audit too large for a page alone loses its oldest entries. A
  connection sends at most 50 scopes (the rest become one `+N more` entry) and
  every audit string is capped like free text, so one item always fits. A page
  over the limit is never emitted: the build fails instead. The content hash
  includes the wire format, so the first check after an upgrade from the
  unpaged format publishes instead of waiting for the heartbeat.
  Every string is bounded to what the Console schema accepts (identifiers
  100, `id` and other text 200, alias 250), since the Console drops a whole
  page over any bound; a cut never splits a surrogate pair. The bounds MUST be
  the last thing that touches a string: the payload is built as the wire
  shape, then the sync redactor (which lengthens text, "Bearer x" becoming
  "Bearer [REDACTED]"), then the bounds, so the redactor the outbox runs again
  on every page finds nothing left to change.
- The payload is the inventory with each item's `secret` renamed `storage`:
  the sync redactor blanks every key ending in "secret". The payload MUST be a
  fixed point of `sanitizeSyncPayload` (nothing for the redactor to remove) and
  MUST NOT contain a secret value, Vault path, key or actor id.
- The inventory is built (and the Vault asked) at most every 15 minutes: the
  throttle runs before the build, on a check cursor written before it, so a
  failing build also waits. A change goes up at the next check; an unchanged
  inventory goes up every 6 hours as a heartbeat. The hash ignores
  `generatedAt`.
- The runner starts the snapshot in the background, one at a time: push and
  pull of every domain never wait on the Vault, and a throw or rejection is
  logged with `sanitizeSyncError` and retried on a later tick.
- Person-typed text (`label`, `owner`, `purpose`, `scopes`) is capped (200 and
  100 characters) and token-shaped values (Vault/OpenBao, Slack, GitHub,
  `sk-`, AWS key ids, JWTs, any unbroken run of 40+ key characters) are
  replaced with `[redacted]` before the payload is built. These fields are
  visible to the Console; the Console MUST render them as plain text.

The default `file` backend MUST keep secret bytes in broker-owned private files
(0700 directory, 0600 files) with atomic writes and strict opaque references.
It is plaintext protected by the host account and works on headless Linux;
Keychain and Vault remain explicit alternatives. The backend MUST reject unsafe
paths, links and permissions rather than expose the secret through an error.

## Provider Adapter Contract

Provider adapters SHOULD implement a narrow action executor:

```ts
interface CredentialProviderActionAdapter {
  provider: string;
  execute(input: {
    connection: CredentialConnectionRecord;
    action: string;
    secret: string;
    params: Record<string, unknown>;
  }): Promise<CredentialActionResult>;
}
```

Provider adapters MUST NOT store the secret value. They MAY return provider
metadata, status, ids and redacted errors.

## CLI Contract

`ravi credentials` SHOULD expose:

```text
ravi credentials connections list
ravi credentials connections show
ravi credentials connections inventory
ravi credentials connections add
ravi credentials connections remove
ravi credentials connections rotate
ravi credentials policies explain
ravi credentials broker exec
```

CLI commands MUST use:

- `@Group`
- `@Command`
- `@CommandAccess`
- `@Returns`
- standard pagination with `nextCommand` (except `inventory`, a bounded snapshot of at most 500 items)

`broker exec` MAY exist for testing and first integrations. It MUST behave as a
brokered action entrypoint, not as a generic secret-read command.

## Audit Contract

Audit events MUST include:

- provider
- connection
- action
- actor/context id when available
- agent/session when available
- capability decision
- approval requirement/status
- backend kind
- secret ref alias or redacted coordinate
- result status
- redacted error code/message

Audit events MUST NOT include:

- provider secret values
- authorization headers
- Vault tokens
- raw backend response bodies
- request bodies containing secrets
- chat prompt text containing secrets

## Validation

- `bun test pocs/credential-broker/broker.test.ts`
- When implemented: `bun test src/credentials/**/*.test.ts`
- When implemented: `bun test src/cli/commands/credentials.test.ts`

## Known Failure Modes

- `broker exec` becomes a secret oracle by returning the resolved secret.
- `--dry-run` resolves the secret accidentally.
- Sensitive action asks for approval after secret resolution.
- Authorization checks only action permission and forget credential usage.
- A provider adapter logs request headers with bearer tokens.
- Vault delete removes an entire shared path instead of only the configured key.
- Keychain adapter uses a PoC-safe implementation in production.
- Connection metadata stores a real token because `secretRef` validation is too
  loose.

## Additional native action guards

Native integrations MAY supply an in-process `beforeResolve` callback. It MUST
run after any operation approval and before backend secret access. It is an
additional restriction, never an authorization override; no CLI/gateway input
may provide it. After it awaits, the broker MUST revalidate current caller,
capabilities and the unchanged active connection before reading the secret.

A provider integration MAY declare its read-only actions with
`registerProviderReadOnlyActions(provider, actions)`, from its own packaged
catalogue and keyed by provider: one provider's declaration never marks another
provider's action as a read. The Omie executor declares exactly the read entries of
its catalogue. Channel reads the broker already knows (such as
`conversations.members`) stay in its own list.
Neither method name patterns nor client-declared `mutating` flags may downgrade
a provider write.
