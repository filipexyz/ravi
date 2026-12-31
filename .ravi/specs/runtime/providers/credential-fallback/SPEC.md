---
id: runtime/providers/credential-fallback
title: "Runtime Provider Credential Fallback"
kind: feature
domain: runtime
capabilities:
  - providers
  - credentials
  - fallback
  - rate-limits
tags:
  - runtime
  - provider-contract
  - credentials
  - rate-limits
  - claude-code
  - codex
  - pi
applies_to:
  - src/runtime/types.ts
  - src/runtime/provider-registry.ts
  - src/runtime/runtime-request-builder.ts
  - src/runtime/runtime-request-context.ts
  - src/runtime/runtime-provider-bootstrap.ts
  - src/runtime/credential-pool.ts
  - src/runtime/credential-refresh.ts
  - src/runtime/codex-profile-recovery.ts
  - src/runtime/credential-wait.ts
  - src/runtime/retained-request-expiry.ts
  - src/runtime/credential-resolver.ts
  - src/runtime/credential-classifier.ts
  - src/runtime/credential-store.ts
  - src/runtime/host-env.ts
  - src/runtime/host-event-loop.ts
  - src/runtime/claude-provider.ts
  - src/runtime/codex-provider.ts
  - src/runtime/pi-provider.ts
  - src/router/router-db.ts
  - src/cli/commands/runtime-credentials.ts
  - src/cli/commands/settings.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Runtime Provider Credential Fallback

## Intent

Ravi must support multiple credentials per runtime provider and automatically choose another eligible credential when the current one is rate limited, quota exhausted, billing blocked, or otherwise unusable for the requested model. The feature exists to keep long-running sessions, task workers, and interactive chats alive without scattering provider-specific retry logic through the runtime host.

Credential fallback is a runtime/provider concern. Routes, sessions, tasks, channels, and agents continue to select a runtime provider and model; the credential resolver selects the concrete credential slot used for each provider attempt.

## Current Reality

- `claude` passes a provider env into the Claude Code SDK query. Ravi primarily uses Claude Code subscription/OAuth credentials through `CLAUDE_CODE_OAUTH_TOKEN`. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, cloud-provider env, and `apiKeyHelper` are secondary/specialized auth methods for Anthropic API, enterprise/cloud, or explicit operator configuration.
- `codex` runs a subprocess app-server. Codex authentication can be cached under `CODEX_HOME` or OS credential storage. Custom Codex model providers may also rely on an `env_key`, but Ravi's current app-server env signature only treats `RAVI_*`, `CODEX_HOME`, and `PATH` as process-restart inputs.
- `pi` runs a subprocess RPC and passes `input.env` into the Pi process. Pi model selectors are `provider/model`, with a default upstream provider from `RAVI_PI_PROVIDER`, `PI_PROVIDER`, or `openai`.
- Provider adapters still do not all emit a rich canonical credential failure shape. The host classifies available `turn.failed` strings plus optional raw provider payloads.
- Runtime credential metadata, secret bindings, health, attempts, and provider health now have first-class SQLite tables. Pool policy is currently represented on credential records; a separate pool table remains optional future normalization.

## Terminology

- **Runtime provider**: Ravi adapter id such as `claude`, `codex`, `pi`, or `grok`.
- **Upstream provider**: Provider behind a runtime adapter, such as `anthropic`, `openai`, `google`, `openrouter`, `groq`, or `kimi-coding`.
- **Credential pool**: Ordered set of credentials eligible for a runtime provider, upstream provider, model family, agent, or task scope.
- **Credential slot**: One configured credential entry with metadata, secret bindings, state, and health.
- **Secret reference**: A pointer to a secret value. Ravi metadata stores the reference, not the raw secret.
- **Secret binding**: A mapping from one secret reference to the provider-facing destination that will receive it during an attempt.
- **Attempt binding**: The in-memory, redacted runtime binding produced by resolving a credential slot for one provider attempt.
- **Attempt**: One model turn using one credential slot.
- **Provider-native profile**: A credential profile owned by an upstream tool or SDK, such as Claude Code OAuth storage or Codex `CODEX_HOME`.
- **External credential source**: A readable source that Ravi does not own, such as process env, OS keychain, provider profile files, or a helper command.
- **Active provider**: The runtime/upstream provider selected by agent/task policy. This is not the same thing as the currently selected credential slot.
- **Selected credential**: The concrete credential slot resolved for one attempt.

## Credential Metadata

Ravi MUST model provider credentials as metadata plus explicit secret bindings:

```ts
interface RuntimeCredential {
  id: string;
  label: string;
  runtimeProvider: "claude" | "codex" | "pi" | string;
  upstreamProvider?: string;
  modelAllowlist?: string[];
  modelDenylist?: string[];
  agentAllowlist?: string[];
  taskProfileAllowlist?: string[];
  priority: number;
  weight?: number;
  enabled: boolean;
  status: "healthy" | "cooldown" | "exhausted" | "invalid" | "needs_reauth" | "disabled" | "unknown";
  authMethod?: string;
  sessionCompatibilityKey?: string;
  sourceKind?: "env" | "provider-profile" | "os-keychain" | "helper" | "ravi-secret" | "plaintext-file";
  strategyHint?: "fill_first" | "round_robin" | "random" | "least_used";
  secretBindings: RuntimeCredentialSecretBinding[];
  authProfileRef?: string;
  sensitiveEnvKeys?: string[];
  remoteForwardEnvKeys?: string[];
  lastErrorCode?: string;
  lastErrorReason?: string;
  lastErrorMessageRedacted?: string;
  resetAt?: number;
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

interface RuntimeCredentialSecretBinding {
  id?: string;
  sourceKind: "env" | "provider-profile" | "provider-config" | "keychain" | "helper" | "ravi-secret" | "plaintext-file";
  targetKind: "env" | "auth-profile" | "provider-config";
  targetName: string;
  secretRef: RuntimeSecretRef;
  sourceHint?: string;
  sensitive?: boolean;
  remoteForward?: boolean;
}
```

`RuntimeCredential` is persisted metadata and MUST NOT contain resolved provider env with secret values. Secret values MUST only appear in memory inside an attempt binding after resolving `secretBindings`.

Credentials that require multiple secret values MUST use multiple `secretBindings` under the same `RuntimeCredential`. This is required for cloud/provider composite credentials such as Bedrock, Vertex, Azure/OpenAI, Codex custom provider env keys, or any provider that needs account id plus token plus region/project metadata. Ravi MUST NOT collapse these into a single opaque `env` object in persisted storage.

