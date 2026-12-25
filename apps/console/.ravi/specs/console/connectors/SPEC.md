---
id: console/connectors
title: "Ravi Connectors"
kind: capability
domain: console
capability: connectors
tags:
  - connectors
  - oauth
  - cli
  - encryption
  - provider-neutral
  - security
  - cloudflare-workers
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Connectors

## Intent

Connectors are the user-facing Ravi capability that lets a person or agent
operate external APIs (Gmail, Google Calendar, Google Drive, Slack, Notion,
GitHub PR comments, CRM systems, etc.) from the Ravi CLI and from agent
runtimes, without ever exposing the underlying provider credentials.

Connectors are built on top of the domain model in
`console/provider-connections/SPEC.md`. That spec defines connections,
installations, resources, capability mapping, and audit. This spec
concretizes **how** connections are obtained (OAuth runtime), **where** their
tokens live (token vault), **how** they are used (Console proxy execution),
and **where** that execution runs (Cloudflare Workers).

Anything in this spec MUST be consistent with `console/provider-connections`.
When the two conflict, the more restrictive rule wins.

Connector capability ids, provider ids, connection provider ids, action safety
classes, required Ravi capabilities, and required provider scopes MUST come
from `console/provider-registry`. Connector adapters own OAuth and provider API
execution details, but they MUST NOT invent public action names or safety
classes outside the registry.

Connector action discovery, executable-state calculation, provider-scope
preflight, and CLI/agent catalog surfaces MUST follow
`console/connectors/catalog`. Provider resource references in action input MUST
follow `console/provider-resources`.

Who owns a connection, the identity-bound connect link, the modes of use,
tool policies, write approvals, usage, and revocation on member removal or
installation revoke MUST follow `console/connectors/personal-connections`.

## See also: Pages platform actions

This spec is the **OAuth vault**. It does not describe Ravi-native platform
actions (`auth: platform`, `providerId: ravi`) such as
`ravi.pages.sites.list`.

Pages view-time connector calls — manifesto `uses`, same-origin
`/_ravi/connectors/*`, viewer Pages session, never publisher tokens — live
in `console/pages/connectors`. Those platform actions MUST NOT create a
`provider_connections` row, MUST NOT store credentials in
`connector_credentials`, and MUST NOT offer "Connect Ravi" OAuth.

When this spec and `console/pages/connectors` conflict, the more
restrictive rule wins. Token-custody rules in this document still apply to
every `auth: oauth` action.

## Scope

An OAuth vault connection belongs to a **person** (`scope_kind = 'user'`,
`user_id` set, `project_id` NULL) or, in phase 4, to the **organization**
(`scope_kind = 'organization'`, `user_id` NULL, `managed_by_user_id` set). It
MUST NOT belong to a project, and deleting a project MUST NOT touch it.
Ownership, modes of use and their rules live in
`console/connectors/personal-connections`.

A person MAY hold several connections for the same provider (e.g. two Gmail
accounts). The same external account (Google `sub` in
`external_account_id`) MUST map to at most one live user row per
(organization, user, provider) and one live organization row per
(organization, provider). `provider_connections.project_id` is nullable;
CHECKs require it for GitHub and forbid it for user and organization rows.

GitHub App installations (`provider = 'github'`, `scope_kind = 'project'`)
share the table but stay project installations (`console/github`). They are
not connectors: connector lists, defaults and the connector UI MUST NOT
return them.

This scope rule applies to OAuth vault connections. Platform Pages actions use
membership + Pages session + the project of the current site
(`console/pages/connectors`) and MUST NOT invent an oauth connector to
simulate Ravi auth.

`ravi link` (`console/ravi-link`) stores identity ids only and grants no
connector access by itself; "The person asking" adds per-agent consent
(`console/connectors/personal-connections`). Connector tokens MUST remain in
this vault; Link Worker MUST NOT read tokens from actor bindings.

## Non-Goals

- This spec does NOT replace WorkOS authentication. WorkOS continues to own
  Console user identity; connectors are about access to **third-party APIs
  in the user's name**, not about who the user is.
- This spec does NOT define a generic plugin SDK. Each provider is a
  Ravi-owned adapter behind a Ravi-owned capability surface.
- This spec does NOT cover server-to-server OAuth (machine credentials,
  service accounts). Those belong to a separate `service-credentials`
  capability.

## Security Posture

The single hardest rule:

> **The CLI MUST NEVER hold a third-party access or refresh token.
> The Vercel runtime MUST NEVER hold a third-party plaintext token.
> All third-party API calls execute inside a Cloudflare Worker that owns
> the token vault, the KMS material, and the audit writes.**

Implementation drift that puts a plaintext token outside the connector
Worker MUST be considered a breach and trigger key rotation + connector
revocation.

## Architecture

