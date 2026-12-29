# Checks

## Identity

- Every bridge row carries `organization_id` AND `project_id` (both
  NOT NULL).
- A bridge maps 1:1 to an omni channel of kind `mcp`.
- A bridge owns its session; the session row exists at the moment the
  bridge is created.
- Two OAuth client registrations against the same bridge are distinct
  rows with distinct `client_id`s.

## OAuth 2.1

- `/.well-known/oauth-authorization-server` returns valid metadata
  (issuer, registration_endpoint, authorization_endpoint,
  token_endpoint, supported_grants, supported_scopes, S256 PKCE).
- Dynamic client registration (RFC 7591) accepts a redirect_uri set
  and persists the client to `mcp_oauth_clients`.
- Authorization codes are single-use, 5-minute TTL, PKCE-bound (S256).
- Access tokens expire in 1h; refresh tokens in 30d and rotate on
  every refresh.
- Plaintext tokens never appear in Postgres, logs, audit, or
  telemetry. Only SHA-256 hashes are persisted.
- Revoking a bridge or a single token immediately invalidates all
  derived access tokens.
- Granular scopes are honored: a client with `tools.read` cannot
  invoke; a client without `tools.invoke_destructive` cannot reach
  destructive tools even with a valid step-up token.

## Authorization discovery & resource binding

- A 401 on `/{token}/mcp` or `/{token}/console/mcp` carries
  `WWW-Authenticate: Bearer resource_metadata="<RFC 9728 URL of that
  resource>"`; a rejected token adds `error="invalid_token"`.
- `/.well-known/oauth-protected-resource/{token}/mcp` and
  `.../{token}/console/mcp` return `resource` equal to the MCP server
  URL, `authorization_servers: ["{base}/{token}"]` and the resource's
  own `scopes_supported`. The host-wide document exists at
  `/.well-known/oauth-protected-resource`.
- `/.well-known/oauth-authorization-server/{token}` returns
  `issuer = {base}/{token}`, a registration endpoint and an
  authorization endpoint carrying `bridge_token`,
  `authorization_response_iss_parameter_supported: true` and
  `client_id_metadata_document_supported: true`, so RFC 7591
  registration works for clients that know only the MCP URL. The shared
  document advertises neither flag (`workers/mcp/src/oauth.test.ts`).
- Metadata endpoints do not query the database.
- `resource` on authorize/token that is not an MCP server of the
  client's bridge returns `400 invalid_target`; no code or token is
  issued.
- A token issued with a Console `resource` holds no `mcp.bridge.*`
  scope except `connect`; one issued with a daemon `resource` holds no
  `mcp.console.*` scope.
- A 403 for a missing scope carries `error="insufficient_scope"` with
  the needed `scope` and `resource_metadata`.

## Client metadata documents and issuer

- A CIMD `client_id` (an `https` URL with a path) is accepted only with a
  known bridge (`bridge_token` or `resource`); the document is refused
  when its `client_id` differs from the URL, the `redirect_uri` is not
  listed, the URL is `http`, its host an IP literal, the answer a 3xx,
  over 16 KiB or slower than 3 s; nothing is fetched before the bridge is
  known and nothing is stored on a refusal (`workers/mcp/src/oauth.test.ts`,
  `workers/mcp/src/cimd.test.ts`).
- Redirect URIs: dynamic registration and a metadata document accept
  `https`, loopback `http` and private-use schemes and refuse
  `javascript:`, `data:`, `vbscript:`, `file:`, `blob:` and plain `http`
  off loopback, storing nothing (`workers/mcp/src/oauth.test.ts`,
  `workers/mcp/src/cimd.test.ts`); a stored script redirect is never
  allowed by the Worker, the consent page or the approve route, whose
  body schema refuses it, and the consent form checks the scheme before
  it navigates; the Console's rules equal the Worker's on every case
  (`src/server/mcp/oauth-clients.test.ts`,
  `src/app/api/internal/mcp/oauth/approve/route.test.ts`).
- A CIMD loopback redirect matches a listed one whatever its port; a
  document listing `http://127.0.0.1/callback` and
  `http://localhost/callback` authorizes a redirect that carries a port.
  Dynamically registered clients keep the exact match. The Console's rule
  equals the Worker's on every case (`src/server/mcp/oauth-clients.test.ts`).
- One CIMD URL used on two bridges gives two `mcp_oauth_clients` rows
  (unique on bridge and client id); the document is read again after 24
  hours; a code or refresh token exchanged under another `client_id`
  fails (`workers/mcp/src/oauth.test.ts`). Against the migrated database
  the store keeps one row per bridge and URL, refreshes it in place,
  never overwrites a dynamic registration, and the dynamic registration
  lookup never returns a CIMD row (`src/server/mcp/oauth-cimd.db.test.ts`).
- With `bridge_token` or `resource` on authorize, the redirect carries
  `iss = {base}/{token}` (except a plain `http` redirect off loopback,
  below); the approve route refuses an `iss` whose token
  hash is neither the bridge's current nor previous one
  (`src/app/api/internal/mcp/oauth/approve/route.test.ts`; through a
  token rotation in `src/server/mcp/oauth-cimd.db.test.ts`). An `iss` the
  client put on its request is dropped. Without `bridge_token` or
  `resource`, no `iss` is added and the shared-issuer and dynamic
  registration flows are unchanged (`workers/mcp/src/oauth.test.ts`).
- The authorization response on a plain `http` redirect off loopback
  (hosts that only look like loopback included) carries `code` and
  `state` and no `iss` (the bridge token never appears in it); an https,
  loopback `http` or private-use scheme redirect keeps `iss`
  (`src/server/mcp/oauth-clients.test.ts`, which the cloud contract step
  runs; that the approve route builds its response with that function,
  `src/app/api/internal/mcp/oauth/approve/route.test.ts`).