`secretBindings[].secretRef` MUST NOT contain the secret value in SQLite. Supported reference kinds SHOULD be:

- `env:NAME` for existing process environment variables.
- `exec:/path/to/helper` for a helper that prints one credential value to stdout.
- `keychain:<service>/<account>` for OS credential stores.
- `file:/path` for provider-owned auth profile files or directories such as `CODEX_HOME`, not for raw API keys unless the file is explicitly managed as a secret file.
- `ravi-secret:<connection>` for Ravi's runtime secret store (`src/runtime/runtime-secret-store.ts`). The value is kept by the credential file backend (`src/credentials/file-backend.ts`: directory `0700`, file `0600`, owner checked, no symlink, one link) under the provider `ravi-runtime`; the reference names a connection, and the file is derived from it inside that namespace, so a `ravi-secret:` binding cannot reach a secret another feature stored. The connection is derived from the credential id and its secret revision, never from its label: a referenced value never changes, a rotation (one at a time, under the configure lock) writes the next revision's reference and switches the binding in the transaction that moves the revision on, and the resolver reads the value by the reference of the record it read; a session's authentication failure counts only while that reference is still the credential's. The resolver reads it on every session start (a missing or unreadable value rejects the credential with `missing_secret:ravi-secret:[redacted]`, without storage details), so a stored secret is used by the next session with no daemon restart. `runtime providers claude configure` is its only writer today, for Anthropic API keys. The broker does not yet refuse the `ravi-runtime` provider for its own connections (convention between writers; follow-up).

If a CLI accepts a raw secret value, it MUST store it in a secret backend and write only secret binding/ref metadata to the router database. The runtime secret store above is that backend for runtime credentials, chosen by the command that accepts the value (`runtime providers claude configure`): it is the managed store, not a fallback. A plaintext local file fallback, meaning any other place a command would write a raw value as a file, MUST require explicit operator opt-in, file mode `0600`, and redacted CLI output.

Ravi MAY import or reference provider-native auth stores, but it MUST model them as explicit credential slots. Importing `~/.codex/auth.json`, Claude Code OAuth storage, OS keychain credentials, or another external profile MUST NOT become invisible process-env magic. The imported or referenced slot needs a credential id, source kind, redacted fingerprint, health state, and session compatibility key.

When an external provider-native store has fresher OAuth state than Ravi's recorded metadata, the resolver MAY adopt or sync that state before spending a stale refresh token. That sync MUST be provider-specific, locked, atomic, redacted, and traceable. A refresh side effect MUST NOT silently change the agent's active provider or select a different account than the selected credential slot.

## Storage

The implementation SHOULD add first-class storage instead of overloading `settings`:

- `runtime_credential_pools`: pool id, runtime provider, upstream provider, model selector filters, policy, created/updated timestamps.
- `runtime_credentials`: metadata, priority/weight, enabled/status, auth method, session compatibility key, redacted fingerprint.
- `runtime_credential_secret_bindings`: credential id, target kind/name, secret ref, source hint, redaction/sensitivity metadata.
- `runtime_credential_health`: credential id, last success/failure, last limit signal, cooldown until, reset at, consecutive failures, counters.
- `runtime_credential_attempts`: attempt id, session key/name, run id, turn id, provider, model, credential id, status, classifier result, started/completed timestamps.
- `runtime_provider_health`: runtime provider, upstream provider, optional project/org/model scope, unhealthy kind, cooldown until, last request id, redacted reason.

`settings` MAY keep feature flags or default policy knobs, but credential records MUST be queryable without parsing unrelated setting keys.

Credential metadata storage MUST distinguish:

- selected credential health from provider health;
- active provider configuration from the selected credential slot;
- Ravi-owned secrets from provider-native profiles;
- source secret locations from provider-facing target names;
- persistent state from per-attempt resolved env.

The metadata store MUST support atomic updates under concurrent attempts. If two turns fail around the same time, Ravi MUST mark the credential id or fingerprint that actually failed, not whichever slot happens to be active when the failure handler runs.

## Selection

Before a provider attempt starts, the runtime host MUST call a credential resolver with:

- runtime provider id
- upstream provider id when known
- model selector
- agent id
- session key/name
- task profile and task id when present
- requested effort/thinking
- current timestamp

The resolver MUST:

- prefer an explicit attempt/session/task credential binding over all implicit discovery paths;
- filter disabled, invalid, exhausted, or cooldown credentials unless an explicit force option is used;
- filter by runtime provider, upstream provider, model allow/deny lists, agent allow lists, and task profile allow lists;
- prefer higher priority, then lower active concurrency, then older `lastUsedAt`, then deterministic id order;
- atomically reserve a slot for the attempt to avoid every concurrent turn choosing the same credential after a limit event;
- resolve secret bindings into an in-memory attempt binding;
- return a redacted credential attempt binding with `credentialId`, `label`, `fingerprint`, `resolvedEnv`, `authProfileRef`, `sensitiveEnvKeys`, `remoteForwardEnvKeys`, `authMethod`, and `sessionCompatibilityKey`.

`resolvedEnv` MUST NOT be persisted, logged, traced, or emitted. It is provider-facing attempt state only.

The resolver MAY implement weighted round-robin after priority filtering. It MUST be deterministic enough for tests and incident review.

If no credential is configured for a provider, Ravi MUST keep current behavior and use the process/provider default auth path. Fallback becomes active only when a pool exists or an agent/session explicitly opts into credential management.