All connector runtime executes inside a single Cloudflare Worker named
`ravi-connectors`, served at `link.ravi.so`:

```text
+-------------------+
| Console UI        |
| (Vercel)          | -- HMAC server-to-server --+
+-------------------+                            |
                                                 v
+-------------------+         +----------------------------+
|   Ravi CLI        | ----->  |  CF Worker `ravi-connectors` |
|   (no tokens)     |         |  - CLI bearer validation     |
+-------------------+         |  - OAuth start/callback      |
                              |  - vault encrypt/decrypt     |
                              |  - proxy execution           |
                              |  - audit writes              |
                              +-----------+------------------+
                                          |
            +-----------------------------+----------------------------+
            |                             |                            |
            v                             v                            v
   +-------------------+        +-------------------+        +-------------------+
   | Hyperdrive →      |        | Secrets Store     |        | Provider API      |
   | Postgres          |        | (root wrap key,   |        | (Gmail, GCal, ... |
   | (vault + audit)   |        |  HMAC keys)       |        |                   |
   +-------------------+        +-------------------+        +-------------------+
```

The Vercel runtime never touches a plaintext provider token, never holds the
root wrap key, and never performs the OAuth code exchange. Its only role in
the connector path is rendering Console UI and forwarding browser-initiated
connect requests to the Worker over an HMAC-authenticated channel.

### Postgres Access via Hyperdrive

The `ravi-connectors` Worker reads and writes Postgres exclusively through a
Cloudflare Hyperdrive binding. Direct TCP `connect()` from the Worker is
forbidden by policy because each cold isolate would open a fresh database
connection and could exhaust the Postgres connection pool at low scale.

Operational properties:

- Hyperdrive holds a multi-region pool of pre-warmed TLS connections to the
  Console Postgres instance.
- Cached query mode is OFF by default. Connector reads can be sensitive
  (audit, credential metadata) and Ravi prefers correctness over the cache
  win. Specific read-only metadata queries MAY opt-in to cache with short
  TTL when their staleness is provably safe.
- Postgres credentials live in Cloudflare Secrets Store, bound only to the
  Worker. Vercel never sees them.
- Hyperdrive is currently included in the Workers Paid plan ($5/month) with
  no per-row charges; if Cloudflare changes pricing, the Worker SHOULD
  remain Hyperdrive-first and the change SHOULD be reviewed as an operating
  cost adjustment rather than an architectural change.

Fallback: if Hyperdrive develops a sustained outage that the Worker cannot
mitigate, a Ravi-owned `postgres.js`-based path MAY be enabled behind a
feature flag. The flag MUST require explicit operator opt-in per incident
and MUST NOT be a default code path. Plaintext credentials still never
leave Secrets Store; they are accessed only inside the same Worker.

## Runtime Boundaries

- **OAuth start (from CLI)**: Console `POST /api/cli/connectors/connect/start`
  (CLI bearer; the single "who can connect" rule), which calls Worker
  `POST /ui/connect/start` over HMAC with origin `cli`, the CLI session id and
  the installation id. Legacy: Worker `POST /cli/connect/start` (CLI bearer)
  keeps working for old CLIs, returns the Console connect link and ignores
  `projectId`.
- **OAuth start (from Console UI)**: `POST /ui/connect/start` on the Worker.
  Authenticated by HMAC server-to-server header signed with the rotating
  shared key (see "Rotating server-to-server bearer" below).
- **Connect link**: `POST /ui/connect/resolve`, `/ui/connect/continue` and
  `/ui/connect/finish` on the Worker (HMAC), called by the Console pages
  `/connect/<token>` and `/connect/finish`.
- **OAuth callback**: `GET /oauth/:provider/callback` on the Worker. No
  auth header; validates `state_token` against `connector_grants_pending`,
  stores the code encrypted and redirects to Console `/connect/finish`.
- **CLI list/show/revoke/status**: `/cli/connect/*` on the Worker. CLI bearer.
- **Proxy execution**: `POST /cli/exec/:id` on the Worker. CLI bearer plus
  `X-Ravi-Exec-Context` and, for approved writes, `X-Ravi-Approval`.
- **Agent execution (phase 3/4)**: `POST /cli/agent-exec` on the Worker. CLI
  bearer plus a required `X-Ravi-Exec-Context`; the Worker selects the
  connection (`person_asking` or `shared`).
- **Approval status**: `GET /cli/approvals/:id` on the Worker. CLI bearer;
  the requester's own approvals only.
- **Console UI proxy execution** (rare; agents prefer CLI): `POST /ui/exec/:id`
  on the Worker. HMAC server-to-server bearer.