- The consent screen names a CIMD client by its URL host, shows the whole
  document address in the App row (a `raw.githubusercontent.com` address
  is shown with its path) with copy that vouches only for that address,
  and marks a dynamically registered client's name as not verified
  (`src/features/account/mcp-consent-screen.test.tsx`,
  `mcpConsentClientAddress` in `src/server/mcp/oauth-clients.test.ts`).
- A client name loses its control, format (U+202E, U+2066, U+200B) and
  separator characters: in the Worker, from a metadata document (one left
  blank is refused, `workers/mcp/src/cimd.test.ts`) and from a dynamic
  registration (one left blank becomes `MCP Client`,
  `workers/mcp/src/oauth.test.ts`); in the Console, on the consent card
  (heading, scope copy, App row) and the bridge panel's client cell,
  where it is printed inside `<bdi>`
  (`src/features/account/mcp-consent-screen.test.tsx`,
  `src/features/mcp/bridge-details.test.tsx`).
- A recent stored document (read less than 5 minutes ago) that does not
  list the requested redirect is refused 25 times in a row without a
  single fetch; past the cooldown it is read once more, and 10 refusals a
  second apart past the cooldown cost one read, which refreshed the
  stored row. A URL that is not stored and answers `404` is read on each
  request, each read spending the `metadata_fetch` bucket, and a refused
  request for it stores nothing. A document read spends the
  `metadata_fetch` bucket and a valid registration the `registration`
  bucket first, and a spent bucket stops it with nothing fetched or
  stored; a refused registration (`{}`, a script redirect, an unknown
  auth method) and an authorize of a registered client or of a stored,
  current document spend nothing, so they pass with both buckets spent
  (`workers/mcp/src/oauth.test.ts`). Through the Worker entry a
  registration counts in `${bridge}:oauth:registration:${minute}` (limit
  30), a spent one answers `429 mcp_rate_limited` with `Retry-After`,
  and neither an empty registration nor an authorize of a registered
  client consults a bucket (`workers/mcp/src/console-modern.test.ts`).

## Scopes and consent copy

- The Worker's Console scopes (`workers/mcp/src/oauth.ts`) and the
  Console catalog (`src/server/mcp/scopes.ts`) list the same three
  scopes, `mcp.console.skills.read` included, and the Console resource's
  `scopes_supported` names all three (`src/server/mcp/scopes.test.ts`).
- Every MCP write of the registry (`operations-parity.fixture.json`,
  surface `mcp`, class `write`, 28 today, and the live registry of the
  distribution) maps to exactly one write consent group, and the writes
  each group holds are pinned (`src/server/mcp/scopes.test.ts`).
- The approve route's supported scopes are the catalog's
  (`isSupportedMcpScope`); no route or screen keeps its own scope list.