Implicit process env fallback MUST be compatibility behavior, not pool behavior. Once a managed pool exists for a provider scope, env/profile fallback is eligible only if it is represented as a managed read-only credential slot or the pool policy explicitly allows legacy fallback. This prevents an untracked `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or provider profile from overriding the credential selected by Ravi.

Provider-native discovered credentials MAY be selected only when the runtime provider is explicitly selected or the pool policy explicitly includes that provider. Cross-provider auto-discovery MUST NOT pick an installed tool's credential just because it exists on disk.

The resolver SHOULD support these pool strategies after filtering: `fill_first`, `round_robin`, `random`, and `least_used`. The first implementation MAY ship only `fill_first` and `least_used`, but the persisted policy shape must leave room for the others.

## Refresh And Rotation

Ravi MUST try recovery inside the selected runtime/upstream provider before crossing provider boundaries:

1. Use the selected credential for the first attempt.
2. If the failure is auth-related and the credential has a refresh hook, attempt provider-specific refresh for that credential.
3. If refresh succeeds, retry the same provider with the refreshed credential and a new attempt boundary.
4. If refresh fails terminally, mark that credential `needs_reauth` or `invalid`.
5. If the failure is retryable by credential, rotate to the next eligible credential in the same provider pool.
6. Only after same-provider candidates are exhausted should Ravi evaluate a configured cross-provider fallback chain.

Refresh hooks MUST be provider-local and explicit. Claude Code OAuth, Codex auth profiles, API-key providers, and Pi upstream providers do not share one refresh algorithm. A provider hook may read or update provider-native auth storage only when that storage is the selected credential's source of truth or the credential explicitly allows managed sync.

The generic refresh layer MUST run before pool selection. It MAY recover expired `cooldown` or reset-window `exhausted` credentials without a provider hook by clearing health after the provider reset window has elapsed. It MUST return `unsupported` for credentials that require provider-specific refresh when no refresh hook is registered.

After generic refresh, `refreshForRuntimeStart` MUST skip native checks when any credential can bind. Otherwise it MAY check at most one matching enabled native Codex profile per start or recheck, only on an `unsupported` result following an authentication refusal. A regular, nonempty `auth.json` newer than the refusal is a hint only. Symlinks do not qualify. A late refusal from an old turn can postdate a renewed login. An equal or earlier file timestamp keeps automatic recovery blocked until a newer login is available.

The check MUST use MCP isolation and only `PATH`, `HOME` and `CODEX_HOME` in its environment. It MUST NOT start a thread or turn or request token refresh. A network requiring inherited proxy or custom CA settings may therefore keep the profile blocked. On POSIX the check MUST own a separate process group and terminate it on completion, including timeout.

The profile identifies the current ChatGPT login. Recovery does not pin it to the previous account ID. Require usable windows and `ordinaryUsageAllowed === true` from `account/rateLimits/read` (minimum verified CLI version for this check is 0.179.0). This capability is required even when percentages look available. Missing, null or ambiguous evidence MUST keep the profile blocked. The check MUST be bounded (8 s for the account protocol), shared per credential and revision, and rate limited across processes (five minutes for a failed read, at least 30 seconds for a different revision, both from claim acquisition). Do not persist login contents or provider replies.

After acquiring the write lock and before clearing the failure, recheck the file revision, claim, enabled credential, failure generation and quota window. A late success or usage report MUST NOT replace a rejected native login. For Codex provider profiles, a confirmed active window MUST survive a concurrent authentication refusal. Overlapping account limits MUST keep the longest deadline and its provider reset together, regardless of arrival order. A shorter report cannot shorten the health deadline. A limit arriving during verification invalidates a positive result while that limit is active.

Generic expiry MUST revalidate the enabled credential, failure generation and all deadlines in the write transaction. A stale read MUST NOT clear a newer refusal or an active account window. An explicit operator reset remains separate.

When a retryable credential failure happens before any unsafe side effect is committed, Ravi SHOULD stash the materialized turn input, refresh or recover the failed slot when possible, close the current runtime process, and restart the same session so pool selection can choose the refreshed credential or the next eligible same-provider credential. This retry path MUST NOT emit a user-visible intermediate provider error before the replay attempt.

### Empty Pool At Start

When a start finds no usable credential in a managed pool, the session MUST NOT drop what it was carrying. The launcher MUST keep the start's own queue (the launch prompt, unless the start was rebuilt from held messages, and every message that arrived while it was starting, in order) after the session's held messages, and MUST hold the session until a credential is usable for the same selection (runtime provider, upstream, model, agent), for at most `RETAINED_REQUEST_TTL_MS` (4 h) per message. Automation turns (cron, trigger, heartbeat, follow-up, observer, MCP call) MUST NOT be held for a later replay; they report their own failure, the same rule a daemon restart applies.

The hold MUST recheck the pool using the same pre-selection refresh a start runs (local except for the bounded native login preflight above) on a fixed cadence, and MUST resume the held session from its held messages as soon as the pool has an eligible candidate. For Codex, normalize the upstream as on start and require a usable binding before releasing the hold. Recovery MUST NOT depend on a daemon or runner restart: the pool is read on every start, so a credential that is added, enabled or whose usage window ended is enough. A hold MUST end when nothing is held any more or another start owns the session (checked again after the pool read, right before resuming); that start holds again if it also finds the pool empty. The resume MUST go through normal runtime admission: a full runtime pool refuses it and the hold keeps waiting, it never starts above the pool limit. A recheck whose first step, moving held inputs to their own sessions' current names, fails MUST keep the wait and schedule the next recheck.

A held message is worth running for 4 h, the same deadline as a start refused for lack of capacity (`RETAINED_REQUEST_TTL_MS`, shared). The deadline counts from when the message was first queued; a new wait, a daemon restart or update and a task barrier never reset it. Only a restart admission that confirmed the message short of its deadline lets that message's own immediate start finish, for at most five minutes (`daemon/restart/crash-recovery`). Every recheck MUST drop the held messages past that deadline before asking the pool, without running them, emit `dispatch.resume_expired` and tell each chat and thread at most once per recheck with the receipt (only a person is told, never automation). Record every expiry, including siblings removed after an asynchronous notice. A failed notice leaves the next expired message eligible to notify that destination. After an asynchronous positive check and after each expiry notification, verify expiry, selection and ownership again before releasing the queue once. Newer messages keep waiting; the hold ends when none is left.

The launcher MUST consider the original inputs in both the pending queue and the stash, including on a reconstructed start. Each conversation gets its own reservation without consuming, moving or reordering the inputs. A held request MUST tell its originating conversation that the message is queued for at most the retention deadline, with the outage kind and an estimate when available. A reset is an estimate, never a guarantee of service or replay. A request not held MUST NOT claim to be queued. The recheck scheduler owns only recovery. Failure notices follow the conversation incident rule in `runtime`, including when more messages arrive during the same outage.

`ravi doctor` MUST report each provider pool with no usable credential as a failure, with the labels, the reason of each and the first reset time (`runtime.credential_pools`). A credential refused only for its allowlists counts as usable there (the probe has no agent or model), and a pool whose usage windows all ended is a warning that it recovers on the next start, not a failure.

Incident (01/12/2026): both Claude OAuth credentials hit the weekly limit at 14:14Z; every Claude session failed to start with "no model credential is available" and nothing tried again. A third credential was added at 14:43Z, but the held messages only ran after the daemon restarted at 14:50Z (~36 min down).

OAuth refresh operations MUST be protected by a lock at the credential/profile boundary because refresh tokens may be single-use. If a concurrent process refreshes first and the external store now contains fresher tokens, Ravi SHOULD adopt the fresher state instead of retrying with the stale refresh token.

A refresh failure MUST NOT reseed the same dead token into the pool. The slot must carry `lastErrorCode`, `lastErrorReason`, `lastErrorMessageRedacted`, and a terminal or cooldown status so later attempts skip it until recovery.

The failed credential MUST be identified by the attempt binding's credential id, redacted fingerprint, or provider-reported key hint. Ravi MUST NOT mark "current credential" after the fact without proving it is the same slot that produced the failure.

## Limit Pressure

Ravi SHOULD classify near-limit signals before a hard failure when provider headers or events expose remaining quota. The classifier should preserve provider limiter dimensions such as requests, tokens, input tokens, output tokens, daily quota, monthly spend, or upstream-specific windows.

When a credential is near a configured threshold, Ravi MAY rotate the next attempt to another eligible same-provider credential without marking the current credential invalid. If provider reset data exists, Ravi SHOULD set a soft cooldown or `resetAt` so the credential can re-enter the pool automatically. This is a pool health decision, not a cross-provider fallback decision.

Near-limit signals that are not hard failures SHOULD be recorded as soft cooldown/pressure, not as authentication or quota failure. Hard 429/402/401 failures still use failure classification and health transitions.

Near-limit rotation MUST still respect session compatibility. If changing credentials would make provider session resume unsafe, the runtime must either start a fresh provider attempt/session or keep the current credential until the active turn ends.

## Provider Session Continuity

Provider session ids, runtime session params, thread ids, and fork/resume state MUST be scoped to the credential that created them.

When a managed credential is selected, Ravi MUST persist redacted credential continuity metadata alongside provider session state:

- `runtimeProvider`
- `credentialId`
- `credentialFingerprint`
- `sessionCompatibilityKey`
- `authMethod`
- `upstreamProvider`
- `model`
- timestamp of last successful turn

The persisted shape is `runtimeSessionParams.runtimeCredential`. It MUST contain only redacted/non-secret metadata. `resolvedEnv`, source secret refs, raw API keys, OAuth tokens, and provider profile contents MUST NOT be stored there.

`authMethod` and `sessionCompatibilityKey` MAY be persisted operator metadata or derived by provider-local credential binding code. When derived, the derivation MUST be deterministic from non-secret metadata such as credential id, auth profile ref, target provider, or an operator-defined account id.

`sessionCompatibilityKey` MUST be stable for a provider account/profile boundary but MUST NOT reveal the secret. Good examples include a hash of the credential id plus auth profile ref, a Codex profile id, or an operator-defined account id. Raw API keys, OAuth tokens, and auth file contents MUST NOT be stored in runtime session params.

Ravi MUST resume or fork a provider session only when the stored runtime provider and selected credential session compatibility metadata match. If fallback selects a different credential, the next attempt MUST start without `resume`, `resumeSession`, or `forkSession` unless that provider explicitly declares sessions are account-independent for the selected auth method.

This is required because Claude Code, Codex, and upstream model providers may bind thread/session ids to the authenticated account. Retrying a turn on another credential while reusing the previous provider session can fail, leak state across accounts, or corrupt local session continuity.

## Environment Injection

Credential injection MUST happen in the generic runtime request-building layer, after runtime/model resolution and before the provider starts the native process/query.

Provider bootstrap env and credential env MUST be merged explicitly:

1. sanitized process env
2. provider bootstrap env
3. credential env
4. Ravi runtime env

Credential env wins over provider bootstrap defaults. Ravi runtime env wins only for `RAVI_*` context variables and MUST NOT be used for provider API secrets.

Providers MUST NOT hardcode provider ids in the host. Provider-specific env mapping belongs in a credential binding registry or provider-local adapter code.

Every credential binding that touches env MUST identify both the source secret name and the provider-facing target env name as sensitive. Runtime env sanitization, bash/tool hooks, trace redaction, provider raw summaries, and remote spawn forwarding MUST use the static sensitive key set plus the selected credential's dynamic sensitive env keys. Examples such as `CLAUDE_CODE_OAUTH_TOKEN_1`, `ANTHROPIC_API_KEY_1`, `OPENAI_API_KEY_WORK`, `OPENAI_API_KEY`, or provider-specific `env_key` values MUST be treated as secrets even though they are not in Ravi's static sanitizer list.

For providers without Ravi-hosted tool hooks, credential env MUST NOT be injected unless the provider has a separate model-secret channel that cannot be observed by tools. Removing known secret keys after env merge is safer than passing secrets into a process that owns unrestricted tool execution.

Credential env mapping MUST distinguish source secret storage from provider-facing destination. For example, a CLI input such as `--secret-env CLAUDE_CODE_OAUTH_TOKEN_1 --target-env CLAUDE_CODE_OAUTH_TOKEN` means Ravi reads the secret from `env:CLAUDE_CODE_OAUTH_TOKEN_1`, then injects it into the provider attempt as `CLAUDE_CODE_OAUTH_TOKEN`. The source env name and target env name are allowed to differ. Provider examples MAY infer the target env from `--auth-method`, but the stored secret binding MUST still make the mapping explicit. Repeated source/target pairs MUST be supported for composite credentials.

### Claude

Claude credential slots MAY map to:

- `CLAUDE_CODE_OAUTH_TOKEN`
- `ANTHROPIC_API_KEY`
- `ANTHROPIC_AUTH_TOKEN`
- cloud-provider credentials for Bedrock, Vertex, or Foundry
- an `apiKeyHelper` profile

For runtime provider `claude`, Ravi SHOULD prefer `CLAUDE_CODE_OAUTH_TOKEN` slots by default because Claude Code usage in Ravi is primarily subscription/OAuth-based. `ANTHROPIC_API_KEY` slots MUST be opt-in, lower default priority, or scoped to agents/models that explicitly require direct Anthropic API key behavior. `runtime providers claude configure` creates an API-key slot with priority -10, below the default 0 of an OAuth slot: when both are usable for the agent, the OAuth slot is selected, whatever the order they were configured in.

Claude managed credential binding MUST be auth-method exclusive. When selecting an OAuth slot, Ravi MUST remove conflicting Claude auth env such as `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the provider env unless the credential binding explicitly declares a multi-auth method. When selecting an API-key/token/cloud slot, Ravi MUST similarly avoid carrying a process-level `CLAUDE_CODE_OAUTH_TOKEN` unless that method is intentional. This prevents the sanitized process env from accidentally overriding the selected credential.

