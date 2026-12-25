# Checks

## Pages Platform Actions

- Platform actions (`auth: platform`, `providerId: ravi`) are specified in
  `console/pages/connectors`. They are not OAuth vault connectors and MUST
  NOT create `connector_credentials` or a "Connect Ravi" grant.
- Oauth token-custody checks in this file still apply to every
  `auth: oauth` action, including view-time exec from a Page.

## Ownership

- Ownership, connect link, modes, tool policies, approvals, usage and
  revocation checks live in `console/connectors/personal-connections/CHECKS.md`.
- Once the scheduled reclassification has run, no connector row other than
  GitHub has a `project_id`; no connector API requires or validates a
  project. Only CLI list and show items still return one, as a string for
  older CLIs until 2027-01-01 (see `personal-connections`).
- Connector lists never contain `provider = 'github'` rows.

## Runtime Boundary

- The Vercel deployment exposes no connector business logic. Worker
  connector paths on `console.ravi.bot` either 404 or redirect to
  `link.ravi.so`.
- `/api/cli/connectors/connect/start` and `src/app/api/internal/connectors/**`
  only authenticate, check membership/role/feature, and call the Worker over
  HMAC; they never decrypt or call a provider.
- Vercel function inventory shows zero invocations on connector hot paths
  (OAuth callback, exec, vault read/write, KMS unwrap).
- The Vercel runtime does not import or transitively bundle the connector
  vault, KMS, or adapter modules.

## CLI Surface

- The CLI source tree contains no code path that reads, stores, prints, or
  logs a third-party access or refresh token.
- The CLI talks only to `link.ravi.so/cli/**`. No CLI command opens a
  socket to a provider directly using a token.

## Server-to-Server (Vercel ↔ Worker)

- Every Console UI → Worker request carries `X-Ravi-Hmac-Timestamp`,
  `X-Ravi-Hmac-Key-Id`, and `X-Ravi-Hmac-Signature`.
- The Worker rejects timestamps more than 300 seconds in either direction.
- The HMAC key rotates every 24 hours with a 1-hour overlap window. Old
  keys are deleted from Secrets Store after the overlap.
- Compromise of the current HMAC key cannot exfiltrate any vault row.

## CLI Bearer Validation

- The Worker validates CLI bearers itself, without proxying through Vercel.
- Bearer cache TTL is ≤ 30s and is invalidated on session revocation.
- Decode/lookup failures return `connector_unauthorized` with no detail.

## Vault

- `connector_credentials.ciphertext` is `bytea` and cannot be read in a
  meaningful form without going through the Worker decrypt path.
- DEKs are wrapped by the connector root wrap key, which is bound only to
  the `ravi-connectors` Worker via Secrets Store.
- AAD on each row binds organization, user (when scoped), connection,
  payload kind, dek_key_version, payload_key_version, schema_version.
- AAD mismatch at decrypt time is rejected and recorded as
  `connector.tamper_detected`.
- Plaintext tokens never leave the single async handler that decrypts them.
  They are not passed to `waitUntil`, telemetry, or any module-scoped state.

## KMS Rate Limit

- Per-organization unwrap counter is enforced in a Durable Object and
  trips a circuit breaker beyond the configured threshold.
- Per-connector unwrap counter exists and emits `connector.suspicious` on
  breach.
- Anomaly heuristics (multi-IP, p95 burst, exec without active CLI session)
  alert without short-circuiting.

## OAuth Runtime

- `ravi connectors connect <provider>` calls Console
  `POST /api/cli/connectors/connect/start` and prints a
  `<console>/connect/<token>` link, never a provider URL.
- `ravi connectors connect <provider> --project <ref>` prints the
  "--project is ignored" stderr warning and behaves as without it.
- `POST /cli/connect/start` from an old CLI with any `projectId` succeeds and
  stores `project_id` NULL on the pending grant.
- The connect token and `state_token` are 32+ bytes from CSPRNG, stored only
  as hashes, single-use, and the pending grant has a hard 600-second TTL.
- The OAuth callback never exchanges the code; the exchange happens only at
  finish, after the signed-in user is verified as the initiator.
- `code_encrypted` is NULL on every consumed or rejected pending grant.
- Every authorization URL requests `openid`, `userinfo.email` and
  `userinfo.profile`.
- PKCE is required for every adapter where the provider supports it.
  Non-PKCE adapters are tagged "elevated risk" and require additional
  review.
- The authorization code is exchanged exactly once and zeroed from memory
  immediately after the exchange.
- Redirect URIs are pinned to `link.ravi.so/oauth/:provider/callback`;
  wildcards and other hosts are rejected.
- The polling endpoint never returns the state token, code, or any provider
  response body to the CLI.

## Proxy Execution

- `/cli/exec/:id` applies ownership, exec context, org policy, tool policy,
  write-after-read and approval checks before any credential unwrap.
- Every capability has a Zod input schema AND a Zod output projection.
- The proxy validates `parameters` before any provider call.
- Provider response bodies are projected through the capability's output
  schema; fields outside the schema are dropped.
- Per-(user, connector) and per-(org, provider) rate limits are enforced
  before the provider call.

## Step-Up Auth

- Capabilities tagged `destructive` require an `X-Ravi-Step-Up` header.
- Step-up tokens are HMAC-signed, single-use, bound to challenge id, user,
  connector id, and capability class, and expire after 5 minutes.
- Issuance and consumption are audited separately.
- A write approval never satisfies a step-up requirement, and a step-up token
  never satisfies an approval requirement.

## 90-Day Reauth

- A daily worker cron audits `connector_credentials` ages.
- Connectors > 90 days move to `degraded` with `requires_reauth = true`.
- Connectors > 120 days move to `suspended`, with provider revoke called
  only under the Google revoke rule.

## Provider Audit Cross-Check

- A daily worker cron pulls the last 24h of provider audit log per
  connector (when the provider exposes one).
- Mismatch beyond the configured tolerance emits
  `connector.audit_mismatch` and pauses the connector.

## Audit Content

- Audit rows never contain plaintext tokens, codes, state tokens, PKCE
  verifiers, request bodies, response bodies, HMAC keys, or step-up tokens.
- Every connector OAuth start, callback, refresh, exec, denial, step-up
  issuance/consumption, reauth event, revocation, rate-limit hit, tamper
  detection, and audit mismatch emits an event.

## Worker Deploy

- A connectors Worker deploy is preceded by `bun run connectors:worker:dry-run`
  and followed by a production check of the changed routes.
- The Worker that reads migration 0050 columns is deployed only after the
  Console migration 0050 is applied.

## Error Surface

- CLI/UI error messages map to the coarse public error code list.
- Detailed provider errors live only in Worker logs (no plaintext) and
  Sentry breadcrumbs.
- Connectors never expose another tenant's existence through error detail.
