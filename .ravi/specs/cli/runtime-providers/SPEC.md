---
id: cli/runtime-providers
title: "Runtime provider auth agent-first CLI contract"
kind: capability
domain: cli
capabilities:
  - runtime-providers
  - provider-auth
tags:
  - cli
  - runtime-providers
  - device-login
  - agent-first
  - secret-hygiene
  - gateway
applies_to:
  - src/cli/commands/runtime-providers.ts
  - src/runtime/provider-auth-setup.ts
  - src/runtime/provider-device-login.ts
owners:
  - ravi-dev
status: active
normative: true
---
# Runtime provider auth agent-first CLI contract

## Intent

Let Hub authenticate model providers on a closed Ravi box through the SDK
gateway, without TTY and without reusing `ravi setup` or `ravi login`.

## Surfaces

- `runtime.providers.claude.configure` — one secret, told apart by shape
  (`classifyAnthropicSecretShape`):
  - an OAuth token (`sk-ant-oat…`, or a value with neither shape) →
    `CLAUDE_CODE_OAUTH_TOKEN` via `runtime.env.set`, credential `claude-oauth`
    (default label `claude-oauth`, binding `env:CLAUDE_CODE_OAUTH_TOKEN`);
  - any other `sk-ant-` value is an Anthropic API key → only Ravi's runtime
    secret store (`ravi-secret`, see runtime/providers/credential-fallback),
    credential `api-key` (default label `claude-api-key`, binding
    `ravi-secret:<connection>` targeting `ANTHROPIC_API_KEY`, priority -10).
    It never touches the env file or the daemon's environment.
  New credentials serve agents `main` unless `agents` is given. Optional
  `agents.set <id> provider claude`.
- `runtime.providers.codex.login` `start|status|complete|cancel` — drive
  `codex login --device-auth`, return `verificationUrl` + `userCode`, then
  import `CODEX_HOME` (`~/.ravi/codex` by default).
- `runtime.providers.grok.login` `start|status|complete|cancel` — same for
  `grok login --device-auth`, then credentials add `--auth-profile`.

## Invariants

1. No TTY prompts. Tokens arrive via `--stdin` or a redacted gateway field.
2. Tokens, rctx keys, and provider secrets MUST NEVER appear in `--json`,
   envelopes, session files, or audit.
3. Device-login session files store only URL, user code, pid, home, and
   status. They MUST NOT store tokens.
4. `complete` before authorization MUST exit 1 with `LOGIN_NOT_READY`
   (`retryable: true`).
5. Mutations are declared unbraked: they exist so Hub can finish auth
   without a confirmation loop.

6. An API key value MUST be refused before anything is written when it holds
   a space, a line break, a control or non-ASCII character, is under 20
   characters or over 512 bytes, or starts with the OAuth prefix
   `sk-ant-oat` without being an OAuth token. The refusal never echoes it.
7. The connection that stores an API key is derived from the credential id,
   never from its label: a new credential created under a renamed
   credential's old label gets its own secret.
8. Configuring an existing credential again (same provider, label, auth
   method and source) is a rotation: the new value replaces the old one where
   the credential already reads it; `agents`, when given, replace the agents
   it serves, and are kept when omitted; an enabled credential that a failed
   authentication left `invalid` or `needs_reauth` becomes `healthy`; a
   disabled credential stays disabled and the human output says so (the JSON
   carries `credential.enabled`). Quota windows and cooldowns are kept. An
   API key is written under the reference of the credential's next secret
   revision (a referenced value never changes) and the binding is switched to
   it in the same transaction that moves the revision on; the previous value
   is then removed (best effort: a failure leaves an unreferenced `0600`
   file). The resolver reads the value by the reference of the record it
   read, and an authentication failure reported by a session whose reference
   is no longer the credential's leaves the credential's status and health
   as they are.
   credential's status and health as they are. An existing credential with
   the label that does not read where the command writes (another env source,
   no `ravi-secret` binding) is refused before anything is written
   (`USAGE_ERROR`, `details.field: label`).
9. `--set-provider` sets the provider of the agents given in `agents`, or of
   `main` when none are given (on a rotation too); an unknown agent is refused
   before any secret is written.
10. The result carries `secretStore` (`env` | `ravi-secret`) and
   `daemonReloadRequired`. An API key: `env: null`, `secretStore:
   "ravi-secret"`, `daemonReloadRequired: false`: the next session start
   reads the store. An OAuth token: the env-file mutation, and
   `daemonReloadRequired` false only when the call ran inside the daemon (a
   gateway call), whose environment it also sets.
11. A session already started keeps the credential it resolved.
12. One configure at a time per state directory: the whole command (reading
   the credential, writing the store or env file, switching the binding and
   the revision, removing the replaced value) runs under a kernel lock
   (`flock`) of the state directory. A configure that does not get it within
   5 s writes nothing and exits 2 with `USAGE_ERROR`, `retryable: true`.

## Write classification

| op | class | brake |
|---|---|---|
| claude configure | local env or runtime secret store + reversible credential add or rotation | not braked (declared) |
| login start | spawn helper + persist session | not braked (declared) |
| login complete | import provider-native profile | not braked (declared) |
| login cancel | kill helper | not braked (declared) |
| login status | read | n/a |

## Official error cases

| case | code | exit |
|---|---|---|
| missing token/stdin | `USAGE_ERROR` | 2 |
| API key value refused (invariant 6) | `USAGE_ERROR` (`details.field: token`) | 2 |
| login id unknown | `LOGIN_NOT_FOUND` | 1 |
| still pending | `LOGIN_NOT_READY` | 1 |
| helper printed no URL/code | `LOGIN_PROMPT_TIMEOUT` | 1 |
| helper exited / expired | `LOGIN_FAILED` | 1 |
| cancelled | `LOGIN_CANCELLED` | 1 |
| `--set-provider` on missing agent | `AGENT_NOT_FOUND` | 1 |

## Gateway

- `POST /api/v1/runtime/providers/claude/configure`
- `POST /api/v1/runtime/providers/codex/login/start`
- `POST /api/v1/runtime/providers/codex/login/status`
- `POST /api/v1/runtime/providers/codex/login/complete`
- `POST /api/v1/runtime/providers/codex/login/cancel`
- `POST /api/v1/runtime/providers/grok/login/start`
- `POST /api/v1/runtime/providers/grok/login/status`
- `POST /api/v1/runtime/providers/grok/login/complete`
- `POST /api/v1/runtime/providers/grok/login/cancel`