- **Scheduled handler**: the Worker `scheduled()` export, cron
  `*/5 * * * *` (`console/connectors/personal-connections` "Scheduled
  Handler").

Worker UI endpoints (HMAC). The body always carries `userId` and
`organizationId`; `/ui/admin/*` also carries `role`, and the Worker requires
`owner` or `admin`:

```text
POST /ui/connect/start          { provider, accessMode?, reconnectConnectionId?, scopeKind?, displayName?, projectId? (ignored), continueNow?, origin?, cliSessionId?, localInstallationId? (CLI origin) }
POST /ui/connect/resolve        { connectToken }
POST /ui/connect/continue       { connectToken }
POST /ui/connect/finish         { pendingId, resultToken }
POST /ui/connect/list           { provider?, includeHistory? }
POST /ui/connect/detail/:id
POST /ui/connect/rename/:id     { displayName }
POST /ui/connect/default/:id
POST /ui/connect/tools/:id      { capability, policy }
POST /ui/connect/revoke/:id
POST /ui/approvals/list
POST /ui/approvals/get/:id
POST /ui/approvals/decide/:id   { decision: "approve" | "deny" }
POST /ui/admin/policy/get       { provider }
POST /ui/admin/policy/set       { provider, enabled?, writesAllowed?, sharedAllowed?, toolCeilings? }
POST /ui/admin/connections/list { provider? }
POST /ui/admin/connections/revoke/:id
-- phase 3
POST /ui/consent/resolve        { token }
POST /ui/consent/decide         { token, decision, connectionId? }
POST /ui/consent/list
POST /ui/consent/revoke/:grantId
-- phase 4
POST /ui/org/connections/list
POST /ui/org/connections/owner/:id { managedByUserId }
POST /ui/org/shared/grant       { connectionId, installationId, agentId, conversations }
POST /ui/org/shared/revoke/:grantId
POST /ui/org/shared/list        { connectionId? }
```

The Vercel host (`console.ravi.bot`) MUST NOT serve any of the Worker paths
above. If a client hits a Vercel URL for a Worker connector path, Vercel MUST
return a hard redirect to the Worker. No connector business logic ever runs
on Vercel. The Console routes that front these flows
(`/api/cli/connectors/connect/start`, `src/app/api/internal/connectors/**`)
only authenticate the CLI bearer or Console session, apply membership, role
and feature checks, and forward the user's identity to the Worker over HMAC;
they MUST NOT decrypt, exchange codes or call providers. The Console MAY write
plain metadata tables it owns (installations, memberships, the revocation
outbox) in the same transaction as its own writes.

## Rotating Server-to-Server Bearer

Console UI sometimes needs to initiate a connector action on the user's
behalf (e.g., "Connect Gmail" button). The communication from Vercel to the
Worker MUST be authenticated:

- A shared HMAC key lives in Cloudflare Secrets Store and in Vercel env (the
  only secret material Vercel keeps in this system).
- Every Vercel-to-Worker request includes headers:
  - `X-Ravi-Hmac-Timestamp`: unix seconds.
  - `X-Ravi-Hmac-Key-Id`: current key id.
  - `X-Ravi-Hmac-Signature`: `HMAC-SHA256(key, timestamp + "\n" + method +
    "\n" + path + "\n" + sha256(body))`.
- The Worker rejects:
  - `|now - timestamp| > 300s` (replay window).
  - Unknown key id.
  - Signature mismatch.
- Keys rotate every 24h via a Cloudflare Cron Trigger:
  - Cron generates a new key, writes it to Secrets Store under a new id, and
    updates the Vercel env via the Vercel API. Old key is retained for 1h
    overlap to drain in-flight requests, then deleted.
- Compromise of the current key window does NOT decrypt any vault row; it
  only allows the attacker to initiate OAuth flows (which still require the
  user to authenticate at the provider) and to call `/ui/exec/*` (which still
  hits rate limits and audit). Bearer compromise alone never exfiltrates
  tokens because plaintext tokens never leave the Worker.

The CLI does NOT use this HMAC channel. The CLI has its own bearer issued
by Console auth (`console/auth/local-ravi-link/SPEC.md`) and authenticates
the Worker directly using that bearer.

## CLI Bearer Validation on Worker

The Worker validates CLI bearers itself, without proxying through Vercel:

- The CLI bearer is the same JWT/opaque token defined in
  `console/auth/local-ravi-link/SPEC.md`.
- The Worker uses Hyperdrive to query Postgres for the active CLI session row
  and resolve user, organization, membership, and the session's local
  installation, which MUST be `active` to start a connect flow or exec.
- A short-lived (~30s) cache MAY hold validated bearer → session records to
  reduce database hits. Revocation MUST invalidate the cache via a small
  pub/sub message (Cloudflare Queues or a Worker → Worker fetch). Cache TTL
  is conservative because session revocation latency translates into
  capability exec latency.
- Any decode/lookup failure returns a coarse 401 `connector_unauthorized`
  with no detail.

## Token Vault

Postgres table:

```text
connector_credentials
  id
  provider_connection_id        -- FK provider_connections
  organization_id               -- denormalized for fast org isolation
  user_id nullable              -- present for user-level connectors
  payload_kind                  -- "access_token" | "refresh_token" | "id_token"
  ciphertext                    -- bytea, AES-256-GCM ciphertext
  nonce                         -- bytea, 96-bit random
  aad_hash                      -- sha256 of the AAD bound to this ciphertext
  wrapped_dek                   -- bytea, DEK wrapped by root key
  dek_key_version               -- monotonic int, drives rotation
  payload_key_version           -- monotonic int per payload rewrites
  expires_at nullable           -- provider-reported expiry
  refresh_supported             -- bool
  schema_version                -- forward-compat marker
  created_at
  updated_at
```

Encryption rules:

- Fresh DEK (32 bytes from CSPRNG) per `provider_connection_id` on first
  credential write. Reused for sibling payload kinds in the same connection.
- AES-256-GCM with a 96-bit random nonce per encryption operation.
- AAD binds: `organization_id`, `user_id` (or empty for org-scope),
  `provider_connection_id`, `payload_kind`, `dek_key_version`,
  `payload_key_version`, `schema_version`. The project is not bound, and
  organization rows keep `user_id` NULL, so reclassifying a row or changing
  an organization connection's managing member never re-encrypts.
- The DEK is wrapped with the connector root wrap key, which lives in
  Cloudflare Secrets Store and is bound only to the `ravi-connectors`
  Worker. The wrap operation runs inside the Worker — there is no separate
  KMS Worker because the proxy is already in the Worker that owns the key.
- Decrypt MUST verify AAD before returning plaintext. AAD mismatch sets the
  credential row to `tampered` and emits an alert.
- Plaintext tokens live only inside a single async handler scope and MUST
  NOT be passed to any other module, logger, telemetry hook, or
  `waitUntil`-attached promise.

Rotation:

- `dek_key_version` bump rewraps DEKs without decrypting payload (DEK
  rotation).
- `payload_key_version` bump re-runs OAuth refresh and rewrites ciphertext
  (payload rotation).
- The root wrap key rotates via Secrets Store key history and a Worker
  migration cron; rewrap of DEKs happens lazily on next access plus a
  background sweep.

## KMS Rate Limit and Anomaly Detection

The Worker enforces hard ceilings on unwrap operations to limit blast radius
even if the Worker itself is partially compromised:

- Per (organization, hour): max **N** unwraps. Default N = max(50, 5 ×
  active connectors). Exceeding triggers `connector.unwrap_rate_limited`
  audit and a soft circuit breaker.
- Per (connector, hour): max **M** unwraps. Default M = 60 (one per minute
  sustained). Exceeding marks the connector `suspicious` and notifies the
  owner.
- Anomaly heuristics that DO NOT short-circuit but DO alert:
  - Unwraps from > 1 distinct origin IP within 1 minute.
  - Unwrap volume that exceeds the connector's 30-day p95 by 5×.
  - Unwrap for a connector whose user has no active CLI session.

State for these counters lives in a Durable Object keyed by
`organization_id` (and a sibling DO keyed by `connector_id`). KV is not
used because we need consistency, not just propagation.

## OAuth Runtime

The connect flow is identity-bound: the signed-in Console user who finishes
it MUST be the user who started it. The full flow (start, `/connect/<token>`,
continue, callback, finish, `user_mismatch`, upsert by account) is
`console/connectors/personal-connections` "Connect Link". The OAuth mechanics:

1. Start (Console `POST /api/cli/connectors/connect/start`, legacy Worker
   `POST /cli/connect/start`, or Worker `POST /ui/connect/start`) requires
   `provider` and MAY include `accessMode`, `reconnectConnectionId` and
   `displayName`. After the bearer or HMAC identity, the "who can connect"
   rule and org policy `enabled` pass, the Worker writes
   `connector_grants_pending`:
   - `id` UUIDv4
   - `connect_token_hash` of a 32-byte base64url single-use connect token
   - `state_token_hash` placeholder until continue
   - `requested_scopes_json`, `organization_id`, `user_id`,
     `target_scope_kind`, `access_mode`, `reconnect_connection_id`;
     `project_id` NULL
   - `cli_session_id` and `local_installation_id` for CLI starts
   - `origin` (`cli` | `ui`)
   - `expires_at` (600 seconds)
2. Start returns `{ connectUrl: <console>/connect/<token>, pendingGrantId,
   expiresAt }`. The CLI prints or opens it for the same person and polls
   `GET /cli/connect/status/:pending_id`.
3. Continue (signed-in initiator only) generates `state_token` (32 bytes
   base64url, single-use) and the PKCE verifier, replaces `state_token_hash`,
   sets `continued_at`, and returns the provider authorization URL.
4. User authenticates at provider, grants scopes; provider redirects to
   `GET link.ravi.so/oauth/:provider/callback?code&state`.
5. Worker looks up the state hash in `connector_grants_pending` (pending,
   continued, not yet authorized, unexpired). Missing or expired fails with a
   coarse error. It stores the code encrypted (`code_encrypted`), sets
   `authorized_at`, and redirects to Console `/connect/finish` with a
   one-time result token. It does not exchange the code.
6. Finish (signed-in initiator only) claims the grant, decrypts code and
   `pkce_verifier`, and exchanges them for tokens server-to-server.
7. Worker reads `sub` and `email` from the `id_token`, encrypts access and
   refresh tokens, persists `connector_credentials`, upserts
   `provider_connections` by account, audits `connection.created` (or the
   reconnect), and clears `code_encrypted`.
8. The grant ends `consumed` with `resulting_connection_id`, so a repeated
   finish returns the stored result without exchanging again.
9. CLI poll receives `consumed` with the connector id, `rejected`, or
   `expired`.

Rules:

- `projectId` (Worker), `projectRef` (Console) and `--project` (CLI) are
  accepted and ignored until 2027-01-01. Start MUST NOT require, validate or
  store a project for a connector grant or row.
- Start MUST NOT return a raw provider URL to the CLI. Only the UI
  `continueNow` path returns `authorizationUrl`, for the same signed-in user.
- Connect token, `state_token` and result token MUST be single-use. Re-use
  is rejected and audited as a CSRF/replay attempt.
- Identity scopes (`openid`, `userinfo.email`, `userinfo.profile`) are always
  requested; `read_only` drops write scopes; `include_granted_scopes=true`
  keeps incremental grants.
- The redeemed `code` MUST be zeroed from memory immediately after exchange,
  and `code_encrypted` MUST be cleared when the grant is consumed or
  rejected.
- PKCE is REQUIRED for every adapter where the provider supports it. The
  adapter registry MUST mark non-PKCE providers as "elevated risk" with
  additional review gates.
- The redirect URI MUST be `link.ravi.so/oauth/:provider/callback`.
  Wildcard or non-Worker hosts MUST NOT be accepted.
- The polling endpoint MUST NOT return the connect token, state token,
  result token, code, or any provider response body to the CLI; only
  `status` and (on success) the Ravi-owned connector id.

## Proxy Execution

CLI invocation:

```text
POST link.ravi.so/cli/exec/:id
{
  "capability": "gmail.message.send",
  "parameters": { ... }
}
```

The CLI also sends `X-Ravi-Exec-Context` (who is speaking, where, which
agent or routine) and, when retrying an approved write, `X-Ravi-Approval`.
Both are defined in `console/connectors/personal-connections`.

Worker MUST, in this order (the authorization steps, their error codes and
their exact rules are `console/connectors/personal-connections` "Exec
Order"):

1. Authenticate the CLI bearer; resolve workspace and the session's local
   installation, which MUST be `active`.
2. Load `provider_connection` in the principal's organization, confirm
   `status = active` and that `capability` is in the connector's mapped
   capability set.
3. Confirm ownership: a user row only for its owner; an organization row only
   through `/cli/agent-exec` with a shared grant. No project is consulted.
4. Apply the exec context policy (groups and non-owner speakers are refused
   for personal rows).
5. Apply the organization policy (`enabled`).
6. Resolve the effective tool policy (admin ceiling, writes allowed, the
   owner's policy, class default); `blocked` is refused.
7. Apply write-after-read.
8. Enforce per (user, connector) and per (org, provider) rate limits.
9. Check provider scopes and validate `parameters` against the capability's
   Zod input schema.
10. When the effective policy is `needs_approval`, require a matching,
    approved, unexpired, unconsumed approval and consume it atomically;
    without one, create the approval and return 409
    `connector_approval_required`.
11. If the capability requires step-up (see "Step-up Auth"), require and
    validate a step-up token.
12. Acquire the wrapped DEK from Postgres, unwrap via Secrets Store binding
    (subject to KMS rate-limit checks), decrypt access token.
13. If the access token is near expiry AND a refresh token exists, refresh
    first; rewrap and persist updated ciphertext. On `invalid_grant`,
    persist `requires_reauth = true` and audit.
14. Call the provider through the adapter with `abortSignal` and timeout.
15. Project the provider response through the capability's Zod output
    schema. Fields outside the schema are dropped.
16. Audit `connector.action.executed` with safe metadata only (adds agent
    id, routine kind, conversation, speaker kind and installation id; never
    content).
17. Upsert usage (`connector_usage`) and `provider_connections.last_used_at`.
18. Zero plaintext token reference before the handler returns.

`POST /cli/agent-exec` runs the same pipeline after the Worker selects the
connection from the speaker's binding and consent (`person_asking`) or from a
shared grant (`shared`).

## Step-Up Auth for Destructive Capabilities

Capabilities tagged `destructive` (e.g. `gmail.message.send`,
`gcal.event.delete`, `gdrive.file.delete`) require an additional fresh
authorization step before exec:

- The CLI sends `POST /cli/exec/:id` and receives `409
  connector_stepup_required` with a `step_up_challenge_id`.
- The CLI opens a browser URL on `console.ravi.bot/connectors/step-up/:id?
  challenge=...` where the user completes a step-up challenge through the
  configured identity provider.
- Console UI calls the Worker via HMAC server-to-server to mint a
  `step_up_token` (HMAC-signed, 5-minute TTL, bound to challenge id, user,
  connector id, capability class).
- The CLI retries `POST /cli/exec/:id` with header `X-Ravi-Step-Up:
  <token>`.

Step-up tokens MUST NOT be reusable across capability classes. The Worker
records every step-up issuance and consumption.

Write approvals (`console/connectors/personal-connections` "Approvals") are a
separate gate that reuses the same 409 → browser → retry-with-header
pattern: `connector_approval_required`, the Console page
`/connectors/approvals/<id>`, and `X-Ravi-Approval: <approvalId>`. An approval
binds the account owner's decision to the exact parameters, once; step-up
proves a fresh factor of the user. One never substitutes for the other: a
capability that requires both MUST pass both.

### StepUpProvider Abstraction

To keep step-up implementation portable across identity providers, the
Worker depends on a narrow Ravi-owned interface, not on WorkOS APIs
directly:

```ts
interface StepUpProvider {
  readonly providerId: string;          // "workos", future: "clerk", ...

  challenge(input: {
    userId: string;
    capability: string;
    connectorId: string;
  }): Promise<{ challengeId: string; verificationUrl: string }>;

  verify(input: {
    challengeId: string;
    providerResponse: unknown;
  }): Promise<{ verified: boolean; factor: "passkey" | "totp" | "sms" | "password" }>;
}
```

The v1 implementation is `WorkOSStepUpProvider`, backed by the WorkOS
User Management Factor Challenge API
(`POST /user_management/factors/{factor_id}/challenge` and
`POST /user_management/challenges/{challenge_id}/verify`). It prefers, in
order: passkey/WebAuthn, TOTP, SMS, password reauth. The chosen factor is
recorded in the step-up audit row and influences the capability class
that the resulting `step_up_token` is allowed to authorize:

- `passkey` → all destructive capabilities.
- `totp` → all destructive capabilities.
- `sms` → all destructive capabilities except `*.delete`.
- `password` → only `*.send` and `*.update`; `*.delete` requires a
  stronger factor.

Future identity providers (Clerk, Auth0, Ravi-owned IdP) implement the
same interface. Connector code never imports a vendor SDK directly.

## Reauthentication Every 90 Days

A background Worker cron runs daily and checks
`connector_credentials.created_at` (or `last_reauth_at` once introduced):

- > 90 days: set connector to `degraded`, set `requires_reauth = true`,
  audit `connector.reauth_required`. Next exec returns
  `connector_reauth_required` and the CLI prompts `ravi connectors reauth
  <id>`.
- > 120 days without reauth: connector moves to `suspended`. Provider revoke
  endpoint is called under the Google revoke rule
  (`console/connectors/personal-connections`); ciphertext is rotated to
  `last_known_invalid` state.

The 90-day threshold may be plan-policy-configurable later but MUST default
to 90 days.

## Provider Audit Cross-Check

For providers that expose admin/audit logs (Google Workspace Admin Reports
API, Slack audit logs, etc.), a background Worker cron compares Ravi's
`connector.action.executed` audit with the provider's record:

- Daily fetch of the provider's last-24h log for actions attributable to
  the connector's service identity.
- Hash-and-count comparison: Ravi expected N actions of class X for
  connector Y; provider reports M.
- Divergence beyond a small tolerance emits a `connector.audit_mismatch`
  alert and pauses new actions on that connector pending review.

This check is best-effort and depends on provider audit fidelity. It is
not a security boundary; it is a tripwire.

## Capability Surface

Every capability MUST have:

- a Ravi-owned identifier (`<domain>.<entity>.<verb>`);
- a Zod input schema;
- a Zod output projection;
- a Ravi-role/permission rule;
- a class: `read | write | destructive | network-egress`;
- a rate-limit class;
- step-up requirement (true for `destructive`, false otherwise by default).

### First Production Provider: Google

Google is the first provider implemented because a single OAuth flow can
deliver three high-value capability domains (Gmail, Google Calendar,
Google Drive) and exercise every part of this spec: PKCE, refresh tokens,
revoke API, paginated reads, destructive writes, and the Workspace Admin
Reports API for the audit cross-check job.

First production capabilities:

```text
gmail.message.list       (read)
gmail.message.read       (read)
gmail.message.send       (destructive)
gmail.thread.read        (read)
gcal.event.list          (read)
gcal.freebusy.query      (read, calendar.readonly)
gcal.event.create        (write)
gcal.event.update        (write)
gcal.event.delete        (destructive)
gdrive.file.list         (read)
gdrive.file.read         (read, bandwidth-sensitive)
```

Slack, Microsoft 365, Notion, and GitHub (user-flow) are planned next.
Each MUST follow the same adapter contract and capability registration
discipline without touching the vault, proxy, or CLI surface.

## Provider Adapter Interface

```ts
interface ConnectorAdapter {
  readonly providerId: string;
  readonly displayName: string;
  readonly supportsPkce: boolean;
  readonly auditApi?: AdapterAuditApi;       // for cross-check cron

  buildAuthorizationUrl(input: {
    state: string;
    pkceChallenge?: string;
    scopes: string[];
    redirectUri: string;
  }): string;

  exchangeAuthorizationCode(input: {
    code: string;
    pkceVerifier?: string;
    redirectUri: string;
  }): Promise<ProviderTokenBundle>;

  refresh(input: { refreshToken: string }): Promise<ProviderTokenBundle>;

  revoke(input: { accessToken?: string; refreshToken?: string }): Promise<void>;

  executeCapability<TIn, TOut>(input: {
    capability: string;
    parameters: TIn;
    accessToken: string;
    abortSignal: AbortSignal;
  }): Promise<TOut>;
}
```

Rules:

- Adapters MUST NOT persist credentials.
- Adapters MUST NOT log request bodies, response bodies, or URLs containing
  tokens or PII. Status codes, durations, and request ids are allowed.
- Adapters MUST honor `abortSignal` and apply a hard timeout (default 10s).

## CLI Surface

The CLI talks only to `link.ravi.so/cli/**`. It never sees a raw
provider token.

```text
ravi connectors connect <provider> [--read-only] [--reconnect <id>] [--name "..."]
ravi connectors list [--provider <id>]
ravi connectors show <id>
ravi connectors revoke <id>
ravi connectors reauth <id>

# Higher-level domain commands route through connectors transparently.
ravi gmail send --to ... --subject ... --body ... [--connector <id>] [--approval <id>]
ravi calendar list --since <ts> [--connector <id>]
ravi drive read <fileId> [--connector <id>]

# Phase 3: per-agent mode; expanding it is braked (--execute).
ravi connectors mode <agent> <provider> <owner|person-asking|shared>
```

`ravi connectors connect` calls Console `POST /api/cli/connectors/connect/start`
and prints the Console connect link, which only the same Console user can
finish. `--project` is a no-op with a stderr warning until 2027-01-01. Without
`--connector`, domain commands use the default connection, else the newest
active one. Every connector command follows the turn classes of
`console/connectors/personal-connections`.

## Lifecycle and Revocation

- **Create**: covered above.
- **Verify**: daily worker cron probes a low-cost provider endpoint per
  active connector. Failure → `degraded`.
- **Refresh**: on-use, transparent; failure → `degraded`.
- **Suspend**: operator action, or member removal; halts new exec without
  deleting tokens.
- **Revoke**: user/operator-initiated. Worker calls provider revoke endpoint
  only under the Google revoke rule (no other live row shares the account);
  always deletes ciphertext rows on success. On failure marks
  `revoke_pending`, retries via cron; tokens MUST NOT be used during the
  pending window. After 5 failed retries the credentials are deleted anyway
  (`connector.revoke.provider_gave_up`).
- **Member removal**: suspends the member's connections and revokes them
  through the transactional revocation outbox
  (`console/connectors/personal-connections` "Member removal").
- **Revoke installation**: cuts a machine's CLI sessions and agent grants; it
  does not revoke the person's connections.
- **Provider-side revocation**: any 401/invalid_grant during exec moves the
  connector to `revoked_by_provider`.
- **Reauth required**: forced every 90 days (see above).

## Audit

Worker writes audit rows directly to Postgres via Hyperdrive. Console UI
reads through a Ravi-owned query layer.

Connector audit events:

- `connector.oauth.start`
- `connector.oauth.callback_ok` / `connector.oauth.callback_failed`
- `connector.token.refreshed`
- `connector.action.executed`
- `connector.action.denied`
- `connector.stepup.issued` / `connector.stepup.consumed`
- `connector.reauth_required` / `connector.reauth_completed`
- `connector.revoked` (with origin: user, operator, provider, cron)
- `connector.tamper_detected`
- `connector.rate_limited`
- `connector.unwrap_rate_limited`
- `connector.audit_mismatch`
- `connector.revoke.provider_gave_up`

Approval creation, decision and consumption, consent decisions, tool policy
and org policy changes, and installation revoke
(`local_installation.revoked`, Console-written) MUST also be audited with ids,
capability and reason codes only.

Audit MUST NOT contain plaintext tokens, code values, state tokens, PKCE
verifiers, request bodies, response bodies, HMAC keys, or step-up tokens.

## Error Model

Public error codes:

- `connector_unauthorized`
- `connector_unavailable`
- `connector_permission_required`
- `connector_capability_unsupported`
- `connector_rate_limited`
- `connector_provider_error`
- `connector_reauth_required`
- `connector_stepup_required`
- `payload_invalid`

Ownership, policy and approval codes (`connector_group_blocked`,
`connector_speaker_not_owner`, `connector_disabled_by_org`,
`connector_tool_blocked`, `connector_approval_required`,
`connector_approval_pending`, `connector_approval_denied`,
`connector_approval_invalid`, `connector_consent_required`,
`connector_not_linked`, `connector_connection_required`,
`connector_policy_above_ceiling`, `connector_forbidden`) are defined in
`console/connectors/personal-connections` "Error Codes".

Detailed provider responses stay in Worker logs (no plaintext) and Sentry
breadcrumbs. CLI/UI surfaces use coarse codes only.

## Worker Deploy

The `ravi-connectors` Worker deploy is manual. Luís authorized a standing
exception (decision 11, 2026-10-10), the same as for the Pages Worker: when a
validated change touches `workers/connectors/**` or `wrangler.connectors.toml`,
or production `link.ravi.so` depends on a Worker fix, the agent MAY run
`bun run connectors:worker:dry-run`, then `bun run connectors:worker:deploy`,
and MUST then verify the production routes it changed. The deploy runs where
the operator keeps the Cloudflare credentials, outside this repository. A Worker deploy that reads
new columns MUST follow the Console migration that adds them (rollout order in
`console/connectors/personal-connections`). Console web deploy stays
push-only.

## Operational Costs (Reference)

Cloudflare Workers Paid plan baseline: $5/month. Plus usage:

- 10M requests/month included; $0.30 per additional million.
- 30M CPU-ms/month included; $0.02 per additional million CPU-ms.
- Secrets Store: included with Workers Paid.
- Hyperdrive: free during beta; expected to remain low-cost.

Estimates:

| Scale                     | Execs/month | Total/month |
|---------------------------|-------------|-------------|
| v1 launch (100 users)     | 10k         | ~$5         |
| Medium (1k users)         | 500k        | ~$5.50      |
| High (10k users)          | 5M          | ~$11        |
| Large (100k users)        | 50M         | ~$70        |

Postgres cost is unchanged from the existing Console database. There is no
new Vercel-side invocation cost; in fact Vercel function invocations drop
because the connector hot path moves off Vercel.

## Acceptance Criteria

- The Vercel runtime never executes a connector exec, OAuth callback, OAuth
  code exchange, vault read/write, or KMS unwrap operation. Verified by
  route audit and by the Vercel function inventory.
- `ravi connectors connect google` produces an active connector owned by
  the person who finished the connect link, reachable via `link.ravi.so`
  without the CLI ever holding a Google token, and with no project.
- `connector_credentials.ciphertext` is unreadable without both Postgres
  access AND the ability to invoke the `ravi-connectors` Worker (which is
  the only holder of the Secrets Store binding).
- A Vercel-only attacker cannot decrypt any vault row, cannot extract any
  plaintext token, and cannot mint or replay HMAC bearers older than 5
  minutes.
- Destructive capabilities require a fresh step-up token before exec.
- A capability whose effective policy is `needs_approval` executes only with
  a matching approval that the account owner approved, and only once.
- Connector lists never return GitHub rows, and no connector API requires a
  project.
- Connectors older than 90 days without reauth are downgraded to `degraded`
  and surface `connector_reauth_required` to the CLI.
- A simulated provider 401 moves the connector to `revoked_by_provider`.
- A simulated AAD mismatch is rejected and recorded as
  `connector.tamper_detected`.
- KMS unwrap counters per org and per connector trigger rate-limit audits
  and circuit-break correctly under synthetic load.
- Audit cross-check job runs daily, emits `connector.audit_mismatch` on
  divergence, and pauses the offending connector.
- HMAC server-to-server key rotates every 24h with 1h overlap, zero
  downtime for the Console UI button paths.
- Adding a new provider requires only an adapter module + capability
  registrations; no vault, proxy, or CLI surface change.