Ravi MUST record the selected Claude auth method in redacted attempt metadata.

Claude remote execution MUST be credential-aware. SSH/NATS remote spawn boundaries MUST forward only the selected credential binding's allowed `remoteForwardEnvKeys`. A selected credential with a `ravi-secret` binding not marked `remoteForward` is refused at the start of a turn whose provider runs on another host (`agent.remote`, SSH or a NATS worker), before anything is sent, and its reserved attempt is released: the key never leaves this host and the remote host's own login is not used silently. Env-bound slots keep the remote spawn's own forwarding list (known gap: it does not read `remoteForwardEnvKeys` yet). If a selected Claude credential uses `ANTHROPIC_AUTH_TOKEN`, cloud-provider credentials, or `apiKeyHelper`, the remote spawn implementation MUST either support that auth method explicitly or mark the credential ineligible for remote agents.

### Codex

Codex credential slots have two separate shapes:

- **Codex account profile**: `CODEX_HOME` or OS credential profile containing Codex login/auth cache.
- **API/custom provider env**: an env var such as `OPENAI_API_KEY` used by Codex or a Codex custom model provider.

When Codex credentials alter process env or `CODEX_HOME`, the app-server transport MUST respawn before the next attempt. The env signature MUST include selected credential env keys and auth profile refs, but shell tool env allowlists MUST continue excluding provider secret variables unless explicitly required by a provider integration.