- The consent screen renders the write scope as its group list and the
  skills scope with its caution, both naming the requesting client as
  text (`src/features/account/mcp-consent-screen.test.tsx`, CI step "MCP
  consent screen").
- `authorize` with a Console `resource` and no `scope` still asks only
  for `mcp.console.tools.read`; naming `mcp.console.skills.read` asks for
  it, and the skills scope stays off daemon-resource tokens
  (`workers/mcp/src/oauth.test.ts`).

## Console mode

- `/{token}/console/mcp` requires `mcp.console.tools.read` for every
  request of both generations; daemon scopes alone get `403
  insufficient_scope`.
- Console scopes grant nothing on `/{token}/mcp` (daemon behavior is
  unchanged: `tools/call` still answers `-32004` until Phase 2).
- Worker -> Console calls go only to
  `/api/internal/mcp/console/tools/{list,call}`,
  `/api/internal/mcp/console/tasks/{get,update,cancel}` and
  `/api/internal/mcp/console/skills/{list,get,read}`, signed with the
  Worker HMAC; the Console rejects a bad signature or a body signed for
  another path with `401` and runs nothing.
- The Console's caller schema accepts a body without `protocol`,
  `requestState` or `inputResponses`, so a Worker that predates them
  keeps working (`src/server/mcp/console-tools.test.ts`).
- The Console reads role and email from an active membership in an
  active organization, an active user and an active bridge in that
  organization; a body never carries a role. Anything inactive is
  `403 mcp_access_revoked`.
- `tools/list` lists only `surfaces` including `mcp`, never
  `destructive`, sorted by operation id, and writes only with
  `mcp.console.tools.write` and a bridge whose classes include `write`.
- Tool names double each `_` and turn `.` into `_`, reversibly, in the
  Worker and the Console alike (`src/server/mcp/tool-names.test.ts`);
  unknown names answer `-32602` without a Console call.
- Read tools carry `readOnlyHint: true`; write tools
  `destructiveHint: false`, `idempotentHint: false`; for the `person`
  audience a `confirmationToken` input property and descriptions that
  tell the client to show the preview and call again only after the
  person agrees.
- Every tool description starts with an imperative action and names its
  area's nouns (Bases: table; Pages: page; mail: email; ...), is at most
  450 characters and unique, and never speaks of a Page chat's site; a
  write adds exactly one guidance sentence of its audience (at most 220
  characters), never the whole rule, and the token clients' sentence
  (every legacy client reads it) says never to confirm for the person;
  every tool has a unique title of at
  most 48 characters, equal to `annotations.title`; every tool name fits
  `[A-Za-z0-9_-]{1,64}`; the titles and descriptions of the operations
  every distribution lists are pinned; two `tools/list` answers for one
  caller are the same bytes with a fixed key order
  (`src/server/mcp/tool-descriptions.test.ts`). The Worker renders each
  tool with the same keys in the same order whatever key order the
  Console answers, and the modern instructions hold the whole rule in
  at most 2048 characters (`workers/mcp/src/console-modern.test.ts`).
- A token's bridge is a person's only when its metadata is an object with no `kind` or a null one; a `kind` no installed module
  contributes, an empty or differently written one, a value that is not a string and metadata that is not an object are all
  `403 mcp_access_revoked` (`agent-bridges.test.ts`, `console-tools.test.ts`, and on real rows in the cloud agents database suite).
- A contribution is looked up by exact kind in a `Map`: `constructor`, `__proto__` and the other names every object has match nothing.
- The generic rotation of a bridge URL refuses every bridge that is not a person's, whatever its kind.
- An agent run's bridge never gets `input_required`, `declined`,
  `upload_required` or `task`, skills or the files variant, in either
  generation (`src/server/mcp/console-tools.test.ts`).
- No visibility, invite or delete operation is reachable.
- Telemetry rows for Console calls hold the tool name (or the skill
  address of `skills/get` and `resources/read`), never arguments, outputs,
  task ids, list cursors, `requestState` or upload targets.

## Two generations

- A legacy client gets the same bytes as before for initialize (each
  supported version and an unknown one), ping, tools/list, a read call, a
  preview and a confirm, an unknown method, a notification, GET (`405`),
  DELETE (`204`) and an array body (`400`), apart from the token prefix
  of the preview (`workers/mcp/src/legacy-golden.test.ts`).
- Classification (`workers/mcp/src/console-modern.test.ts`): a header
  that disagrees with the body is `400 -32020`; an envelope version
  `2027-01-01` is `400 -32022` with `data.supported` and
  `data.requested`; a modern header without an envelope is `400 -32602`;
  an envelope naming a listed legacy revision (2025-11-25, 2025-06-18,
  2025-03-26) is served by the legacy handler, and one naming any other
  date before 2026-07-28 (2026-01-01, 2026-07-27, 2024-11-05) is `400
  -32022` with no session id and no Console call, on `initialize` (with
  or without a matching header) as on `tools/list`; an `MCP-Protocol-Version`
  header that is not a date (`garbage`, `DRAFT-2026-v1`, `latest`, `draft`,
  `2026-7-28`) on `initialize`, `ping`, `tools/list`,
  `notifications/initialized` or `{}` without an envelope gets exactly the
  answer of the same request without the header, while with an envelope
  it is still `-32020`;
  a missing or different `Mcp-Name` on `tools/call`, `resources/read` or
  `tasks/*` is `400 -32020`, and so is a modern request without
  `MCP-Protocol-Version` or `Mcp-Method`; an `initialize` with a modern
  header is `400 -32020`. A body that is no JSON-RPC message (`{}`, no
  `jsonrpc` member) and carries no modern signal is still answered by the
  legacy handler (`legacy-golden.test.ts`).
- Modern answers carry no `Mcp-Session-Id`; a notification answers `202`;
  `ping` and any method outside `CONSOLE_MODERN_METHODS` answer `404
  -32601`.
- `server/discover` is the same body for every bridge and person, makes
  no Console call, validates against the SDK's discover result schema
  and carries `ttlMs: 300000` and `cacheScope: "private"`; so do
  `tools/list` and the skills methods.
- Two consecutive `tools/list` answers for one caller are byte-identical.
- The SDK v2 client connects through the Worker handler with
  `versionNegotiation: {mode: "auto"}` (era modern) and in legacy mode
  (era legacy), lists and calls a read tool in both; a cloud run token
  still lists and calls on the legacy path.
- A telemetry write that fails does not fail the request, and its log
  line holds the request id, event type and error code only; events
  record `protocol_version` (the modern revision, or what a legacy request
  named, else null).
- A Console `status` the Worker does not render is `-32603`
  `unsupported_outcome` on the modern generation, and none of its fields
  reach the client (`console-modern.test.ts`).
- The Console accepts the `protocol` block, `requestState` (1 to 4096
  characters) and `inputResponses` (at most 8, `accept`, `decline` or
  `cancel`) and refuses a malformed one with `400 payload_invalid`; a body
  without them behaves as before. `tools/list` is sorted by operation id
  whatever order the registry gives (`src/server/mcp/console-tools.test.ts`).
- The pull request job "MCP Worker" runs `bun test workers/mcp/src` and
  the Worker typecheck; "MCP Worker bundle" runs `bun run
  mcp:worker:dry-run` and fails on `new Function` or `node:process` in the
  bundle, then `bun run mcp:worker:start-check`, which starts the entry
  in workerd (`wrangler dev --local`, a temporary config) and fails
  unless `GET /` answers `200` (`.github/workflows/ci.yml`,
  `scripts/mcp-worker-start-check.ts`). `wrangler check startup` and the
  dry run both passed the entry that workerd refused.
- The Worker's entry module exports only the default handler, classes
  and functions, and exports as classes the Durable Objects
  `wrangler.mcp.toml` binds (`workers/mcp/src/entry-exports.test.ts`).

## Confirmations

- A write without a token (route 1) runs nothing and returns `changes`,
  an `rmc2` `confirmationToken` and `expiresAt` (5 minutes).
- The token is bound to person, organization, bridge, OAuth client (from
  the caller's `tokenId`), operation, stage and the sha256 of the
  canonical input; key order does not matter. Another bridge, client,
  person, input or a forged signature is `confirmation_invalid`, an
  expired token `confirmation_expired`; neither runs
  (`src/server/mcp/console-tools.test.ts`).
- A token is consumed before its operation runs; a second use is
  `confirmation_used` and the operation ran once; two concurrent uses
  run it once (`src/server/mcp/confirmations.db.test.ts`). A run that
  fails still spent its token; a refused (mismatched or expired) token is
  not consumed (`src/server/mcp/console-tools.test.ts`). The token is
  spent in `runOperation`'s `beforeDispatch`, after the registry's own
  refusals: a confirm refused by the per-actor rate limit runs nothing and
  keeps its token, which confirms once the wait is over
  (`src/server/mcp/console-tools.test.ts`,
  `src/server/console/operations/registry.test.ts`).
- A small input of multi-byte text that would push the token over 4096
  characters is still previewed, with a token that does not carry `in`
  and a summary that says to confirm with the same arguments; a prepared
  input that does not fit is `400 payload_invalid` (`fieldErrors.input`),
  never `operation_unavailable` (`src/server/mcp/console-tools.test.ts`).
- The OAuth client is read from the caller's live token row of the same
  person and bridge; a refreshed token of the same client still confirms;
  a revoked token, a token of another bridge or person, or an unknown
  token id is `mcp_access_revoked` (`src/server/mcp/confirmations.db.test.ts`).
- An `rmc1` token is `confirmation_invalid`. A token-alone confirm of a
  token that carries `in` still works.
- The confirmed call runs with `confirmed: true` and
  `idempotencySeed` = the token id; `confirmationToken` never reaches
  the operation input.
- No new secret: confirmation keys derive from the Worker HMAC keys;
  the previous key id still verifies during rotation.
- The Worker's `operation_unavailable` text does not claim a confirmed
  call never applies twice; `confirmation_used` says the change may
  already have been applied.
- The confirmation error texts follow the route of the call. A modern
  request that declared `elicitation.form` (a bare `elicitation: {}`
  included) and answered a form (`requestState`/`inputResponses`, even
  with a `confirmationToken` argument next to them) gets texts for
  `confirmation_invalid`, `confirmation_expired` and `confirmation_used`
  that never mention `confirmationToken` or a preview; the same client's
  call that sent a `confirmationToken` argument and answered no form (the
  token of a preview with steps first, `ravi_pages_ship`) gets texts for
  `confirmation_invalid` and `confirmation_expired` that say to call
  again without `confirmationToken`; a modern request without the form
  keeps the route 1 texts byte for byte
  (`workers/mcp/src/console-modern.test.ts`), and the legacy generation
  too (`legacy-golden.test.ts`, `console-mode.test.ts`).
- Route 2 (`elicitation.form` declared, a person's bridge): `tools/list`
  gives writes no `confirmationToken` property and no token guidance; a
  write returns `input_required` and neither `content` nor
  `structuredContent` holds a token; `accept` with `confirm: true` runs
  exactly once (`via: "elicitation"`); `decline`, `cancel`, `false`, a
  non-boolean or no answer runs nothing and answers `declined`; a second
  retry is `confirmation_used`; changed arguments, a tampered, foreign or
  expired `requestState`, another OAuth client or bridge, or a client
  that no longer declares forms is refused and consumes nothing; a
  `confirmationToken` argument (even a valid preview token) is
  `confirmation_invalid`. A modern client without `elicitation.form`
  keeps the preview and token. A prepared input rides in the form's state
  and is what runs (`src/server/mcp/console-tools.test.ts`).
- Route 2, point 5: a form client's files-mode `ravi_pages_ship` (the
  real `preparePagesShipUpload`) answers the preview with the upload link
  and a token; the same arguments plus that token answer the form with
  the token as `requestState`, unspent, and a message without the link;
  `accept` runs the staged publish once, seeded by the upload session's
  token id, and a second retry is `confirmation_used`; the token alone,
  with other arguments or from another OAuth client is
  `confirmation_invalid` and spends nothing; a ship without files gets
  the form at once; a token client's preview keeps the `envio` line last
  (`src/server/mcp/console-tools.test.ts`,
  `src/server/console/operations/pages-ship.test.ts`).
- Route 2, point 5, the answer (second review, 2026-11-25): the answer
  repeats the call that opened the form with identical arguments, the
  same `confirmationToken` included, plus `requestState` and
  `inputResponses`: `accept` runs once (`via: "elicitation"`), a replay
  with or without the token is `confirmation_used`; `decline`, `cancel`
  and `confirm` false answer `declined`, run nothing and are final. A
  token next to the answer that is not the state (another preview's
  token of the same call, a non-token, a non-string), the right token
  with other arguments, another OAuth client or another person, and the
  state of a form no token opened copied into the arguments are
  `confirmation_invalid`, run nothing and spend nothing. The token that
  opens a form (`fo`) is `confirmation_invalid` on route 1 from a request
  without the form, before and after the answer; a route 1 preview's
  token (no `fo`) does not open a form and still confirms on route 1. An
  answer that leaves the token out still runs once. A signed `fo` other
  than `true`, or an `ot` on a stage `confirm` token, is
  `confirmation_invalid` (`src/server/mcp/console-tools.test.ts`).
- A `requestState` on a read, on the legacy generation, on a request
  that declared no elicitation, or on an agent run's bridge is
  `400 request_state_invalid` and runs nothing; an agent run's bridge
  never gets `input_required` and never consults a preflight
  (`src/server/mcp/console-tools.test.ts`).
- The Worker renders `input_required` rebuilt per mode and only for the
  modes the request declared; an undeclared mode, an unknown method or
  mode, a missing schema, a non-http(s) link, no request or more than 8,
  or a bad `requestState` is `-32603` `unsupported_outcome` with nothing
  of it in the answer; it renders `declined`, forwards `requestState`
  and `inputResponses` unchanged, answers a malformed one `-32602`
  without a Console call (per answer as the Console checks it: at most 8,
  keys of 1 to 64 characters, a known `action`, an object `content`; the
  wrapped `{method, result}` form is malformed), maps `request_state_invalid` to `-32602`, and
  renders `cloud_secret_missing` as a tool error on the modern
  generation only; the legacy generation forwards neither field and
  keeps its bytes (`workers/mcp/src/console-modern.test.ts`,
  `workers/mcp/src/legacy-golden.test.ts`).
- URL elicitation only for `ravi.actions.cursor.launch` and
  `ravi.actions.devin.start` with a missing secret, a modern request
  that declared `elicitation.url` and an owner or admin (other roles get
  `cloud_secret_missing` at once); the URL is on the Console origin,
  points to `/<org>/p/<projectId>/cloud/secrets`, has no query and holds
  no secret; the state is a 15-minute stage `secret` token; `accept`
  with the key now set moves on to the form (or the preview) with a new
  token; a secret still missing after `accept` is the
  `cloud_secret_missing` tool error, not a second URL request; `decline`
  is `declined`; a secret state never confirms the write itself
  (`src/server/console/operations/cloud-actions-mcp.test.ts`,
  `src/server/console/operations/cloud-actions.test.ts`).
- `actionSecretExists` and `readActionSecret`, loaded first in a fresh
  process (as on the `tools/call` route), reach the database instead of
  failing in the cloud agents import cycle ("Cannot access
  'secretRoutes' before initialization", which reached clients as
  `operation_unavailable`)
  (`src/server/console/operations/cloud-actions-secrets.test.ts`).
- The SDK v2 client with an elicitation handler completes both modes end
  to end through the Worker handler, and a declined form ends with
  nothing changed (`workers/mcp/src/console-modern.test.ts`).
- Audit of a confirmed run records `via` (`token` or `elicitation`), the
  `jti` and the OAuth client id, never the token, on the allowed and the
  denied event (`src/server/console/operations/registry.test.ts`).
- A files-mode `ravi.pages.ship` whose uploads are missing at the confirm
  says the token is used up and asks for a new preview; it never tells
  the agent to resend the same token.

## Tasks

- No task without the declared extension, on the legacy generation,
  without an OAuth client, on an agent run's bridge, before confirmation
  or for an operation without `mcpTask`; the synchronous result is then
  identical (`src/server/mcp/console-tasks.test.ts`, and on real rows
  `src/server/mcp/console-tasks.db.test.ts`). A run that already ended,
  an output that names no run, or a row that cannot be written answers
  the run's output; a replayed confirmation starts no second run or task.
- The Worker answers `tasks/update` and `tasks/cancel` with
  `resultType: "complete"` only on the Console's `acknowledged: true`; a
  `200` HTML page is `-32603 unsupported_outcome`. A Console `303` is
  never followed (`redirect: "manual"`, one call, `-32603
  console_unreachable`) (`workers/mcp/src/console-modern.test.ts`). On
  `tools/call` an unreachable Console and a `302` are the
  `operation_unavailable` tool result, recorded as `upstream_unavailable`,
  never `client_error` (`workers/mcp/src/console-mode.test.ts`). Every
  `route.ts` under `src/app/api/internal/mcp/console/` is a public auth
  path, so the proxy never sends the Worker's signed calls to sign-in
  (`src/lib/auth/public-paths.test.ts`).
- The `mcp_tasks` row exists before the creation result is returned;
  the task id is stored only as its SHA-256 (`console-tasks.db.test.ts`).
- `tasks/get`, `tasks/update` and `tasks/cancel` from another bridge,
  person or OAuth client answer `404 task_not_found`, the same as an
  unknown, malformed or expired id, and the Worker renders all of them
  as the same `-32602`; a revoked member gets `403 mcp_access_revoked`
  (`-32003`); an agent run's bridge and a token without an OAuth client
  get `task_not_found` (`console-tasks.test.ts`,
  `console-tasks.db.test.ts`, `workers/mcp/src/console-modern.test.ts`).
- Every cloud run status maps as the table in the spec says;
  `failed` and `budget_exceeded` runs give `completed` with
  `isError: true`; `stopped` gives `cancelled`; an unknown status stays
  `working`. Each poll reads the run through `ravi.cloud_agents.runs.get`
  as the person; its output is never stored; a `403`/`404` while the
  task is `working` fails the task for good, any other error fails that
  poll only
  (`console-tasks.test.ts`).
- A completed cloud run task follows its run: after a follow-up reopens
  the run the task stays `completed` with its `lastUpdatedAt`, its result
  is the run as read now and `isError` follows the run's status now; when
  the person can no longer read the run, `readConsoleMcpTask` rejects
  with that `403` and the task stays `completed`
  (`console-tasks.test.ts`).
- A `background` task spends its token before the answer and runs after
  it; past its lease it reads, and is stored, `failed` `interrupted`, and
  a late result is dropped; a cancel before dispatch runs nothing, and a
  result after a cancel does not overwrite it; the commit claim fails
  after a cancel or past the lease, and once it holds, a cancel or a poll
  that read the old lease changes nothing and the task completes with
  the work's output; a registry error is
  `completed` with a `tool_error` outcome, anything else `failed`
  `internal_error`, an outcome over 256 KiB `failed` `result_too_large`
  (`console-tasks.test.ts`, `console-tasks.db.test.ts`).
- `tasks/cancel` marks a working task `cancelled` and later `tasks/get`
  answers `cancelled` without reading the run; a cloud run behind it is
  not stopped; a finished task stays as it is.
- Task polling uses the 60 per minute bucket per bridge and OAuth
  client (`${bridge}:${client}:tasks:${minute}`), not the hourly client
  budget, and still counts in the bridge's minute budget; a spent bucket
  is `429` without a Console call; a body that is not JSON is still
  refused after the limits (`workers/mcp/src/console-modern.test.ts`).
- Results follow the `CreateTaskResult`, `DetailedTask` (`GetTaskResult`)
  and acknowledgement shapes of the ext-tasks 2026-07-28 schema, pinned
  in `workers/mcp/src/ext-tasks-v2.fixture.ts` from
  `@modelcontextprotocol/ext-tasks` 0.2.3; a completed task's inner
  `result` carries `resultType: "complete"`; a task answer the Worker
  cannot render (`input_required`, a completed task without an outcome, a
  failed one without an error) is `-32603` `unsupported_outcome`, and so
  is a task answer to a request that did not declare the extension.
- Telemetry of `tasks/*` records `tasks_get`, `tasks_update` and
  `tasks_cancel`, never the task id.
- The purge deletes expired `mcp_tasks` rows and `mcp_confirmations`
  rows a day past their expiry, nothing else, on the existing 03:00 cron,
  and runs when the usage rollup fails (`console-tasks.db.test.ts`,
  `console-modern.test.ts`); `bun run modules:check` passes with no new
  job entry; `src/server/mcp` imports no cloud agents code.
- Only `ravi.cloud_agents.runs.start` (`cloud_run`) and `ravi.pages.ship`
  (`background`) may carry `mcpTask` (`console-tasks.test.ts`).

## Skills

- Skills are served only through `ravi.library.skills.list|get|read` on
  surface `mcp_skills`, never in `tools/list` or `tools/call`
  (`src/server/console/operations/library-skills.test.ts`,
  `src/server/console/operations/registry.test.ts`).
- A member without access to project P never sees P's skills in list,
  get or read, and counts and paging do not reveal them; archived and
  unpublished items are absent; a skill whose frontmatter name is not
  its slug is left out (`library-skills.test.ts`, and on real rows
  `src/server/console/operations/library-skills.db.test.ts`).
- Every served entry validates against the SDK's skills list and get
  result schemas (`@modelcontextprotocol/core/ext/skills`); digest and
  size equal the sha256 and UTF-8 length of the text read back through
  the Worker, CRLF and non-ASCII files included.
- Without `mcp.console.skills.read`: an empty list, and `403
  insufficient_scope` naming that scope on get and read. Switch off: an
  empty list and `-32602` on get and read, the same answer as for an
  unpublished skill. An agent run's bridge: an empty list and
  `-32602` (`src/server/mcp/console-skills.test.ts`).
- The Worker relays `skills/list`, `skills/get` and `resources/read`
  with `resultType: "complete"` and the cache hints, answers a
  `resources/read` address that is not `skill://` with `-32602` without
  a Console call, never passes the Console's `skipped` count on, and
  records `skills_list`, `skills_get` and `resources_read`
  (`workers/mcp/src/console-modern.test.ts`).
- The SDK v2 skills client lists and reads with `verified: true` through
  the Worker handler (`src/server/mcp/console-skills.test.ts`).
- The organization switch is shown and changed only by owners and
  admins, and each change writes `mcp.skills_setting.changed`; the same
  value again writes nothing, and two changes at once write one event
  (`src/app/api/internal/mcp/settings/route.test.ts`,
  `src/server/mcp/org-settings.db.test.ts`,
  `src/features/modules/org-settings-panels.test.tsx`).

## Files

- The `x-mcp-file` variant of `ravi_pages_ship` is listed only to
  requests that declared `files.upload` (never to a form-only client, a
  legacy client or an agent run), and the marker is never on the schema
  root (`src/server/console/operations/pages-ship.test.ts`,
  `src/server/mcp/console-files.test.ts`).
- `upload_required` lists each file once; no target appears in
  `content` or `structuredContent` or telemetry; a target with a
  forbidden header, a non-https or userinfo URL, another method,
  `credentials` other than `omit`, an unknown or repeated `fileId` is
  never rendered (`503 upload_targets_unavailable` on the Console,
  `-32603 unsupported_outcome` on the Worker)
  (`src/server/console/operations/pages-ship.test.ts`,
  `src/server/mcp/console-files.test.ts`,
  `workers/mcp/src/console-modern.test.ts`).
- Targets are paired with files by the normalized manifest path: a
  percent-encoded path keeps its own file's id
  (`src/server/console/operations/pages-ship.test.ts`), and a
  percent-encoded path, a literal space and a non-ASCII name each get
  their own file's target after the confirmation
  (`src/server/mcp/console-files.test.ts`).
- The retry hands the finalize the manifest the session keeps, with its
  decoded paths (`src/server/mcp/console-files.test.ts`).
- The files precheck refuses, as `payload_invalid` on `paths`, a path
  whose decoded form would decode again differently (`100%25.css`,
  `a%2520.css`), and passes a path that decodes once to a stable form
  (`dark%20mode.css`) (`src/server/console/operations/pages-ship.test.ts`);
  through the tool call, both are refused before the person is asked,
  with no token, form, session or spent confirmation
  (`src/server/mcp/console-files.test.ts`).
- The stage `upload` token lives 60 minutes, carries the staged input
  and `cv`, never the file inputs; the upload session and its targets
  live 75 minutes, 15 past it, and a session found again keeps its own
  expiry
  (`src/server/mcp/console-files.test.ts`,
  `src/server/console/pages/publish.test.ts`).
- The retry after `upload_required` may repeat the call that got it: on
  route 1 its arguments include the `confirmationToken` that confirmed,
  and the stage `upload` state names that token by its digest (`ot`,
  never the token): with that very token the retry publishes once, and a
  replay with or without it is `-32602`; another preview's token of the
  same call, a non-token or a non-string next to it is `-32602` and
  spends nothing; a state the person confirmed in a form has no `ot` and
  takes no token (`src/server/mcp/console-files.test.ts`).
- A retry with changed arguments, from another principal or OAuth
  client, with any other token next to it, expired, tampered, or a second retry
  is `-32602`; missing or altered bytes are a tool error and nothing is
  published; the base64url digest round-trips to the stored hex, and a
  non-canonical digest is refused (`src/server/mcp/console-files.test.ts`,
  `src/server/console/operations/pages-ship.test.ts`).
- With tasks declared only the retry is a `background` task; a cancel
  before the work starts or while it runs, before the commit claim,
  publishes nothing and creates no default host; a cancel or a poll past
  the first lease after the claim leaves the task to complete with the
  published page (`src/server/mcp/console-files.test.ts`,
  `src/server/console/operations/pages-ship.test.ts`).
- Before the person is asked, a manifest the upload session would refuse
  (a duplicate or unsafe path, a file, total size or count over the
  limits) and `files` or `paths` sent as JSON text are `payload_invalid`:
  no token, form or session (`src/server/mcp/console-files.test.ts`,
  `src/server/console/operations/pages-ship.test.ts`); the Worker never
  renders targets for `files` it cannot read as an array
  (`workers/mcp/src/console-modern.test.ts`).
- FileInput without `data` from a client that did not declare
  `files.upload` is `400 capability_required`, rendered as HTTP `400`
  `-32021` with `requiredCapabilities`, and so is the retry after
  `upload_required` from a client that no longer declares `files.upload`,
  with elicitation or with no capability at all (never
  `request_state_invalid`); inline `data` is a tool error;
  the manifest form from a client that declared uploads is refused, so
  it never gets an upload link (`src/server/mcp/console-files.test.ts`,
  `workers/mcp/src/console-modern.test.ts`).
- Clients without the extension keep the `rpu1` upload link and its
  preview card unchanged (pinned card in
  `src/server/mcp/console-files.test.ts`).

## Capability classes & step-up

- Every tool exposed by the daemon declares a capability class in
  its MCP metadata (`x-ravi-capability-class`).
- Each bridge has an explicit `allowed_capability_classes_json`;
  default is `["read"]`.
- On the daemon endpoint, `tools/call` against a class outside the
  allowlist returns `code: -32002 capability_class_not_allowed` and
  audits `tool_call.denied`.
- On the Console endpoint, a `["read"]` bridge whose token holds the
  write scope lists no write, and a write call is a tool result with
  `isError: true` (`capability_class_not_allowed`) in both generations;
  the class is checked before the write scope and before any token, so
  a token previewed while the bridge allowed changes does not run;
  reads still run; a missing, empty or malformed stored value is
  `["read"]`; agent bridges (`["read","write"]`) are unchanged
  (`src/server/mcp/console-tools.test.ts`,
  `src/server/mcp/capability-classes.test.ts`). The Worker renders the
  refusal as that tool result, with no challenge, whose text says a
  member who can change the bridge's project turns on "Allow changes",
  not only a project admin (`workers/mcp/src/console-mode.test.ts`). `loadActiveMember` reads the
  stored classes, so a change applies on the next call
  (`src/server/mcp/bridge-classes.db.test.ts`).
- Turning a bridge's changes on needs `project.write` on the bridge's
  project, the access that creates a bridge with changes (organization
  owners, admins and developers, project admins and developers of that
  project; not viewers, billing, project viewers or another project's
  members); turning them off needs only `project.read` on that project
  (a project viewer may, a member outside it may not). It accepts only `["read"]` or `["read","write"]`, refuses a managed bridge
  (`409 bridge_managed`), a revoked one (`409 bridge_revoked`) and
  another organization's (`404 bridge_not_found`), and audits
  `mcp.bridge.classes_updated` with the old and new lists in the same
  transaction, once per actual change
  (`src/app/api/internal/mcp/bridges/[bridgeId]/route.test.ts`, CI step
  "MCP bridge routes"; real rows in
  `src/server/mcp/bridge-classes.db.test.ts`).
- The approve route drops `mcp.console.tools.write` for a bridge
  without `write`, and the consent screen lists it apart with the reason,
  naming who can turn "Allow changes" on (write access to the project,
  not only a project admin)
  (`src/app/api/internal/mcp/oauth/approve/route.test.ts`,
  `src/features/account/mcp-consent-screen.test.tsx`).
- Migration `0074` adds `write` only to active bridges that recorded a
  successful write tool call in the last 90 days (a refused one never
  counts), audits each bridge it changes once as `system` with the old
  and new lists, and running it twice changes nothing; run again after a
  person turned "Allow changes" off (and the bridge kept calling writes,
  refused and not), it leaves that bridge read-only and audits nothing
  (`src/server/mcp/migration-0074.db.test.ts`). From a fresh database and
  from each earlier version of the file, the final file ends with the
  same catalog, and a `5s` lock timeout ends a run that queues behind a
  reader of `mcp_bridge_events` (checked with `psql` on scratch databases
  for this review). The `5s` holds from the file's first statement, and
  after its last statement the transaction is back at the session's lock
  timeout, so a migration applied after it in the same run does not
  inherit it (`src/server/mcp/migration-0074.db.test.ts`).
- The "Allow changes" and skills switches refuse a request that is not
  same-origin (`403 forbidden`) before the workspace is read, and refuse
  turning either on from an impersonated session (`403 impersonation`)
  while turning it off stays open
  (`src/server/mcp/settings-request.test.ts`,
  `src/app/api/internal/mcp/bridges/[bridgeId]/route.test.ts`,
  `src/app/api/internal/mcp/settings/route.test.ts`).
- Destructive tool calls without `X-Ravi-Step-Up` header return
  `code: -32003 stepup_required` with a `challenge_url`.
- Step-up tokens are 5-minute TTL, single-use, factor-bound, scoped
  to the capability class of the original call.

## Rate limiting

- Per-(bridge, minute) and per-(oauth_client, hour) counters live in
  Durable Objects and survive Worker isolate cold starts.
- Exceeding the limit returns HTTP `429 mcp_rate_limited` and records
  a `rate_limited` event with bridge_id + oauth_client_id.
- Defaults: 120 per minute per bridge, 600 per hour per OAuth client,
  60 per minute per bridge and OAuth client for `tasks/*`, 30 OAuth
  registrations and authorizes per minute per bridge.
- A `429` of the 2026-07-28 generation carries `Retry-After` up to the
  end of the exceeded clock window (minute, or hour for the hourly client
  budget); the legacy generation's `429` has none and its body is
  unchanged; the `rate_limited` event records the revision the request
  named (`workers/mcp/src/console-modern.test.ts`).
- Anomaly heuristics (multi-IP same client, p95 burst) emit alerts
  without blocking.

## Session ids

- `Mcp-Session-Id` is generated from 256-bit CSPRNG and encoded as
  base64url. Sequential or predictable values are rejected at lint
  time and never reach production.
- Session ids are not persisted to Postgres; they live only in a DO
  keyed by bridge for the duration of the transport session.

## Bridge URL rotation

- URL tokens are 256-bit CSPRNG, base32-encoded (lowercase, no
  padding).
- A daily Worker cron rotates tokens older than 90 days with a 24-
  hour overlap window. Old + new tokens both serve traffic in the
  overlap.
- After overlap expiry, the old token returns 401
  `bridge_url_revoked` and clients must reconnect with the new URL.
- Manual rotation (`ravi bridges rotate-url <id>`) bypasses the
  overlap for emergency revocation.

## Transport

- Streamable HTTP transport is the primary path:
  POST/GET/DELETE `mcp.ravi.so/{token}/mcp`.
- On the daemon endpoint, `Mcp-Session-Id` header is required on every
  request after initialize. On the Console endpoint the 2026-07-28
  generation is stateless and sends no session id.
- SSE-only fallback works for legacy MCP clients and is flagged as
  fallback in telemetry.

## Daemon offline

- Requests that arrive while the daemon is offline persist in the
  `RAVI_MCP` JetStream WorkQueue for up to 5 minutes.
- The Worker returns a JSON-RPC error `code: -32001, message:
  "agent_warming"` with `{ retry_after_ms, queued: true }` inside 3s.
- `tools/list` calls return the cached tool inventory from
  `mcp_bridges.cached_tools_json` with `stale: true` metadata.
- When the daemon reconnects, it drains the WorkQueue and responses
  flow normally.

## Telemetry

- Every connect, initialize, tools_list, tools_call, resources_read,
  prompts_get, disconnect, error, daemon_offline, rate_limited,
  discover, skills_list, skills_get, tasks_get, tasks_update and
  tasks_cancel event lands in `mcp_bridge_events`. An HTTP `401`, `403`,
  `404` or `405` thrown before a method has an outcome lands nowhere,
  the same for every method (SPEC, Telemetry, known gaps).
- Events never include tool arguments, response bodies, or PII
  derived from responses. Sizes, durations, ids, and status class
  only.
- The daily `mcp_bridge_usage` roll-up matches the sum of the
  underlying events.
- `cost_estimate_usd` is computed from declared model + pricing
  table; absence of the model field results in null cost, not zero.

## Lifecycle

- An admin project move takes the project's `mcp_tasks` and
  `mcp_confirmations` to the target organization through their bridge,
  reports their counts, and leaves other projects' rows
  (`src/server/mcp/module.db.test.ts`).

- Bridge revocation cascades: bridge row → all OAuth clients and
  tokens revoked → future MCP calls return 401 `bridge_revoked`.
- Audit captures bridge.created/revoked/paused/url_rotated,
  bridge.allowlist_changed, bridge.classes_updated,
  skills_setting.changed, oauth_client.registered/revoked,
  oauth_token.issued/refreshed/revoked, consent_granted/consent_denied,
  tool_call.denied (with reason), stepup.issued/consumed/expired.

## CLI / UI

- `ravi bridges create` requires `--project` (or RAVI_PROJECT or
  single project) and returns the URL the user pastes into a client.
- `ravi bridges usage <id> --since 24h` totals match the
  `mcp_bridge_usage` roll-up row(s).
- Console `/p/{id}/bridges` lists bridges with status, last used,
  calls/24h, est cost/24h.
- The OAuth consent page identifies the bridge name, the requesting
  client_name, and the requested scopes before approval.
- The bridges panel names a client metadata document client by its
  `client_id` host (with when the document was read) and a dynamically
  registered one by its own name marked not verified; the read model
  never carries the secret hash or the redirect URIs, and reads an
  unknown stored kind as `dcr` (`src/server/mcp/read-model.test.ts`,
  `src/features/mcp/bridge-details.test.tsx`, CI step "MCP consent screen
  and bridges panel").
- The panel's "console mcp" card names the `/console/mcp` URL, both
  generations, the three Console scopes with the consent screen's copy
  (the write scope with its groups), who turns "Allow changes" on and
  off, and links the skills switch in Organization settings
  (`src/features/mcp/bridge-details.test.tsx`).

## Billing integrity (pre-billing)

- `cost_estimate_usd` is treated as forecast, never an invoice.
- Before billing flips on, at least one of these MUST land: server-
  side model registry attestation OR token-count cross-check against
  provider audit logs OR independent byte-size measurement floor.
- Tool-spam loops are absorbed by the rate limiter and surfaced by
  the anomaly heuristic.

## Out of scope (v1)

- `sampling/createMessage` (would require client-side LLM callback).
- Multi-replica daemon failover (one daemon per installation, JetStream
  retention covers transient outages).
- Real billing invoices (telemetry + cost estimate only).
- Custom hostnames for bridges (`mcp.ravi.so/{token}` only).
- Server-initiated streams, `listChanged` notifications,
  `subscriptions/listen` and task notifications on the Console endpoint.
- `resources/directory/read`, file downloads, and tasks that ask for
  input (`input_required` task status).
- A stored per-token `resource` (audience) column; binding is bridge +
  scope family.
- Console-mode calls of the MCP Worker resolve their URL with `consoleEndpoint`
  on `RAVI_CONSOLE_BASE_URL`: a path prefix on the base is kept, the HMAC signs
  the bare route path, and a result on another origin is refused before the
  request. Guard: `workers/mcp/src/console-mode.test.ts` and
  `workers/pages/src/console-endpoint.test.ts`.