Codex provider session continuity MUST include the selected account profile or credential session compatibility key. Ravi MUST NOT resume a Codex thread created under one `CODEX_HOME` or account profile after selecting another profile.

### Pi

Pi credential slots MUST match both Ravi runtime provider `pi` and the Pi upstream provider selected from `provider/model` or default provider env.

Pi currently receives provider env in the same subprocess that owns provider-native tools. Before enabling secret injection for Pi, Ravi MUST verify that provider API secrets are not exposed to tool commands, logs, or session artifacts. If Pi cannot separate model-provider secrets from tool execution env, Ravi MUST prefer provider profile/helper references or disable automatic Pi secret injection for unrestricted tool sessions.

## Failure Classification

Providers MUST normalize native failures into a canonical credential signal when possible:

```ts
interface RuntimeCredentialFailureSignal {
  kind:
    | "rate_limited"
    | "quota_exhausted"
    | "billing_blocked"
    | "auth_invalid"
    | "permission_denied"
    | "provider_overloaded"
    | "network_transient"
    | "context_limit"
    | "invalid_request"
    | "unknown";
  confidence: "high" | "medium" | "low";
  runtimeProvider: string;
  upstreamProvider?: string;
  model?: string;
  credentialId?: string;
  httpStatus?: number;
  providerCode?: string;
  providerType?: string;
  message?: string;
  retryAfterMs?: number;
  resetAt?: number;
  requestId?: string;
  rawHeaders?: Record<string, string>;
  scope?: "credential" | "account" | "project" | "organization" | "model" | "provider" | "request" | "unknown";
  retryableByCredential?: boolean;
  source: "http" | "sdk-error" | "cli-event" | "stderr" | "rpc-error" | "heuristic";
}
```

Classifiers MUST prefer structured provider data over string matching. Heuristics over stderr or free-form messages MUST set `confidence` to `low` or `medium` unless the provider has a stable documented message.

## Provider Detection Matrix

### OpenAI

Treat these as credential/provider limit signals:

- HTTP `429` or SDK `RateLimitError` -> `rate_limited`.
- Error text/code indicating current quota, credits, or monthly spend exceeded -> `quota_exhausted` or `billing_blocked`.
- HTTP `401` or SDK authentication error -> `auth_invalid`.
- HTTP `403` or permission denied -> `permission_denied`; retry only when structured data proves the denial is credential/account-specific.
- HTTP `500`/`503` -> `provider_overloaded` or `network_transient`, not credential exhaustion.

When available, capture `x-ratelimit-limit-requests`, `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-requests`, `x-ratelimit-reset-tokens`, `x-request-id`, and `Retry-After`.

### Anthropic and Claude Code

Treat these as credential/provider limit signals:

- HTTP `429` with error type `rate_limit_error` -> `rate_limited`.
- HTTP `402` with `billing_error` -> `billing_blocked`.
- HTTP `401` with `authentication_error` -> `auth_invalid`.
- HTTP `403` with `permission_error` -> `permission_denied`.
- HTTP `529` with `overloaded_error` -> `provider_overloaded`, not credential exhaustion.

Capture `retry-after`, `request-id`, `anthropic-ratelimit-requests-*`, `anthropic-ratelimit-tokens-*`, `anthropic-ratelimit-input-tokens-*`, and `anthropic-ratelimit-output-tokens-*` headers when the SDK or CLI exposes them.

Claude Code CLI/SDK may surface subscription or OAuth usage limits as result errors or exceptions rather than raw HTTP. The adapter MUST preserve enough native error detail to classify those cases without leaking credentials.

Claude's explicit `You've hit your weekly limit` error identifies exhausted account quota, even when wrapped in SDK `rate_limit` or HTTP 429. It MUST be classified as `quota_exhausted` before transient capacity handling, retaining structured reset/retry headers and the existing exhausted-credential cooldown policy. A generic weekly-limit mention without that native failure signature MUST NOT imply exhaustion.

### Google Gemini and Vertex AI

Treat these as credential/provider limit signals:

- HTTP/gRPC `429 RESOURCE_EXHAUSTED` -> `rate_limited` when it represents quota or project capacity, with `confidence` based on structured quota details.
- `google.rpc.QuotaFailure` details -> `quota_exhausted` or `rate_limited` depending on whether reset/retry data exists.
- `RetryInfo` details or `Retry-After` -> cooldown.
- HTTP/gRPC `503 UNAVAILABLE` -> `provider_overloaded` or `network_transient`.

For Vertex AI pay-as-you-go, some `429` responses mean shared capacity is unavailable rather than a specific key being exhausted. Ravi MUST avoid marking a credential `exhausted` unless structured details identify a quota, project, account, or key-specific limit.

### OpenRouter

Treat these as credential/provider limit signals:

- HTTP `401` -> `auth_invalid`.
- HTTP `402` -> `billing_blocked` or `quota_exhausted` due to insufficient credits.
- HTTP `429` -> `rate_limited`.
- HTTP `503` with `Retry-After` -> `provider_overloaded`.

Capture `Retry-After` when present.

### Groq

Treat HTTP `429` as `rate_limited` and capture:

- `retry-after`
- `x-ratelimit-limit-requests`
- `x-ratelimit-limit-tokens`
- `x-ratelimit-remaining-requests`
- `x-ratelimit-remaining-tokens`
- `x-ratelimit-reset-requests`
- `x-ratelimit-reset-tokens`

Groq headers use different limiter semantics than OpenAI: requests headers can refer to RPD while token headers refer to TPM. Ravi MUST store the raw limiter dimension instead of assuming one universal period.

### Codex

Codex fallback MUST distinguish:

- app-server process/account profile failures;
- OpenAI API key failures;
- custom model provider failures.

The adapter MUST preserve `turn.failed`, app-server error events, JSON-RPC errors, stderr, model provider, model, thread id, and request/turn ids in a redacted failure payload.

Automatic Codex credential rotation is allowed only when the classifier has at least `medium` confidence that the failure is auth, quota, billing, or rate-limit related. Unknown app-server errors MUST NOT trigger account rotation.

### Pi

Pi fallback MUST use upstream provider data from Pi events or RPC responses. The Pi adapter MUST preserve, when available:

- upstream provider id
- model id
- API surface
- HTTP status
- provider error type/code
- provider message
- retry headers
- request id

If Pi only returns `stopReason=error` plus free-form `errorMessage`, Ravi MAY classify by heuristic, but MUST mark confidence low and SHOULD surface a spec gap for Pi RPC error envelopes.

## Retry Policy

Automatic fallback MUST be safe by default.

Automatic fallback MUST be orchestrated before a provider failure becomes a user-visible terminal response. The attempt orchestrator MUST own the current Ravi turn, selected credential binding, attempt number, and retry decision.

Because `RuntimeStartRequest.prompt` is an async generator, the implementation MUST materialize the current pending `RuntimePromptMessage` into an immutable, replayable attempt input before starting a managed credential attempt. Retrying MUST replay that in-memory attempt input, not read another message from the live generator, and MUST NOT append another durable user message.

Each credential retry MUST start a fresh provider attempt boundary with a new selected credential. If the provider session handle cannot safely swap credentials, the old handle MUST be closed and a new handle started. Resume/fork state MUST be recalculated through the provider session continuity rules above.

The runtime host MAY retry the same user turn with another credential only when:

- the failure classifier kind is `rate_limited`, `quota_exhausted`, `billing_blocked`, `auth_invalid`, or `permission_denied`;
- the classifier has `retryableByCredential !== false`;
- the classifier scope is `credential`, `account`, `project`, `organization`, or `unknown` with at least medium confidence;
- another eligible credential exists;
- the turn has not emitted a host-observed `tool.started` event;
- the session was not explicitly interrupted by the user;
- max attempts for the turn have not been reached;
- the new credential is not already in cooldown or invalid state.

The runtime host MUST NOT automatically re-run a turn after any provider tool started unless a future idempotency contract proves tool side effects are safe to replay.

Provider overload and network transient failures SHOULD use normal retry/backoff policy, not credential exhaustion marking, unless provider data proves the credential/account is the constrained resource.

### Account windows on live sessions

A Claude subscription rejection for the five-hour or weekly window is an account quota failure. The recognized weekly rejection codes are `seven_day`, `seven_day_opus` and `seven_day_sonnet`. Usage statistics and unrecognized suffixes alone are insufficient. The host MUST distinguish it from shared capacity and ordinary HTTP throttling. A time in arbitrary prose, a healthy badge on another account or an incompatible session key alone grants no retry. A failed selection cannot fall through to process credentials during recovery.

- The credential store records the observed account window separately from its own recheck time. A late success from an overlapping handle MUST NOT release the slot early. A window may retire an idle handle, never preempt an active turn, approval or process-bound work.
- A managed local attempt can restart only after its failed terminal is durable and the host can prove the input stayed unchanged with no tool start or materialized output. Preserve the current input cohort and the original actor, destination, approval source and queued successors. A receipt of uncertain execution grants no replay.
- Re-enter normal admission and selection. Only a healthy slot allowed by the same provider, upstream, model and work policy can serve the replacement. Never bypass profile isolation, authorization, explicit provider configuration or broker leases. Start a fresh provider session without resume or fork and use the existing bounded history recovery with its reset and visibility rules.
- Scope the outage to the Ravi session, agent, provider and model. Claim one switch notice per generation for an eligible original conversation on replacement start. Use the existing credential wait and expiry deadline when selection fails. An observed failed child turn held for credentials uses its existing parent attention delivery and authority. Include the earliest known permitted provider reset in UTC, otherwise say the time is unknown. Do not repeat a failed-turn outcome for a held turn. A successful turn ends the episode. Rechecks do not extend the four-hour retention of the original request.
- Automatic reviewer admission, its pre-first-turn hold, owner pause, request validation, head check and expiration remain governed by sessions/handoffs. An outage cannot choose a replacement reviewer.

#### Evidence, ownership and notification boundaries

- Require high-confidence account or credential evidence. A rate limit needs an explicit reset to open a window. Quota exhaustion can use an internal recheck with unknown public time. Treat resets beyond the 32-day parsing horizon as unknown. Apply this rule to both held and terminal outage messages.
- Explicit shared capacity takes precedence over mixed quota wording. A provider-wide rate limit records its retry deadline on provider health and leaves a healthy slot eligible. It MUST preserve an existing individual cooldown deadline even without an account window. Preserve existing overload and network retry behavior. Operator health reset clears account evidence.
- Before normal live queueing and again after routing, verify a matching session and agent, provider, managed non-broker slot and active window. Require an idle handle (not serving, no process-bound background work, no start reservation, no debounce, no stash) without an abort, open approval, pending turn IDs or a crash recovery attempt. Revalidate the window transactionally before retirement. Queue normally if a guard changes. During an active account window, a later idle-gap check must also preserve any abort, pending turn IDs, crash recovery, tool result, process-bound work or approval on the handle. A live voice call that holds the session against pool reclaim and the idle TTL does not make the handle ineligible: a rejected account is still retired for the next turn (`credential-wait-dispatcher.test.ts`, case `held on a call`).
- Each distinct session, agent, provider and model has its own generation and deadline. Capture the active model at failure, including a change after launch. Skip persisted native identifiers during recovery. Ordinary starts retain their previous persistence rules. Never mix a successor into a retained cohort's restart envelope.
- Address the switch to the original human only while the installed replacement is live. Suppress it on sentinel starts and internal work. Reserve account details for a private operator. While a failed child is between rejection and a confirmed hold, defer generic attention for at most the existing abort grace without consuming its claim. Once held, retain the original parent authority and delivery receipt.

### Transient capacity within one logical turn

- Capacity retry MUST require structured HTTP `429`/`503`/`529` or an allowlisted provider capacity/rate-limit code. Quota, billing, authentication, ordinary `400`, assistant text and tool result bodies MUST NOT activate this path. A legacy native capacity sentence MAY be normalized only by its provider adapter at a real error-envelope boundary using an exact signature.
- Native error normalization MUST retain status, code/type, retry headers and compatible provider session state through `turn.failed`, including JSON-RPC rejection and failure of the first turn.
- The host MUST use the existing current-turn input replay lane and preserve actor, input ordering, logical channel binding and provider session. It MUST NOT consume a queued successor as retry input or write a duplicate user message.
- Retry MUST require existing replay authority or affirmative provider proof of a pre-execution rejection, and MUST remain fenced by tools, materialized output, changed input, interruption and durable ownership. Sparse event streams and omitted terminal items are not proof. Codex terminal readback MUST establish a full item list containing no execution/output items (empty or only the original matching user input) for the matching failed turn before granting pre-execution proof.
- A transient capacity retry MUST use exponential equal jitter (base 1 second, cap 8 seconds), at most three retries, and at most 30 seconds elapsed from the first failure before scheduling another attempt. Provider execution duration counts toward this budget. `Retry-After` is a floor; when it cannot fit, the host MUST stop rather than shorten it.
- Retry state MUST remain attached to the failed turn input across any runtime restart. Capacity handling MUST precede credential rotation so a different path cannot reset the budget. Model-broker authorization remains mandatory.
- A graceful-restart snapshot taken during capacity backoff MUST retain only the explicitly authorized retry cohort as pending-only work. The spent count, first-failure time and absolute Retry-After/backoff deadline MUST survive serialization. Resume MUST consume the remaining delay without incrementing or resetting the budget and MUST enforce expiry before provider handoff. A generic terminal attempt without a scheduling checkpoint remains consumed.
- Waiting MUST be cancellable by explicit abort and MUST not lose or borrow the authority of queued successors.
- Exhaustion MUST terminalize with `provider_capacity_exhausted`, retain compatible provider session state, and disclose model saturation in the channel. A turn with prior effects MUST stop with a distinct replay-unsafe reason and preserve completed work. Intermediate capacity failures MUST NOT emit terminal channel errors.

Default limits:

- `maxCredentialAttemptsPerTurn`: 3
- `maxCredentialAttemptsPerPool`: number of eligible enabled credentials
- `defaultRateLimitCooldownMs`: from `Retry-After` or reset header when present, otherwise 60 seconds
- `quotaExhaustedCooldownMs`: operator configured, default until next day boundary or manual reset
- `authInvalidCooldownMs`: no automatic retry for same credential until manual re-enable or successful preflight
- `providerUnhealthyCooldownMs`: from provider retry/reset data when present, otherwise 60 seconds for transient overload and operator-configured duration for billing/project failures

Retry attempts MUST NOT duplicate durable user messages. They are trace attempts for one Ravi turn, not new chat messages.

## Cross-Provider Fallback

Cross-provider fallback MUST be explicit policy. A provider pool may define a `fallbackChain` of runtime/upstream/model targets, but Ravi MUST NOT infer a global chain from installed credentials alone.

For automatic mode, Ravi MAY evaluate a default provider chain only when the agent/session has opted into automatic cross-provider fallback. For explicit provider mode, Ravi MAY use only the configured fallback chain for that provider/task, and MAY fall back to the agent's main runtime model only when that policy says so.

Ravi MUST skip provider targets that are in `runtime_provider_health` cooldown. Provider-level `billing_blocked`, `quota_exhausted`, shared capacity exhaustion, or repeated overload should prevent repeated doomed RTTs during the cooldown window, without disabling individual credentials unless provider data identifies the credential/account as the failing resource.

Ravi MUST NOT cross-provider fallback for `invalid_request`, `context_limit`, safety refusal, unsupported tool schema, or other request-shape errors unless a future policy explicitly says a different provider can satisfy the same request shape.

## Health State Transitions

- Success moves a credential toward `healthy`, clears transient failure counters, and records last success.
- `rate_limited` sets `cooldown` until `retryAfterMs` or `resetAt`.
- Automatic expiry recovery MUST wait until all present credential and health deadlines have elapsed. A shorter cooldown does not cancel a later reset or an active account window. Recheck the same state under the write lock before changing health.
- `quota_exhausted` sets `exhausted` or long cooldown depending on provider details.
- `billing_blocked` sets `exhausted` until operator action.
- `auth_invalid` sets `invalid` until operator action or successful preflight.
- `permission_denied` sets `invalid` for the specific credential/model/scope only when provider data proves the denial is tied to that credential. Request, safety, region, or provider-policy permission failures MUST NOT disable the credential globally.
- `provider_overloaded`, `network_transient`, `context_limit`, `invalid_request`, and `unknown` MUST NOT mark the credential exhausted.

Health updates MUST be atomic and traceable. Manual overrides MUST record actor, reason, and timestamp.

## Observability

Ravi MUST emit and trace credential fallback events with redacted metadata:

- `runtime.credential.selected`
- `runtime.credential.failure_classified`
- `runtime.credential.cooldown_started`
- `runtime.credential.refreshed`
- `runtime.credential.refresh_failed`
- `runtime.credential.rotated`
- `runtime.credential.retry_scheduled`
- `runtime.credential.exhausted`
- `runtime.credential.recovered`
- `runtime.credential.pool_empty`
- `runtime.provider.unhealthy`
- `runtime.provider.fallback_attempted`

Event payloads MUST include credential id, label, fingerprint, provider, upstream provider, model, attempt number, classifier kind, confidence, cooldown/reset timestamps, and request id when available. Event payloads MUST NOT include raw secret values.

`turn.failed` user-facing messages SHOULD summarize provider availability without exposing internal credential labels unless the caller has admin permissions.

## CLI Surface

Ravi SHOULD expose provider credential management under `ravi runtime credentials` to avoid colliding with `ravi context credentials`.

Minimum commands:

- `ravi runtime credentials list`
- `ravi runtime credentials add`
- `ravi runtime credentials disable`
- `ravi runtime credentials enable`
- `ravi runtime credentials remove`
- `ravi runtime credentials status`
- `ravi runtime credentials test`
- `ravi runtime credentials reset-health`
- `ravi runtime credentials usage` (account usage as the provider reports it; contract in `cli/runtime-credentials`)

Recommended add examples:

```bash
ravi runtime credentials add --provider claude --upstream anthropic --label claude-oauth-1 --auth-method claude-oauth --secret-env CLAUDE_CODE_OAUTH_TOKEN_1 --target-env CLAUDE_CODE_OAUTH_TOKEN
ravi runtime credentials add --provider pi --upstream openai --label openai-2 --secret-env OPENAI_API_KEY_2 --target-env OPENAI_API_KEY --models openai/gpt-5.5
ravi runtime credentials add --provider claude --upstream bedrock --label bedrock-prod --secret-env AWS_ACCESS_KEY_ID_RAVI --target-env AWS_ACCESS_KEY_ID --secret-env AWS_SECRET_ACCESS_KEY_RAVI --target-env AWS_SECRET_ACCESS_KEY --secret-env AWS_SESSION_TOKEN_RAVI --target-env AWS_SESSION_TOKEN
ravi runtime credentials add --provider codex --label codex-profile-2 --auth-profile ~/.codex-profiles/profile-2
```

For env-backed secrets, each `--secret-env` MUST pair with one `--target-env`. The CLI MUST reject unmatched, duplicated, or order-ambiguous pairs. Each pair creates one `targetKind: "env"` secret binding. Non-env-backed credentials SHOULD use provider-specific flags such as `--auth-profile` or an explicit structured binding flag rather than overloading env syntax.

JSON output MUST redact secrets and include enough health data for automation.

## Security

- Secrets MUST never be written to traces, logs, events, cost rows, session params, task artifacts, or provider raw summaries.
- Credential fingerprints MUST be irreversible hashes over stable non-secret metadata or secret digests computed without revealing the value.
- Provider secret env MUST NOT be inherited by shell tools unless a provider requires it and the agent has explicit unrestricted access.
- Codex shell env allowlists MUST keep provider secret env names out of model-run shell tools by default.
- Bash/tool sanitizers MUST include dynamic `sensitiveEnvKeys` from the selected credential binding in addition to the built-in sanitizer list.
- Legacy provider event topics MUST receive redacted/summarized provider payloads only. Raw failure payloads that may contain headers, env, command args, or auth diagnostics MUST be redacted before any `safeEmit`.
- Pi secret injection MUST not be enabled for unrestricted provider-native tool execution until the env/tool leakage risk is resolved.
- Operators MUST be able to disable a credential immediately.
- Failed auth/permission attempts MUST avoid tight retry loops.
- Management commands MUST require admin/runtime credentials permissions.

## Implementation Plan

1. Add canonical types for credential bindings, pool policy, failure signals, classifier results, health transitions, session compatibility, dynamic sensitive env keys, provider health, and redacted trace payloads.
2. Add provider failure classifiers with fixture tests for OpenAI, Anthropic, Google/Vertex, OpenRouter, Groq, Codex app-server, and Pi RPC.
3. Add SQLite metadata tables and CLI management commands under `ravi runtime credentials`.
4. Add credential secret binding resolution, env/profile injection, provider-native discovery/import, and dynamic secret sanitizer inputs into `buildRuntimeStartRequest`.
5. Add same-provider refresh/rotation orchestration before cross-provider fallback.
6. Add provider session continuity checks before `resume`, `resumeSession`, or `forkSession`.
7. Extend provider adapters to attach selected credential metadata to events and expose structured failure signals.
8. Add safe credential attempt orchestration before user-visible terminal failure emission, with no automatic replay after tool start.
9. Add Claude remote-spawn credential forwarding rules and Codex app-server respawn rules.
10. Add status/preflight checks and operational runbook.

## Validation

- Classifier fixtures MUST cover each provider detection matrix entry.
- Provider adapter tests MUST prove selected credential ids are traced but secret values are absent.
- Storage tests MUST prove `runtime_credentials` and secret-binding rows never contain resolved provider env values.
- Host retry tests MUST prove fallback retries before tools and refuses replay after `tool.started`.
- Host retry tests MUST prove retry uses a materialized attempt input and does not consume another live prompt generator item.
- Session continuity tests MUST prove Ravi refuses to resume/fork provider sessions when the selected credential compatibility key differs.
- Codex tests MUST prove app-server respawns when the selected credential profile/env changes.
- Claude remote-spawn tests MUST prove only selected `remoteForwardEnvKeys` are forwarded and unsupported auth methods are rejected for remote agents.
- Pi tests MUST prove upstream provider/model metadata is preserved in failure classification.
- Dynamic sanitizer tests MUST prove provider secret env names not present in the built-in sanitizer list are removed from shell/tool env and redacted from events/traces.
- Pool tests MUST prove same-provider refresh/rotation happens before cross-provider fallback.
- Provider health tests MUST prove unhealthy provider cooldown skips provider attempts without disabling individual credentials.
- CLI tests MUST prove JSON redaction and admin-only mutation behavior.

## Known Failure Modes

- Treating every 429 as key exhaustion when it is provider shared capacity.
- Retrying after a tool side effect and duplicating writes or external sends.
- Passing provider API keys into shell/tool env.
- Marking a credential invalid because a model is unavailable in one project or region.
- Rotating Codex account profiles without restarting the app-server.
- Resuming or forking a provider session created by a different credential/account.
- Losing the original user prompt or writing duplicate chat messages during fallback retry.
- Retrying by reading the next prompt from the live async generator instead of replaying the failed attempt input.
- Hiding credential exhaustion behind generic `turn.failed`, making operators unable to fix pools.
- String-matching localized or provider-changed error messages without confidence metadata.
- Marking the wrong slot because failure handling looks at the pool's current selection instead of the attempt binding.
- Letting implicit process env override a managed credential slot.
- Refreshing an external provider-native token without locking or without syncing fresher external state first.
- Switching active provider as a side effect of refreshing or rotating a credential.

- A restored capacity retry that expires or is cancelled during physical-turn preparation MUST release that turn's authority exactly once before yielding a successor or returning.
- Capacity retries of consolidated thread reports MUST keep the complete original input cohort ahead of fresh input; a retry receives a new physical delivery id without admitting newly queued reports into that cohort.
