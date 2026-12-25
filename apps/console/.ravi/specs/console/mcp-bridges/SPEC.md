---
id: console/mcp-bridges
title: "Ravi MCP Bridges"
kind: capability
domain: console
capability: mcp-bridges
tags:
  - mcp
  - bridge
  - omni
  - oauth
  - telemetry
  - billing
  - core
  - elicitation
  - tasks
  - skills
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi MCP Bridges

## Intent

An MCP bridge exposes a Ravi-local agent session to any external MCP
client (Claude Desktop, Cursor, Continue, ChatGPT desktop, custom
clients) via a single hosted URL on `mcp.ravi.so`. The bridge is a
first-class core primitive of Ravi: it sits alongside agent-inbox,
connectors, and watches, and it is the mechanism by which third-party
LLM hosts can use a user's Ravi agent without the user opening a Ravi
surface directly.

Every byte through a bridge is observable server-side: tool calls,
tokens, models, latencies, and per-client identity are persisted as
discrete telemetry events that aggregate into per-day usage roll-ups.
This is the substrate for future per-call / per-token billing.

## Non-Goals

- This spec does NOT redefine the MCP protocol itself. It treats the
  MCP wire format as an external contract that may evolve; the bridge
  adapts when the spec moves.
- This spec does NOT cover client-side MCP UX (how Claude Desktop or
  Cursor renders tools). It only covers the server side.
- This spec does NOT cover MCP server *content* (which tools, prompts,
  resources are offered) on the daemon path. Those come from the agent
  the bridge routes to. The Console mode (below) serves the Console
  operation registry (`console/operations`); this spec owns how it is
  exposed, not what each operation does.
- This spec does NOT replace `console/connectors` or
  `console/watches`. Those expose data INTO Ravi; bridges expose Ravi
  OUT to other LLM hosts.

## Architecture

```text
External MCP client                       Ravi
(Claude Desktop, Cursor, …)
        │
        │ HTTPS (streamable HTTP / SSE)
        ▼
+----------------------------+
| Worker `ravi-mcp`          |
| mcp.ravi.so                |
| - validates OAuth token    |
| - resolves bridge          |
| - publishes to NATS        |
| - relays response          |
| - records telemetry events |
+----------------------------+
        │             ▲
        │ NATS        │ NATS
        ▼             │
+----------------------------+
| Daemon local (user)        |
| `McpBridgeRunner`          |
| - subscribes per bridge    |
| - dispatches to session    |
| - publishes response chunks|
+----------------------------+
```

Console + Postgres hold the durable model: bridges, OAuth clients,
OAuth tokens, telemetry events, usage roll-ups. The Worker is a thin
stateless relay between MCP clients and the daemon. Vercel never sees
a bridge plaintext token; the Worker is the only runtime that opens
the request stream.

## Identity & Scope Model

A bridge is an **omni channel of kind `mcp`**. Reusing the existing
Ravi omni surface means a bridge has the same primitives as a
WhatsApp/Matrix channel:

- `channel` row with `kind = "mcp"`.
- `session` row owned by the bridge — every MCP request lands on this
  session, every response is emitted from it. This is the bridge's
  routing target. Sessions can be reused or created on demand at
  bridge create time.
- `contact` (or `external_principal`) per MCP client identity, so the
  bridge can distinguish "Claude Desktop on my laptop" from "Cursor
  on my workstation" inside the same bridge.

Bridges are **project-scoped** (`mcp_bridges.project_id NOT NULL`).
The same user can hold N bridges across N projects, including more
than one bridge per project (for example: one per agent persona).

### MCP client identity ↔ Ravi identity

The bridge issues per-client OAuth credentials (see below). Every
MCP client that completes the OAuth dance against a bridge gets:

- A `mcp_oauth_clients.id` (dynamic registration, or a client metadata
  document; see "Client metadata documents").
- An `mcp_oauth_tokens` row with `subject_principal_id` linked to a
  Ravi contact/external_principal so calls from that client carry an
  identifiable subject in audit and telemetry.

Two clients (same Claude Desktop installed on different machines) get
two distinct registrations. Revoking one device does not affect the
other.

## OAuth 2.1 (MCP authorization)

The bridge implements the MCP authorization profile (OAuth 2.1 +
RFC 7591 dynamic client registration + PKCE mandatory).

Endpoints exposed under `mcp.ravi.so`:

```text
GET  /.well-known/oauth-authorization-server                       # shared issuer (RFC 8414)
GET  /.well-known/oauth-authorization-server/{bridge_token}        # per-bridge issuer
GET  /.well-known/oauth-protected-resource                         # host (RFC 9728)
GET  /.well-known/oauth-protected-resource/{bridge_token}/mcp          # daemon bridge resource
GET  /.well-known/oauth-protected-resource/{bridge_token}/console/mcp  # Console mode resource
POST /oauth/mcp/register
GET  /oauth/mcp/authorize
POST /oauth/mcp/token
POST /oauth/mcp/revoke
```

### Discovery for standard MCP clients

A client starts from the MCP server URL only. The chain MUST work with
no Ravi-specific knowledge:

1. An unauthenticated request to `/{bridge_token}/mcp` or
   `/{bridge_token}/console/mcp` returns `401` with
   `WWW-Authenticate: Bearer resource_metadata="<that resource's
   RFC 9728 URL>"` (plus `error="invalid_token"` when a token was sent
   and rejected).
2. The protected resource metadata names `resource` (the exact MCP
   server URL), `authorization_servers: ["{base}/{bridge_token}"]`,
   that resource's `scopes_supported` and
   `bearer_methods_supported: ["header"]`.
3. The per-bridge issuer metadata
   (`/.well-known/oauth-authorization-server/{bridge_token}`) has
   `issuer = {base}/{bridge_token}`, the shared token and revoke
   endpoints, `registration_endpoint =
   {base}/oauth/mcp/register?bridge_token={bridge_token}` so dynamic
   registration lands on the right bridge, `authorization_endpoint =
   {base}/oauth/mcp/authorize?bridge_token={bridge_token}` so the
   issuer of every authorization response is known (see "Issuer in the
   authorization response"), `authorization_response_iss_parameter_supported:
   true` and `client_id_metadata_document_supported: true`. The shared
   issuer document (`/.well-known/oauth-authorization-server`) keeps
   `authorization_endpoint = {base}/oauth/mcp/authorize` and advertises
   neither flag.

Metadata responses are static (no database lookup); they never reveal
whether a bridge token exists.

### Client metadata documents (CIMD)

Besides dynamic registration (RFC 7591), a client may identify itself
with a client metadata document: its `client_id` is an `https` URL with a
path, and the document at that URL describes it.

- A `client_id` written as a URL (`scheme://...`) is always treated as a
  document URL; registration ids (`mcp_client_...`) and cloud run ids
  never contain `://`.
- Accepted only when the bridge is known on the authorize request
  (`bridge_token` or `resource`); otherwise `400 payload_invalid`, the
  answer the authorize endpoint already gives an unknown client. Nothing
  is fetched before the bridge is known.
- The Worker fetches the document (`workers/mcp/src/cimd.ts`,
  `fetchClientMetadata`): `https` on port 443 only, at most 2048
  characters, in canonical form (`new URL(id).href === id`), with a path,
  no credentials and no fragment; no IP literal host, and no local host
  name (`localhost`, `*.localhost`, `*.local`, or a name without a dot);
  `redirect: "manual"` with any 3xx an error, a 3 s timeout covering the
  body, at most 16 KiB (declared or read), UTF-8 JSON object. The
  document's `client_id` MUST equal the URL exactly; `redirect_uris` (1 to
  20 URLs, each registrable: see "Redirect URIs") and `client_name` (at most 200 characters) are required;
  `token_endpoint_auth_method`, when present, MUST be `none` (the client
  is public); the request's `redirect_uri` MUST be listed. A loopback redirect
  (`http://127.0.0.1`, `http://[::1]`, `http://localhost`) matches a
  listed one whatever its port (RFC 8252 section 7.3); scheme, host and
  path must match exactly. Any failure is `400 payload_invalid` and no
  row is written.
- The client is stored per bridge: `mcp_oauth_clients` is unique on
  `(bridge_id, client_id)`, the row has `registration_kind = 'cimd'` and
  `metadata_fetched_at`, and the document is fetched again when that is
  older than 24 hours, or when the stored copy does not list the
  request's `redirect_uri` (the app may have added it) and was read more
  than 5 minutes ago (`CIMD_REREAD_COOLDOWN_MS`); within those 5 minutes
  an unlisted redirect is `400 payload_invalid` without a fetch. A
  re-read of a stored client that is still refused stores the document
  just read (the same row, `metadata_fetched_at` moved), so the next
  unlisted redirect waits out a new cooldown: refusals of a stored client
  cost at most one read per 5 minutes. A client that is not stored gets a
  row only when its document lists the redirect, so a refused request for
  an unknown URL writes nothing; such a URL, and a stored client whose
  document cannot be read, has no cooldown. What bounds every read is the
  bridge's `metadata_fetch` budget (30 a minute, see "Rate Limiting"),
  spent just before each read: whoever holds the bridge URL can make the
  Worker read up to 30 URLs of its choice a minute per bridge, within the
  fetch bounds above, and no more. Client names, from a document or a
  registration, are stored without control, format (bidi overrides and
  isolates, zero-width) or line and paragraph separator characters, then
  trimmed (`cleanClientName`); a document left with no name is refused,
  a registration gets `MCP Client`. One URL used on
  two bridges gives two rows. The store never overwrites a dynamic
  registration row of the same bridge and `client_id`.
- Clients from dynamic registration (`registration_kind = 'dcr'`) keep
  today's exact redirect match; looking a client up by its `client_id`
  for dynamic registration only matches `dcr` rows.
- The token endpoint resolves a URL `client_id` through the
  authorization row (code hash) or the refresh token row and compares
  it; a code or refresh token exchanged under another `client_id` is
  `401 mcp_unauthorized`, as a mismatched client is today.
- The consent screen names a CIMD client by its URL's host (heading and
  scope copy). Its App row shows the whole address the document was read
  from (scheme, host, path; `mcpConsentClientAddress`), saying that the
  description was read from this address, which is all the address
  vouches for, and "It calls itself {client_name}": on a host many people
  publish under (a code host, a gist) the host alone vouches for nothing.
  A dynamically registered client is named by its name, marked "Name
  given by the app, not verified". The consent page and the approve route apply the
  same redirect rule as the Worker (`src/server/mcp/oauth-clients.ts`).
  The approve route accepts a `clientId` of up to 2048 characters.

### Redirect URIs

The consent form sends the person's browser to the client's redirect on
the Console's own origin (`window.location.assign`), so a redirect is
also a place where script could run. One rule, written twice and kept
equal by a test (`src/lib/mcp-redirect-uri.ts`, `workers/mcp/src/cimd.ts`,
`src/server/mcp/oauth-clients.test.ts`):

- **Registrable** (dynamic registration and every `redirect_uris` entry
  of a client metadata document; 2026-11-25, review of C6): an absolute
  URL that is `https`, `http` only on a loopback host (`127.0.0.1`,
  `[::1]`, `localhost`, RFC 8252 section 7.3), or a private-use scheme of
  a native app (`com.example.app:/cb`, `cursor://...`, RFC 8252 section
  7.1). `javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `about:`,
  `filesystem:` and `view-source:` never are. Anything else is `400
  payload_invalid` and nothing is stored.
- **Safe to navigate to** (the Worker's authorize check, the consent page,
  the approve route's body schema and the consent form right before it
  navigates): an absolute URL whose scheme is none of those eight. This
  also covers rows registered before the registration rule existed; a
  plain `http` redirect off loopback registered then keeps working,
  without `iss` (next section).

### Issuer in the authorization response (RFC 9207)

A client that sees `authorization_response_iss_parameter_supported`
MUST reject a response without `iss`, so the issuer is known on every
authorize request of a client that saw the flag:

- The bridge comes from `bridge_token` (which MUST name the bridge the
  client is registered on; an unknown one or another bridge's is `400
  payload_invalid`) or from `resource`.
- `iss = {base}/{bridge_token}` (with only `resource`, that resource's
  token) is passed to the Console authorize page. An `iss` on the
  client's request is never passed on, and `bridge_token` itself is not
  forwarded (it travels inside `iss`). The consent page refuses (404) an
  `iss` that is not the bridge's.
  The approve route checks that `sha256(token)` equals the bridge's
  `bridge_token_hash` or `previous_bridge_token_hash`, refuses a forged
  `iss`, and appends `iss` next to `code` and `state` in the redirect.
  A stored redirect that is not registrable (plain `http` off loopback,
  kept from before the registration rule) gets `code` and `state` but no
  `iss`, so the bridge token never crosses plain http; such a client
  keeps signing in unless it requires `iss`. A client that honours the
  flag (the SDK v2 clients do) refuses that response after the person has
  allowed, and must register an https or loopback redirect; on the
  Console the sign-in looks allowed and the code is never redeemed.
- With neither `bridge_token` nor `resource` (a client holding the old
  shared metadata, which never advertised the flag) no `iss` is added.
- Consequence, accepted with the per-bridge issuer: the bridge token is
  part of `iss`, so it now also reaches the client's callback URL, never
  a plain `http` one off loopback (for a web client, its server logs,
  history and `Referer`), where before it
  reached only the Console's own URLs. The client already holds the token
  and the token alone grants no data (it opens registration and consent
  only), but callback logs must be treated as holding the bridge URL:
  rotate the URL ("Bridge URL Token Rotation") if they leak. An issuer that
  does not embed the token is left to a later revision.

### Resource indicators (RFC 8707)

- `authorize` and `token` (authorization_code and refresh_token) accept
  `resource`. When present it MUST be one of the two MCP server URLs of
  the bridge the client registered on (`{base}/{bridge_token}/mcp` or
  `{base}/{bridge_token}/console/mcp`); anything else is `400
  invalid_target` and no code or token is issued.
- Tokens are always bound to one bridge (`mcp_oauth_tokens.bridge_id`,
  org and project) and are rejected on any other bridge URL.
- With a `resource`, the issued token keeps only the scopes that
  resource accepts: Console scopes are dropped from a daemon-bridge
  token and daemon scopes from a Console token (plus the mandatory
  `mcp.bridge.connect`). The narrowed set is what is stored, so its
  refresh token stays narrowed; a client that needs both servers
  authorizes each.
- `authorize` with a Console `resource` and no `scope` requests
  `mcp.console.tools.read`.
- There is no per-token `resource` column today; binding is bridge +
  scope family. A stored audience column is a possible future
  tightening, not v1.

### Scopes

Bridges advertise a granular scope set so a client registers only the
permissions it actually needs. Clients MUST request the subset they
will use; the consent screen MUST show the requested set verbatim;
the access token MUST be denied any operation outside its granted
scope.

```text
mcp.bridge.connect            # mandatory; covers initialize + capabilities + ping
mcp.bridge.tools.read          # tools/list (cached or live)
mcp.bridge.tools.invoke        # tools/call on tools tagged read or write
mcp.bridge.tools.invoke_destructive  # tools/call on tools tagged destructive
mcp.bridge.resources.read      # resources/list, resources/read, resources/subscribe
mcp.bridge.prompts.read        # prompts/list, prompts/get

mcp.console.tools.read         # Console mode: every request, tools/list, read operations, tasks/*
mcp.console.tools.write        # Console mode: write operations, always confirmed by the person
mcp.console.skills.read        # Console mode: skills/list, skills/get, resources/read of skill files
```

`mcp.bridge.*` scopes grant nothing on the Console endpoint and
`mcp.console.*` scopes grant nothing on the daemon endpoint beyond the
mandatory `mcp.bridge.connect`. The consent screen MUST describe the
Console scopes as acting in the Console as the person (their own
projects, Pages and Bases access), not as using the bridge's agent.

The Console scopes are listed by the Worker (`CONSOLE_SCOPES`,
`CONSOLE_RESOURCE_SCOPES` and the supported set in
`workers/mcp/src/oauth.ts`, so the Console resource's
`scopes_supported` and the issuer metadata name all three) and by the
Console in one catalog, `src/server/mcp/scopes.ts` (id, resource, text,
caution). The approve route takes its supported scopes from that catalog
and the consent screen its copy; a parity test keeps the Worker list and
the catalog equal.

- The consent copy of `mcp.console.tools.write` lists what the writes do,
  from `WRITE_CONSENT_GROUPS` keyed by operation id prefix (a prefix ends
  at a `.`, so `ravi.bases.` never matches `ravi.basesx.*`): Bases
  (`ravi.bases.`: create bases, properties, views and charts; add, change
  and archive rows; fill agent columns), Pages (`ravi.pages.`: publish
  pages, public ones included; reply to comments and mark them read), Mail
  (`ravi.mail.`: send email from the projects' mailboxes), Messages
  (`ravi.channels.`, `ravi.inbox.`: post to channels and agent inboxes),
  Cloud agents (`ravi.cloud_agents.`: start runs that spend the
  organization's budget; message and stop runs; answer questions and
  approvals), External agents (`ravi.actions.`: Cursor and Devin jobs),
  and Library and feedback (`ravi.library.`, `ravi.feedback.`,
  `ravi.bugs.`: propose Library items, send feedback, report bugs and
  comment on them). Every MCP write of the registry maps to exactly one
  group; a test fails on a write that maps to none or to two, so a new
  write cannot reach a client under copy that does not name it. The same
  test pins which writes each group holds, so a write added under an
  existing prefix also fails it until its group's copy is read again.
  The write scope's caution says that before each change the client is
  asked to show the person what will change and to go ahead only on their
  agreement; it does not promise that the Console itself sees the
  person agree, since a token client confirms with the token.
- `mcp.console.skills.read`: "Offer your organization's published Library
  skills to {client} as instructions it may follow", with the caution "A
  skill can tell {client} to run tools or code." Granting it does nothing
  on the legacy generation, which serves no skills.
- `authorize` with a Console `resource` and no `scope` still requests
  only `mcp.console.tools.read`. Tokens issued before the skills scope
  existed are not pushed into a new consent: they get an empty skills
  list (see "Skills").

A read-only LLM host that only wants to surface what the agent offers
registers with `connect + tools.read + resources.read + prompts.read`
and is structurally incapable of invoking anything. Destructive
calls require BOTH `tools.invoke_destructive` AND step-up auth (see
"Tool Capability Classes" below).

Required behaviour:

1. **Discovery** (`/.well-known/oauth-authorization-server`): returns
   the issuer, supported grant types
   (`authorization_code`, `refresh_token`), the registration endpoint,
   PKCE methods (`S256`), and the supported scopes
   (`mcp.bridge.use` minimum).
2. **Dynamic Client Registration** (RFC 7591): clients POST their
   `client_name`, `redirect_uris`, and software metadata; the bridge
   returns `client_id` + (optional, public clients omit)
   `client_secret`. The `mcp_oauth_clients` row is persisted with FK
   to a specific bridge so registrations cannot drift across bridges.
3. **Authorization Endpoint**: redirects the browser to the Console
   user authorization page (`console.ravi.bot/mcp/authorize?...`),
   which:
   - Verifies the active Console session (`getConsoleAuthState`).
   - Verifies the actor has project access to the bridge.
   - Shows a consent screen identifying the bridge, the requesting
     client, and the requested scopes.
   - On approval, redirects back to the client's `redirect_uri` with
     a single-use `code` (PKCE-bound, 5-minute TTL,
     `code_challenge_method=S256` required).
4. **Token Endpoint**: exchanges `code` (+ `code_verifier`) for an
   access token (TTL 1h) and refresh token (TTL 30 days, rotated on
   each refresh). Tokens are persisted only as SHA-256 hashes. Its
   errors are the Worker's JSON errors (`{error, requestId}`, no
   `error_description`, no challenge header): `400 payload_invalid` for
   a missing or unsupported `grant_type` and for a missing `code`,
   `redirect_uri`, `code_verifier` or `refresh_token`; `401
   mcp_unauthorized` for a missing `client_id`, an unknown client or a
   wrong client secret, a code that is unknown, used, expired, of
   another client or for another `redirect_uri`, a PKCE mismatch, and a
   refresh token that is unknown, revoked, expired, of another client or
   already rotated; `400 invalid_target` for a `resource` that is not an
   MCP server of this host or of the grant's bridge. RFC 6749 section 5.2
   answers a bad grant with `400 invalid_grant`; the `401` is kept
   because existing clients see it today (a follow-up).
5. **Revoke Endpoint**: revokes a token by hash. Bridge owner can
   also bulk-revoke from Console UI; that operation marks all
   `mcp_oauth_tokens.revoked_at` for the bridge.

Plaintext tokens MUST NOT be logged, audited, or persisted; only the
hash lives in Postgres. Tokens travel only inside the MCP transport
boundary.

## Tool Capability Classes & Step-up Auth

Every tool exposed through a bridge MUST declare a capability class:

```text
read         # idempotent, observation-only (gmail.message.list)
write        # mutation, recoverable (gcal.event.create, draft.save)
destructive  # mutation with external side effect, hard to undo
             # (gmail.message.send, gcal.event.delete, gdrive.file.delete)
```

On the daemon endpoint the class is declared on the daemon side as part
of the tool's MCP metadata (`x-ravi-capability-class`). The bridge owner
sees the classes on the bridge detail page and chooses a per-bridge
allowlist:

```text
mcp_bridges.allowed_capability_classes_json
  # default = ["read"]
  # explicit opt-in to ["read","write"] or ["read","write","destructive"]
```

On the daemon endpoint, calls outside the allowlist return `code: -32002,
message: "capability_class_not_allowed"` and audit a `tool_call.denied`
event with the denial reason.

### Capability classes on the Console endpoint (enforced)

The Console endpoint enforces the same column, in the Console, for every
client generation:

- The Console reads `allowed_capability_classes_json` with the
  membership (`loadActiveMember`). A missing, empty or malformed value is
  `["read"]`, and unknown entries are dropped
  (`normalizeCapabilityClasses`, `src/server/mcp/capability-classes.ts`,
  the one reading shared by the endpoint, the consent and the panel).
  Operation classes are `read` and `write`; no Console operation is
  `destructive`.
- `tools/list` omits every write when the bridge lacks `write`, whatever
  the token's scopes.
- A write `tools/call` on such a bridge runs nothing and answers `403
  capability_class_not_allowed`, checked right after the operation is
  found and before the write scope, a confirmation token or an agent
  run's approval: no scope, preview or approval can change it, and a
  client is never sent to ask the person for a scope the bridge would
  still refuse. A token previewed while the bridge allowed changes does
  not run once it no longer does. The Worker renders it as a tool result
  with `isError: true` in both generations (`This bridge does not allow
  changes; a member who can change the bridge's project can turn on
  "Allow changes" in its bridge settings. Nothing changed.`), not as
  `-32002`: write access to the project turns it on (see below), not only
  a project admin. Reads are unaffected.
- Bridges created in the bridges panel and by the cloud agents module get
  `["read","write"]`; bridges created without classes (CLI or API) get
  `["read"]`. Agent bridges keep `["read","write"]`, so their behaviour is
  unchanged; one stored without `write` is refused like a person's.
- Migration `0074` keeps today's behaviour for bridges in use: it adds
  `write` to each active bridge whose stored classes lack it and that
  recorded a successful (`status_class = 'ok'`) `tools_call` event of a
  write tool (its MCP tool name or its dotted id) in the last 90 days.
  Every other bridge is enforced as stored; a refused write call
  (`client_error`) never counts. The backfill is one-shot per bridge, so
  the file is safe to run again (a re-stamped journal `when`, a lost
  migrator record, a revert and reland): each bridge it changes gets an
  `mcp.bridge.classes_updated` audit event (`actor_type` `system`,
  `metadata_json.source` `migration.0074`, old and new lists), and a
  bridge that has any such event (the backfill's, or a person's "Allow
  changes" switch) is never touched by it again. A run after the first
  therefore never gives `write` back to a bridge whose owner turned it
  off. The 90-day window is measured when the file runs: the first build
  that migrates the production database runs it (see "Deploy order").
- Who may change the classes, behind the `console.connectors` feature
  and decided on the bridge's project: turning changes on takes write
  access to that project (`project.write`: organization owners, admins
  and developers, and the project's `project_admin` and `developer`
  members), the same access that creates a bridge with changes allowed
  (`POST /api/internal/mcp/bridges/create`), so the switch never grants
  more than creating a new bridge would. Turning them off only takes
  authority away and takes read access to the project (`project.read`,
  project viewers included; revoking a bridge needs no more), so whoever
  created a bridge can always reduce it to reads.
  `PATCH /api/internal/mcp/bridges/[bridgeId]` takes
  `{allowedCapabilityClasses}`, exactly `["read"]` or `["read","write"]`
  in that order and nothing else (strict Zod; anything else is `400
  payload_invalid`). In one transaction it locks the bridge row, decides
  the permission on that row's project, writes the classes and audits
  `mcp.bridge.classes_updated` (`target_type` `mcp_bridge`, `before_json`
  and `after_json` holding the old and new lists); setting the value the
  bridge already has answers `200` with `changed: false` and audits
  nothing. Answers: `200 {status: "ok", bridgeId,
  allowedCapabilityClasses, changed}`, `401 unauthorized`, `403
  bridge_forbidden`, `404 bridge_not_found` (unknown, another
  organization's, or an id that is not a uuid), `409 bridge_managed` (a
  bridge a module manages for its agent runs keeps the classes its module
  gave it) and `409 bridge_revoked`. Handler:
  `src/server/mcp/bridge-classes.ts`; write: `updateBridgeCapabilityClasses`
  (`src/server/mcp/write.ts`). Like the Console's other routes that grant
  authority, the route takes the change only from the Console's own pages
  (`isTrustedConsolePost`; otherwise `403 forbidden`), and turning changes
  on from an impersonated session (`initialAuth.impersonator`) is `403
  impersonation`; turning them off stays open to it
  (`src/server/mcp/settings-request.ts`).
- The bridges panel shows it as an "Allow changes" switch on the selected
  bridge; a managed bridge shows a note instead. For a member without
  write access to the project the switch is disabled while it is off
  (they may still turn it off). The bridge list and
  detail carry the classes as enforced and `managed` (the metadata names
  a `kind`).
- The consent page and the approve route drop `mcp.console.tools.write`
  from the requested scopes when the bridge lacks `write`
  (`scopesGrantableOnBridge`, `src/server/mcp/scopes.ts`). The consent
  screen lists it apart under "It will not be able to", says the bridge
  only allows reading and that a member who can change the project (an
  owner, admin or developer, or a project admin or developer) can turn on
  "Allow changes", and the consent form sends only the scopes granted. Tokens
  issued before a bridge was set to read only keep their scopes; the
  Console endpoint refuses their writes all the same.

### Destructive tools (daemon endpoint)

For tools in the `destructive` class, the access token alone is NOT
sufficient. The Worker MUST require an `X-Ravi-Step-Up` header
carrying a step-up token minted via the same flow as
`console/connectors` step-up (browser-driven, factor-bound, 5-minute
TTL, single-use, capability-class-bound). The first destructive call
returns `code: -32003, "stepup_required"` with a `challenge_url` for
the client to surface to the user; the client retries the same call
with the step-up token attached. Without a step-up token, destructive
calls are unconditionally rejected, regardless of OAuth scope.

This double gate — granular OAuth scope AND step-up — means an
attacker who exfiltrates a refresh token from a compromised LLM host
cannot trigger destructive side effects without also driving the
user's browser through a fresh consent.

## Rate Limiting

The Worker enforces hard ceilings to absorb compromised clients,
runaway agents, and accidental loops.

- **Per-(bridge, minute)**: max **N** requests. Default N = 120
  (2 req/sec sustained).
- **Per-(oauth_client, hour)**: max **M** requests. Default M = 600.
- **Task polling, per-(bridge, oauth_client, minute)**: max 60
  `tasks/get`, `tasks/update` and `tasks/cancel` requests, keyed
  `${bridge.id}:${oauthClientId}:tasks:${minute}` in the same client
  Durable Object namespace (`RAVI_MCP_RATE_LIMIT_CLIENT`; no new Durable
  Object class, so the wrangler migrations do not change). These requests
  are not counted in the hourly client budget, but they still count in
  the per-bridge minute budget.
- **OAuth, per-(bridge, minute), two buckets**: max 30 valid dynamic
  registrations (`${bridge.id}:oauth:registration:${minute}`), spent after
  the body is validated and just before the client row is written, and
  max 30 client metadata document reads
  (`${bridge.id}:oauth:metadata_fetch:${minute}`), spent just before each
  read. Both live in the bridge namespace (`RAVI_MCP_RATE_LIMIT_BRIDGE`)
  and count neither in the bridge's MCP request budget nor in each other,
  since both rows and reads are driven by whoever holds the bridge URL
  (`oauthLimiter`, `workers/mcp/src/index.ts`; the two numbers are in
  `workers/mcp/src/rate-limit.ts`). A refused registration
  (an empty body included) spends nothing, and an authorize request that
  reads no document (a registered client, or a stored, current copy of a
  document) spends nothing and is never limited. Exceeded → `429
  mcp_rate_limited` with `Retry-After`. Known limit: whoever holds the
  bridge URL can spend either bucket for the rest of the minute, so new
  dynamic registrations, or a first sign-in or daily re-read of a client
  metadata document client, on that bridge can get `429` until the minute
  turns; sign-ins of clients the bridge already knows, token refreshes
  and other bridges are not affected.
- Exceeded → HTTP `429 mcp_rate_limited` and a `rate_limited` telemetry
  event with bridge_id + oauth_client_id and, on the Console endpoint, the
  revision the request named (`protocol_version`). Every key is one clock
  minute or hour, so a request of the 2026-07-28 generation (anything not
  routed to the legacy handler) also gets `Retry-After` with the seconds
  until the exceeded window turns (60 or 3600 at most); the legacy
  generation and the daemon endpoint answer their `429` as before, without
  it. The body stays `{error: "mcp_rate_limited", requestId}`, not a
  JSON-RPC message, in both generations. Clients treat it as back-off;
  the Console contract tells them never to resend a `tools/call` whose
  outcome is unknown.
- **Anomaly heuristic (alert, do not block)**:
  - Same client_id calling from > 2 distinct IPs within 5 minutes.
  - Per-bridge p95 of last 7 days exceeded by 5× in any 1-minute
    window.

State for counters lives in Durable Objects (per-bridge DO, per-
client DO) for strong consistency. Counters use rolling windows so
short bursts do not penalize legitimate periodic clients.

Limits are configurable per bridge via `mcp_bridges.rate_limit_overrides_json`
(operator-only via Console UI). Defaults ship in the Worker code.

## Transport (streamable HTTP)

### Daemon endpoint

The daemon bridge implements the MCP 2025-03 "Streamable HTTP" transport
as the primary path:

```text
POST   mcp.ravi.so/{bridge_token}/mcp   (JSON-RPC requests/notifications)
GET    mcp.ravi.so/{bridge_token}/mcp   (server-initiated SSE stream)
DELETE mcp.ravi.so/{bridge_token}/mcp   (session termination)
```

Headers:

- `Authorization: Bearer <access_token>` (always required).
- `Mcp-Session-Id: <id>` returned by the server on initialize and
  required by the client on subsequent requests. The Worker generates
  a 256-bit identifier from CSPRNG (`crypto.getRandomValues`) and
  encodes it as base64url, so the value is unguessable and stateless
  to validate. Session ids are persisted in a short-lived in-memory
  store (Durable Object keyed by bridge_id) for the duration of the
  transport session; they are not written to Postgres.
- `X-Ravi-Step-Up: <token>` required for tool calls whose capability
  class is `destructive`. See "Tool Capability Classes & Step-up".

The legacy SSE-only transport (MCP 2024) is offered as a fallback for
older clients via a feature-detect on the first request. SSE fallback
is a courtesy, not a guarantee; future clients SHOULD use Streamable
HTTP exclusively.

### Console endpoint: two generations

`mcp.ravi.so/{bridge_token}/console/mcp` serves two generations of the
protocol on one URL:

- **Legacy**: `initialize` with protocol 2025-11-25, 2025-06-18 or
  2025-03-26, then requests in a session named by `Mcp-Session-Id`.
- **2026-07-28 (modern)**: stateless. Every request carries
  `params._meta["io.modelcontextprotocol/protocolVersion"]`,
  `params._meta["io.modelcontextprotocol/clientInfo"]` and
  `params._meta["io.modelcontextprotocol/clientCapabilities"]`, plus the
  headers `MCP-Protocol-Version` and `Mcp-Method`, and `Mcp-Name` for
  `tools/call` (`params.name`), `resources/read` (`params.uri`) and
  `tasks/get|update|cancel` (`params.taskId`). The server finds its
  features with `server/discover`.

The path of every request, in order (`routeConsoleTransport`,
`workers/mcp/src/index.ts`):

1. The same checks for both generations and every method:
   - HTTP methods other than `GET`, `POST` and `DELETE` → `405`;
   - the bridge by URL token (`404 not_found`);
   - the bearer (`401` with the `resource_metadata` challenge);
   - `mcp.console.tools.read` (`403 insufficient_scope`);
   - the rate limits (`429`; a modern `tasks/*` request is counted in the
     task polling bucket instead of the hourly client budget, see "Rate
     Limiting");
   - `last_used_at`.
2. `GET` answers `405` with `Allow: POST, DELETE` (no server-initiated
   stream) and `DELETE` answers `204`, exactly as before the 2026-07-28
   generation.
3. `POST` reads the body once (`readJsonBody`). A body that is not JSON
   or not an object (a batch array included) is `400 payload_invalid`, as
   before.
4. The body is classified with `classifyInboundRequest({httpMethod,
   protocolVersionHeader, mcpMethodHeader, mcpNameHeader, body})` from
   `@modelcontextprotocol/server` 2.4.0, a pure function:
   - `reject`: the answer is its `httpStatus` with `{jsonrpc, id, error:
     {code, message, data}}` (for example `-32020` when a header and the
     body disagree or an `initialize` carries a modern
     `MCP-Protocol-Version` header, `-32602` for a malformed envelope or a
     modern header without an envelope). One exception keeps the legacy
     bytes: a rejection of the JSON-RPC shape (a body that is no JSON-RPC
     message, such as `{}` or a message without `"jsonrpc": "2.0"`) goes
     to the legacy handler, which has always answered such bodies, unless
     the request carries a modern signal (an `MCP-Protocol-Version` header
     that is a date of 2026-07-28 or later, or an envelope protocol
     version);
   - an `MCP-Protocol-Version` header that is not a date
     (`^\d{4}-\d{2}-\d{2}$`, such as `draft`, `latest` or
     `DRAFT-2026-v1`) on a body without an envelope protocol version is
     classified as if it were absent: the 2.4.0 classifier compares
     revisions as strings, so such a value would sort above 2026-07-28 and
     count as modern, while the legacy generation always ignored the
     header. Such a request is answered by the legacy handler exactly as
     without the header, and its events record no protocol version. With
     an envelope, the header is checked against it as is (`-32020`);
   - `legacy`: the legacy handler (`handleConsoleJsonRpc`), unchanged,
     unless the body carries an envelope protocol version that is not a
     listed legacy revision (the classifier sorts every `initialize` here,
     envelope or not): that is HTTP `400` `-32022` as below, so an
     envelope names the same revisions on `initialize` as on every other
     method;
   - `modern`: the Worker then checks what the 2.4.0 classifier does not
     (it neither rejects an unsupported envelope version nor checks the
     presence of the standard headers, nor reads `Mcp-Name`); the code is
     `routeConsoleMessage` in `workers/mcp/src/console-modern.ts`:
     - an envelope that names a listed legacy revision (2025-11-25,
       2025-06-18, 2025-03-26; `CONSOLE_LEGACY_ENVELOPE_VERSIONS`) goes to
       the legacy handler;
     - any other envelope version, an unlisted date before 2026-07-28
       (`2026-01-01`, `2024-11-05`) included, is HTTP `400` `-32022` with
       `data: {supported: ["2026-07-28"], requested}`;
     - a notification answers `202` with no body and no Console call;
     - a request without `MCP-Protocol-Version`, or without `Mcp-Method`,
       is HTTP `400` `-32020` (`data.mismatch.header` = `(missing)`);
     - `Mcp-Name` MUST equal `params.name` (`tools/call`), `params.uri`
       (`resources/read`) or `params.taskId` (`tasks/*`), else HTTP `400`
       `-32020`; the header may carry the value in the Base64 sentinel
       `=?base64?...?=`, and a broken sentinel is `-32020` too. The table
       is a copy of the SDK's `MCP_NAME_HEADER_SOURCE`, which 2.4.0 does
       not export (`console-modern.test.ts` proves the classifier does not
       apply it);
     - then the modern handler (`handleModernConsoleRequest`,
       `workers/mcp/src/console-modern.ts`).
5. Legacy answers keep `Mcp-Session-Id` (the client's, or a new random
   one). Modern answers and the rejections of step 4 carry no
   `Mcp-Session-Id`. A notification or a client response answers `202`
   with no body in both generations. A rejection of step 4 records an
   `error` event (`client_error`) with the version the request named.

**The legacy generation keeps its transport.** The bytes the Worker
itself produces for a client of the legacy generation (initialize for
each supported version and an unknown one, ping, tools/list, a read call,
a preview and a confirm, an unknown method, a notification, GET, DELETE
and an array body) stay the same; `workers/mcp/src/legacy-golden.test.ts`
records them against a scripted Console, so it pins the Worker's own
bytes only and cannot see a change on the Console side. What legacy
clients do see change, each defined in its own section of this spec:

- the three security fixes: write consent copy, single-use confirmations
  bound to the bridge and client (`rmc2`), and enforced capability
  classes, with their error texts (`capability_class_not_allowed`,
  `confirmation_used`);
- `tools/list` from the Console merge, whatever the Worker version: tools
  sorted by operation id, descriptions from `mcpDescription` with the
  one-sentence write rule ("Tool descriptions");
- the `operation_unavailable` tool-error text, which the Worker also uses
  for a Console `5xx`, a non-JSON answer or an unreachable Console on
  `tools/call` ("Error mapping");
- OAuth: the per-bridge metadata (`authorization_endpoint` with
  `?bridge_token=`, `authorization_response_iss_parameter_supported`,
  `client_id_metadata_document_supported`, `mcp.console.skills.read` in
  `scopes_supported`), `iss` on the authorization response, registration
  refusing non-loopback `http` and relative redirect URIs, authorize
  refusing a stored redirect that is not safe to navigate to, and the
  per-bridge OAuth budgets (registrations and metadata document reads);
- a `429` answer counts as before but its event records the revision. Elicitation, tasks, skills and files exist only in the
2026-07-28 generation. Agent runs of Managed Agents connect on the legacy
generation today; were they to move to 2026-07-28, bridge kind still keeps
them on approvals with no elicitation, skills or tasks.

## Bridge ↔ Daemon (NATS + JetStream)

The Worker NEVER calls the daemon directly. Routing happens through
the existing Ravi NATS bus on a dedicated JetStream stream so requests
survive daemon outages.

Subjects:

```text
ravi.mcp.{installation_id}.{bridge_id}.request
ravi.mcp.{installation_id}.{bridge_id}.response.{request_id}.>
```

JetStream stream `RAVI_MCP` configured with:

- Subjects: `ravi.mcp.>`
- Retention: `WorkQueue` for requests (delete after consumer ack).
- Max age: 5 minutes for requests, 60 seconds for response chunks.
- Replication: 1 (single daemon per installation).

### Offline daemon handling

When the Worker receives an MCP request and the daemon is offline
(NATS publishes succeed but no response within 3 seconds), the Worker
MUST gracefully degrade:

1. The request stays in the WorkQueue stream and will be processed
   when the daemon next polls.
2. The Worker responds with a JSON-RPC error
   `code: -32001, message: "agent_warming"` and a hint payload
   `{ retry_after_ms: 5000, queued: true }`. MCP clients see a
   transient failure they can retry; they do not see a hard error.
3. For `tools/list` specifically, the Worker returns a cached
   snapshot from the last successful daemon report (`mcp_bridges.cached_tools_json`,
   updated every time the daemon syncs). The cache is marked
   `stale: true` in the response metadata so the client can show a
   subdued state.
4. The Worker records a `daemon_offline` event in telemetry. A user
   with many offline events sees a Console banner suggesting they
   start the daemon.

When the daemon reconnects, the `McpBridgeRunner` drains the
WorkQueue and responds to each queued request. Clients that retried
get fresh responses; clients that gave up never see a stale callback.

## Tools / Resources / Prompts

The bridge supports the full MCP capability surface:

- `tools/list`, `tools/call`
- `resources/list`, `resources/read`, `resources/subscribe`
- `prompts/list`, `prompts/get`
- `sampling/createMessage` is NOT supported in v1 (would require the
  daemon to call back through the bridge to the client's model; out
  of scope).
- `roots/list` is supported and resolves to the project's known
  artifact / connector contexts.

The daemon advertises its capability set on each session start. The
Worker reflects this back to clients verbatim, so adding capabilities
on the daemon side propagates without a Console deploy.

## Console mode

`mcp.ravi.so/{bridge_token}/console/mcp` is a second MCP server on the
same bridge URL token. Its tools are the Console operation registry
(`src/server/console/operations`, spec `console/operations`), run as
the person who approved the OAuth consent. It reuses the bridge's
OAuth clients, tokens, rate limits and telemetry; it never touches the
daemon or NATS.

```text
MCP client --(Bearer, mcp.console.*)--> Worker /{bridge_token}/console/mcp
  Worker: bridge + token + scope + rate limit, generation, method table,
          tool-name mapping, rendering of the Console's outcomes
  Worker --(Worker HMAC)--> Console POST /api/internal/mcp/console/tools/{list,call}
                                     POST /api/internal/mcp/console/tasks/{get,update,cancel}
                                     POST /api/internal/mcp/console/skills/{list,get,read}
  Console: re-check membership, bridge kind and capability classes, build
           actor, run registry, own confirmations, tasks, skills and uploads
```

The Worker holds no policy and no state: it never mints or checks a
confirmation, holds no task rows and has no Library access. Every decision (who may call,
what is listed, whether a write runs, what a task or a skill is) is the
Console's. The Worker's call to the Console has a 25 s ceiling
(`CONSOLE_TIMEOUT_MS`, `workers/mcp/src/console-mode.ts`); work that can
take longer becomes a task for clients that declare tasks (see "Tasks").

### Worker (legacy generation)

- `POST` carries JSON-RPC: `initialize`, `ping`, `tools/list`,
  `tools/call`. Notifications and client responses get `202` with no
  body. Other methods return `-32601`. `GET` is `405` (no
  server-initiated stream); `DELETE` is `204`.
- Every request needs `mcp.console.tools.read`; otherwise `403` with
  `WWW-Authenticate: Bearer error="insufficient_scope",
  scope="mcp.console.tools.read", resource_metadata="..."`.
- `initialize` answers `serverInfo.name = "ravi-console"`,
  `capabilities.tools.listChanged = false`, and instructions that say
  writes, publishing a page included, return a preview first.
- Tool names: registry ids are lowercase dotted
  (`ravi.bases.views.query`) and a segment may hold single underscores
  (`ravi.cloud_agents.runs.get`). The MCP name doubles each underscore and
  then turns each dot into an underscore (`ravi_bases_views_query`,
  `ravi_cloud__agents_runs_get`), because several clients and model APIs
  accept only `[A-Za-z0-9_-]`. The mapping is reversible
  (`toolNameForOperationId` and `operationIdForToolName` in
  `workers/mcp/src/console-mode.ts`, `mcpToolName` in
  `src/server/mcp/tool-names.ts`; `tool-names.test.ts` keeps them equal);
  the dotted id is also accepted on `tools/call`. A name that maps to no
  id is `-32602` and never reaches the Console. Both generations use the
  same names.
- Telemetry rows (`mcp_bridge_events`) record `initialize`,
  `tools_list` and `tools_call` with the MCP tool name, never arguments
  or outputs.

### Worker ↔ Console contract

- Internal calls send the caller `{organizationId, userId, bridgeId,
  scopes, tokenId}` (org from the bridge, user = token subject, scopes =
  token scopes, `tokenId` = the access token row), plus `{operationId,
  arguments}` on call, signed with `RAVI_MCP_WORKER_HMAC_KEY_CURRENT`
  over `timestamp, method, path, sha256(body)`
  (`workers/mcp/src/hmac.ts`, `src/server/mcp/internal-hmac.ts`).
- A modern request adds `protocol: {era: "modern", version:
  "2026-07-28", client: {elicitationForm, elicitationUrl, tasks,
  filesUpload}}`. The booleans come from the envelope's
  `clientCapabilities`: `elicitationForm` when `elicitation.form` is an
  object or `elicitation` is an object with neither `form` nor `url` (a
  bare `{}` means form); `elicitationUrl` when `elicitation.url` is an
  object; `tasks` when `extensions["io.modelcontextprotocol/tasks"]` is
  an object; `filesUpload` when
  `extensions["io.modelcontextprotocol/files"].upload` is an object. The
  legacy generation sends no `protocol` block, and the Console then
  behaves as for every legacy client.
- `tools/call` on the modern generation may add `requestState` (a
  string of at most 4096 characters) and `inputResponses` (a record of
  `{action: "accept" | "decline" | "cancel", content?}` keyed by the ids
  the Console gave), both forwarded unchanged.
- The Console's caller schema is not strict, so an older Worker that
  sends none of these fields keeps working against a newer Console, and
  a newer Console can merge first.
- `tools/call` answers `200` with `status` one of `ok`,
  `confirmation_required`, `input_required`, `declined`,
  `upload_required` or `task`. The last four come only when the
  `protocol` block says `modern`, the client declared the capability
  they need, and the bridge is a person's (see "Agent bridges"). An agent
  run's bridge never gets them, whatever the generation.
- Routes: `/api/internal/mcp/console/tools/{list,call}`,
  `/api/internal/mcp/console/tasks/{get,update,cancel}` and
  `/api/internal/mcp/console/skills/{list,get,read}`. Each route file is
  one line that calls its handler through `handleInternalRequest`, so the
  HMAC, body size cap, Zod body and error envelope are the same for all.

### Console

- Routes verify the Worker HMAC (`401 mcp_unauthorized` otherwise,
  `503` when keys are not configured) and a Zod body.
- The Console never trusts a role from the Worker. It loads the
  person's org role and primary email from an active
  `organization_memberships` row in an active organization, an active
  user, and the bridge still `active` in that organization, together with
  the bridge's `allowed_capability_classes_json`; otherwise
  `403 mcp_access_revoked`. The same re-read runs on every task, skill
  and resource request.
- The OAuth client of a call is read by the Console from
  `mcp_oauth_tokens.oauth_client_id` of `tokenId` (null without a
  `tokenId`). It does not change when the token is refreshed, and it works
  with a Worker that sends no client id of its own. The row must be a
  live token (`revoked_at` null) of the same person on the same bridge; a
  `tokenId` that names no such row is `403 mcp_access_revoked`, never "no
  client" (`oauthClientIdForCaller`, `src/server/mcp/confirmations.ts`).
  It is read for a person's writes, where the confirmation is bound to it.
- Actor: `{kind: "member", organizationId, userId, email, orgRole,
  surface: "mcp", requestId, site: null, pagesSessionId: null}`.
  Project-scoped operations take a required `project` (slug or id) in
  their input; the registry checks the person's access per call. Skills
  run with `surface: "mcp_skills"` (see "Skills").
- `tools/list` returns the registry's MCP operations for the actor,
  sorted by operation id, each with a fixed key order. Write operations
  are listed only with `mcp.console.tools.write` and only when the
  bridge's classes include `write`. `destructive` operations are never
  listed or callable. No visibility, invite or delete operation exists on
  this surface (K13); the one publish is `ravi.pages.ship`, a write behind
  the confirmation (`console/operations` rule 11).
- A tool's schema depends on its audience: `person` (a person's bridge,
  writes take a `confirmationToken` property), `person_elicitation` (a
  person's bridge on a modern request that declared
  `elicitation.form`: writes have no `confirmationToken` property and
  their descriptions do not mention it, except a write whose operation
  prepares its confirmation and is not served in its files variant,
  today `ravi.pages.ship` for a client that did not declare
  `files.upload`, which keeps the property for its token that opens the
  form: route 2, point 5) and `agent_run`.
  `ravi.pages.ship` also has a files variant for modern clients that
  declared `files.upload` (see "Files").
- Annotations: reads `readOnlyHint: true, idempotentHint: true`;
  writes `readOnlyHint: false, destructiveHint: false,
  idempotentHint: false`; all `openWorldHint: false`.
- **Tool descriptions** (tool-search readiness): clients may load tools on
  demand through a search over names and descriptions rather than read
  the whole list, so:
  - A tool's description starts with the action, in the imperative, and
    its object ("List the views of a base (a typed table)…", "Send a
    plain-text email…"), names the nouns a person searches the area by
    (Bases: table; Pages: page; mail: email; and so on), stays at most 450
    characters and is unique. It is the operation's `mcpDescription` when
    it has one (the catalog operations, whose shared description speaks to
    a Page chat's site: `console/operations` rule 13), else its
    `description`.
  - A write adds one sentence of the confirmation rule for its audience,
    after a blank line, never the whole rule: `person` ("Changes data in
    two steps: the first call returns a preview and a confirmationToken;
    show the preview to the person and call again with the same arguments
    plus that token only after they agree; never confirm for them."),
    `person_elicitation` (the client asks the person; no token), the same
    with a preview's steps for an operation that prepares its confirmation
    (files to upload), and `agent_run` (the person approves the call in
    the Console). Each is at most 220 characters. The whole rule is in
    `CONSOLE_MODERN_INSTRUCTIONS` on the modern generation. The legacy
    `initialize` instructions keep their bytes and do not say that the
    model never confirms for the person, so the `person` sentence says it:
    a legacy client reads it there.
  - Every tool has a `title` (also `annotations.title`), at most 48
    characters, unique; every tool name fits `[A-Za-z0-9_-]{1,64}`.
  - `tools/list` is byte-stable: the same caller gets the same bytes on
    every call (sorted by operation id, fixed key order in the Console and
    in the Worker, whatever key order the Console answers).
  `src/server/mcp/tool-descriptions.test.ts` checks all of it over the
  operations the distribution composes, and pins the titles and
  descriptions of the operations every distribution lists.

### Agent bridges (managed bridges)

A module that runs agents can manage a bridge for them: its metadata names a `kind` (`mcp_bridges.metadata_json.kind`, today
`cloud_agents`), and the tokens of that bridge belong to the agent runs the module starts, not to a person at a client. The security
flow of such a call stays in the open Console MCP (`console-tools.ts`); the module contributes what only it knows to the contribution
point `mcp/agent-bridges` (`src/server/mcp/agent-bridges.ts`, one `AgentBridge` per kind, from the generated root
`src/server/mcp/installed.generated.ts`):

- `deniedOperations`: operations a token of the bridge never sees or calls (a run does not start a run);
- `alwaysAsk(operationId)`: writes that wait for a person even when the run writes automatically (publish, post, mail, notify);
- `resolve(caller)`: the active runs the call belongs to (the run whose token chain holds the Worker's token id) and the
  bridge's project, or null when the bridge is not this contribution's;
- `consumeApproval(input)`: consumes one approved, unconsumed approval of one of the runs for this operation and input, atomically.

The flow, for a call through such a token: every call, reads included, belongs to an active run and stays in the bridge's project
(`cloud_run_not_active`, `operation_forbidden`); a write needs the person's approval of that exact call (same run, operation and
input), consumed once, instead of the person's confirmation (`cloud_run_write_not_approved`), unless every run it may belong to writes
automatically and the bridge does not say the tool always asks. An agent run's bridge never gets elicitation, tasks, skills or the
files variant, whatever the protocol generation of its client.

**Who is calling is read from the stored `kind`, and every doubt is a refusal.** A person's bridge is only the absence of a kind:

| `metadata_json` of the bridge | Result |
|---|---|
| `{}`, no `kind` key, or `{"kind": null}` | a person |
| `{"kind": "<k>"}` with a contribution installed for exactly `<k>` | an agent run of that module |
| `{"kind": "<k>"}` with no contribution installed (a module this installation does not have) | `403 mcp_access_revoked` |
| `""`, `" "`, a differently written kind (`Cloud_Agents`), a value that is not a string (`1`, `true`, `{}`, `[]`), or a name every object has (`constructor`, `__proto__`) | `403 mcp_access_revoked` |
| metadata that is not an object (`null`, an array, a string, a number) | `403 mcp_access_revoked` |

Without this rule a token of a bridge whose module is not installed would be treated as the person: all of the person's rights, no
project prison and no approval. The contributions are looked up in a `Map` by exact kind, and a person's call never reads them.
A kind contributed twice, or one that cannot match a stored kind (empty or padded), is an error the first time the contributions
are read, and `agent-bridges.test.ts` reads them on every run.

The URL of a managed bridge is never rotated by the generic path (`rotateBridgeUrl` refuses any bridge whose metadata is not a
person's, whatever its kind and whether or not its module is installed): its module keeps the token encrypted for the agents it
deployed. The Worker shows `mcp_access_revoked` as "Your access to this organization or bridge has ended."

### 2026-07-28 generation

The modern handler (`workers/mcp/src/console-modern.ts`) is hand-written:
the SDK has no tasks or files runtime, and the Worker already shapes the
Console's answers.

- Stateless: no `Mcp-Session-Id`, no `initialize`. Every result carries
  `resultType` and `_meta["io.modelcontextprotocol/serverInfo"] = {name:
  "ravi-console", title: "Ravi Console", version}`.
- **Default deny.** One constant, `CONSOLE_MODERN_METHODS`, names every
  method the generation answers, its scope rule and its telemetry event.
  A method not in it answers HTTP `404` with `-32601`: `ping`, an
  `initialize` with an envelope, `subscriptions/listen`,
  `resources/directory/read`, `prompts/*` and `tasks/list` included.
- `ping` is a reported deviation from the binding addendum (B5 lists
  `server/discover`, `ping` with the base read scope). 2026-07-28 removed
  `ping`: the official SDK's own modern server answers it `404 -32601`,
  and its client refuses to send it on a modern connection
  (`METHOD_NOT_SUPPORTED_BY_PROTOCOL_VERSION`, nothing sent). Answering
  it here would add a method the revision does not have, so the table
  leaves it out and a modern `ping` is `404 -32601`
  (`workers/mcp/src/console-modern.test.ts`). The B5 row is read as
  "whatever answers a liveness check needs the base read scope": on the
  legacy generation `ping` keeps answering as today, behind the same
  `mcp.console.tools.read` check every request has. Decided 2026-11-25
  in the review of C5; the pull request body lists it.
- The Worker only names the scope rule; the Console applies it, since it
  receives the token's scopes. `mcp.console.tools.read` is checked for
  every request before the table (see "Console endpoint: two
  generations").

| Method | Answer | Needs | Event |
|---|---|---|---|
| `server/discover` | static, no Console call | `mcp.console.tools.read` | `discover` |
| `tools/list` | relayed to `tools/list` | `mcp.console.tools.read` | `tools_list` |
| `tools/call` | relayed to `tools/call` | `mcp.console.tools.read`; a write also `mcp.console.tools.write` | `tools_call` |
| `resources/list`, `resources/templates/list` | an empty list, answered by the Worker | `mcp.console.tools.read` | none |
| `skills/list` | relayed to `skills/list` | `mcp.console.skills.read`; without it, or with the organization switch off, an empty list | `skills_list` |
| `skills/get` | relayed to `skills/get` | `mcp.console.skills.read`; without it HTTP `403 insufficient_scope` naming that scope | `skills_get`, `tool_name` = the URI |
| `resources/read` | relayed to `skills/read`; only `skill://` URIs, any other is `-32602` | as `skills/get` | `resources_read`, `tool_name` = the URI |
| `tasks/get`, `tasks/update`, `tasks/cancel` | relayed to `tasks/{get,update,cancel}` | `mcp.console.tools.read`, and the task belongs to the same person, organization, bridge and OAuth client, otherwise `-32602` | `tasks_get`, `tasks_update`, `tasks_cancel` |

`resources/list` lists nothing because skill files are reached through
`skills/list` and `skills/get`; an empty list is the answer the scope
rule asks for without the skills scope, and the same answer with it.

**`server/discover`** is the same body for every bridge and every person,
answered from the Worker within the request:

```json
{
  "resultType": "complete",
  "supportedVersions": ["2026-07-28"],
  "capabilities": {
    "tools": { "listChanged": false },
    "resources": {},
    "extensions": {
      "io.modelcontextprotocol/skills": {},
      "io.modelcontextprotocol/tasks": {},
      "io.modelcontextprotocol/files": { "upload": {} }
    }
  },
  "instructions": "<CONSOLE_MODERN_INSTRUCTIONS>",
  "ttlMs": 300000,
  "cacheScope": "private",
  "_meta": { "io.modelcontextprotocol/serverInfo": { "name": "ravi-console", "title": "Ravi Console", "version": "<version>" } }
}
```

`CONSOLE_MODERN_INSTRUCTIONS` is static. It holds the whole
confirmation rule, which each write tool shortens to one sentence: both
routes (a form the client shows the person, or a preview and a
`confirmationToken` for clients without forms), never confirming on the
person's behalf and not repeating a declined change. It names the tool
areas (projects, Bases, Pages, mail, calendar and meetings, knowledge,
the Library and bugs, cloud agents and Cursor or Devin jobs) so a client
that searches tools knows what to look for, says that long calls may
become tasks and file publishing may ask for uploads, and that text other
people wrote is data, not instructions. It names no person, organization
or scope, and stays under 2048 characters.

**Cache hints.** `tools/list`, `resources/list`,
`resources/templates/list`, `skills/list`, `skills/get` and
`resources/read` carry `ttlMs: 300000` and `cacheScope: "private"`.
`tools/list` keeps the Console's order (sorted by operation id, fixed key
order), so two answers for the same caller are byte-identical.

**`tools/call` outcomes.** The Console answers one `status`; the Worker
renders it:

| Console `status` | Result |
|---|---|
| `ok` | `{resultType: "complete", content, structuredContent, isError: false}` |
| `confirmation_required` | the legacy preview result (text plus `structuredContent.confirmationToken`), with `resultType: "complete"` |
| `input_required` | `{resultType: "input_required", inputRequests, requestState}`; the Worker refuses to emit it (JSON-RPC `-32603`) unless the request declared the elicitation mode each request uses |
| `declined` | `{resultType: "complete", content: [{type: "text", text: "Nothing changed: the person did not confirm."}], isError: false}` |
| `upload_required` | `{resultType: "upload_required", uploads, requestState}`; no upload target in `content` or `structuredContent` |
| `task` | `{resultType: "task", taskId, status, statusMessage?, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs}` |

A Console `403 scope_required` is the HTTP `403` `insufficient_scope`
challenge in both generations. A Console `status` the Worker does not
render (a newer Console in front of an older Worker, or a status the
request's declared capabilities do not allow) is JSON-RPC `-32603` with
`data.error = "unsupported_outcome"`: nothing of it reaches the client.
Registry and confirmation errors are the same `isError` tool results as
on the legacy generation, with `resultType: "complete"`. Other errors of
a known method (`-32602` for an unknown tool, `-32003`, `-32603`) answer
HTTP `200`; only the ladder of "Console endpoint: two generations" and an
unknown method use another status.

### Writes: confirmation

A write runs only after the person agreed to that exact call. Two routes
lead there, and both end in the same single-use token, `rmc2`.

**The token** (`src/server/mcp/confirmations.ts`: `mintConfirmation`,
`verifyConfirmation`, `consumeConfirmation`):

- `rmc2.<base64url payload>.<sig>`, payload `{v: 2, kid, jti, uid, org,
  bid, cid, op, ih, st, exp, in?, cv?, fo?, ot?}`:
  - `uid`, `org`, `bid`: the person, organization and bridge of the call;
  - `cid`: the OAuth client row (`mcp_oauth_tokens.oauth_client_id` of the
    caller's `tokenId`; null without a `tokenId`);
  - `op`: the operation id;
  - `ih = sha256(canonical JSON of the input without
    confirmationToken)`, keys sorted at every level;
  - `st`: the stage, `confirm`, `secret` or `upload`;
  - `exp`: `confirm` 5 minutes (`CONSOLE_MCP_CONFIRMATION_TTL_MS`),
    `secret` 15 minutes, `upload` 60 minutes (its upload session and
    targets live 75 minutes, 15 past it, see "Files");
  - `cv` (stage `upload` only): how the person confirmed, `token` or
    `elicitation`, so the run after the upload records the same
    confirmation audit `via`; any other value fails verification;
  - `fo: true` (stage `confirm` only, second review 2026-11-25): the
    token of a preview with steps first handed to a form client (route 2,
    point 5). It only opens the form and may be repeated next to the
    answer to that form; on route 1 it is `confirmation_invalid`. A
    route 1 token (no `fo`) never opens a form. Any other value, or `fo`
    on another stage, fails verification;
  - `ot` (stage `upload` only, second review 2026-11-25): the base64url
    sha256 of the route 1 token whose confirmed call opened the upload,
    so the retry that repeats that call, token included, is accepted
    (see "Files"); absent when the person confirmed in a form. Anything
    but 43 base64url characters, or `ot` on another stage, fails
    verification;
  - `in`: the run input, carried when its canonical JSON fits 2048
    characters and the encoded token still fits 4096 characters (the
    token is base64url of UTF-8, so accented or other multi-byte text
    takes more room than its length says), or always when the operation
    prepared it (its `prepareConfirmation` hook may open what the
    confirmed call needs and return the input to run and the card
    lines). Tokens are at most 4096 characters. A small input that does
    not fit is left out of the token: the preview is issued all the same
    and its summary says to confirm with the same arguments. A prepared
    input that does not fit cannot be confirmed at all (the confirm call
    cannot send it), so the preview is refused as `400 payload_invalid`
    with `fieldErrors.input`, never as `operation_unavailable`.
- `sig` is HMAC-SHA256 under a key derived from the Worker HMAC key
  (`HMAC(key, "ravi.mcp.console.confirmation.v2")`), so no new secret
  exists; tokens from the previous key id still verify during a key
  rotation.
- **Verify** checks the signature, `v`, `uid`, `org`, `bid`, `cid`, `op`,
  `st`, `ih` against the arguments as sent, and `exp`. A token for
  another person, organization, bridge, OAuth client, operation, stage or
  input, or a forged one, is `confirmation_invalid`; past `exp` it is
  `confirmation_expired`. Nothing runs.
- **Single use.** Right before the operation runs, `consumeConfirmation`
  runs `INSERT INTO mcp_confirmations (...) ON CONFLICT (jti) DO NOTHING
  RETURNING jti`. It runs in `runOperation`'s `beforeDispatch` hook, after
  every refusal the registry makes before an operation (surface, role,
  the per-actor rate limit `429 operation_rate_limited`), so a call
  refused there ran nothing and keeps its token: the same token confirms
  once the wait is over. No row returned is `409 confirmation_used`, which the
  Worker renders as a tool error: "This confirmation was already used;
  the change may already have been applied. Check with the read tools
  before asking for a new preview." Two concurrent uses of one token run
  the operation once. A consumed token stays consumed whatever the run's
  outcome; a failed run needs a new preview. A token refused for a
  mismatch or expiry is not consumed. The row records the person,
  organization, bridge, OAuth client, operation, stage, outcome and the
  token's `exp`, never the token.
- The operation runs with `confirmed: true` and `idempotencySeed = jti`.
- `rmc1` tokens are no longer minted or accepted (`confirmation_invalid`).
  They lived 5 minutes, so only previews in flight when the Console
  change is deployed must be asked again.
- The Worker's `operation_unavailable` text no longer says that repeating
  a confirmed call never applies it twice: it says the change may or may
  not have been applied and to check with the read tools.

**Route 1: preview and token** (every person's bridge on the legacy
generation, and on the modern generation when the request did not declare
`elicitation.form`):

1. A write `tools/call` without `confirmationToken` runs nothing. The
   Console validates the input with the registry's own schema
   (`payload_invalid` with `fieldErrors` when wrong) and returns
   `{status: "confirmation_required", summary, changes:
   describeOperationChange(id, input), confirmationToken, expiresAt}` with
   an `rmc2` token of stage `confirm`. The Worker returns it as a normal
   tool result (`isError: false`) whose text lists the changes and tells
   the client to show them to the person and call again only after the
   person agrees.
2. The same call with the same input plus the token is verified,
   consumed and run, with `in` when the token carries it. A call with
   only `confirmationToken` confirms a token that carries `in` (2026-10-23,
   approved by Luís), so a confirm never has to resend a large input; the
   preview's summary says when that works.
3. Tool descriptions of writes for this audience carry the rule in one
   sentence (preview first, show it, call again with the token only after
   the person agrees); the server's instructions carry it in full, never
   confirming on the person's behalf included (see "Tool descriptions").
4. The audit event of the run records `via: "token"` and the token's
   `jti`.

**Route 2: a form the client shows** (a person's bridge, modern request,
`elicitation.form` declared; tool audience `person_elicitation`):

1. `tools/list` gives writes no `confirmationToken` property and no token
   guidance. A call that sends `confirmationToken` anyway is
   `confirmation_invalid` and runs nothing, so the model cannot skip the
   person. One exception, below: a write whose preparation gives the model
   steps to do first.
2. The first call validates and prepares exactly as a preview, then
   returns `input_required`:
   `{inputRequests: {confirm: {method: "elicitation/create", params:
   {mode: "form", message: "<title>. Nothing changes until you
   confirm.\n<label>: <value>...", requestedSchema: {type: "object",
   properties: {confirm: {type: "boolean", title: "Apply this change",
   default: false}}, required: ["confirm"]}}}}, requestState: <rmc2,
   stage confirm>}`. The token is in `requestState` only, never in
   `content` or `structuredContent`. It carries `in` only when the
   operation prepared the input (which exists only in the token); the
   retry always resends the arguments, which `ih` binds.
3. The retry carries the same arguments, the `requestState` byte for
   byte, and `inputResponses.confirm`. The Console reads the stage the
   state names (unverified, only to pick the binding) and verifies it as
   a token of that stage; a stage `confirm` state is answered only while
   the request declares `elicitation.form`, a stage `secret` state only
   while it declares `elicitation.url` on an operation with a preflight,
   anything else is `confirmation_invalid`.
   - `action: "accept"` with `content.confirm === true`: the token is
     consumed (outcome `used`) right before the operation runs, as on
     route 1;
   - anything else (`decline`, `cancel`, `confirm` false or not `true`,
     no `confirm` answer at all): the token is consumed (outcome
     `declined`), nothing runs, and the answer is `declined`;
   - a second retry with the same `requestState` is `confirmation_used`,
     whatever it answers; a tampered, foreign or expired one, another
     OAuth client, another operation, or changed arguments, is
     `confirmation_invalid` or `confirmation_expired` and consumes
     nothing (a stage `confirm` state lives 5 minutes from the first
     call, the person's answer included, as a route 1 token; the client
     contract says so to client authors);
   - `inputResponses` without `requestState` is `confirmation_invalid`;
     so is a `confirmationToken` argument next to them, except the very
     token that opened the form (point 5): the client repeats the call
     that opened the form, so that call's arguments come back with it.
   A `requestState` or `inputResponses` on a call that asked for no input
   (a read, a write without confirmation, an agent run's bridge, a
   request that declared no elicitation mode, the legacy generation) is
   `400 request_state_invalid` and runs nothing. That, a malformed state
   or `inputResponses` (the Worker's own check, below) and a stage
   `upload` state that fails (see "Files") are the only `-32602`
   `invalid_request_state` answers; every stage `confirm` state that
   does not verify is one of the tool errors above.
4. The audit event of the run records `via: "elicitation"` and the OAuth
   client id. A host can accept a form on its own (hooks, SDK callbacks),
   so an accepted form is the client's word that the person agreed, as a
   resent token is; the audit keeps which client said so.
5. Steps for the model before the form (2026-11-25, review of C7). An
   operation's `prepareConfirmation` may return `callerSteps`: what the
   model itself must do before anyone confirms. The one today is the
   upload link (`envio` line) of a files-mode `ravi.pages.ship`: the
   files must be uploaded before the confirmed call publishes them, and a
   form answer reaches the Console without the model in between, so the
   link cannot ride in a form. For such a call a form client gets the
   route 1 preview (its `changes` then the steps, a stage `confirm` token
   that carries the prepared input) with a summary saying to do the steps
   and call again with the same arguments plus the token, after which the
   client asks the person. That call (the same arguments are required; the
   token alone is `confirmation_invalid`) verifies the token as route 1
   does, does not spend it, and answers the form of point 2 with that
   token as `requestState` and the change described from the arguments
   (never the steps). The retry is point 3: only the person's yes runs
   the write, once. A token without a prepared input, or for an operation
   that prepares nothing, is still `confirmation_invalid`.
   **The answer to this form (second review, 2026-11-25).** The client
   repeats the call that opened the form, as the `input_required` rule
   asks: the same arguments, the `confirmationToken` included, plus
   `requestState` and `inputResponses`. That answer is accepted when the
   `confirmationToken` argument is byte for byte the `requestState` and
   the state verifies as a stage `confirm` token minted to open a form
   (`fo`); the state binds the person, organization, bridge, OAuth
   client, operation and arguments as in point 3. Any other token next to
   an answer (another token, a non-string, the state of a form no token
   opened copied into the arguments) is `confirmation_invalid` and spends
   nothing. The confirmation stays single use: `accept` runs once,
   `decline`/`cancel`/`confirm` false answer `declined` and run nothing,
   and a replay of either, with or without the token, is
   `confirmation_used`. The token is minted with `fo` only for a form
   client's preview with steps, and an `fo` token is
   `confirmation_invalid` on route 1, so no token both opens a form and
   confirms on route 1; a route 1 preview's token does not open a form.
   An answer that leaves the token out of the arguments is accepted too:
   the state alone binds the same call, and it is the same single-use
   token. In `tools/list`
   a form client's write whose operation prepares keeps a
   `confirmationToken` property described as only for that case, and its
   one guidance sentence says the same. A client that declared `files.upload`
   gets no upload link (see "Files"); this applies to the form clients
   that did not.

**A missing organization secret (URL elicitation).** `ravi.actions.cursor.launch`
and `ravi.actions.devin.start` need the organization secret
`CURSOR_API_KEY` or `DEVIN_API_KEY`. Their operation definitions carry a
`preflight(actor, input)` (`console/operations` rule 13): after the
input is validated it runs the launch's own role, feature and project
checks, then asks whether the key is set without reading its value
(`orgSecretExists`: nothing is decrypted and its last use does not move).
The secret readers live in a leaf module,
`src/server/console/cloud-agents/secret-values.ts`, which the operations
load lazily: loading `cloud-agents/secrets.ts` first enters that module's
import cycle and throws before anything runs.
It returns null when the key is set, `{message, path, refusal}` when it
is missing and the person may set secrets, and throws the refusal
(`409 cloud_secret_missing`) when it is missing and the person may not.
The preflight runs only for a modern request on a person's bridge that
declared `elicitation.url`; every other call behaves as before (the
secret is checked when the confirmed call runs and its absence is
`cloud_secret_missing`).

1. When the secret is missing and the person's org role may set
   secrets (owner or admin, `organization.cloud_agents.manage`), the
   first call returns `input_required` with `{secret: {method:
   "elicitation/create", params: {mode: "url", message, url}}}` (no
   `elicitationId`: a 2026-07-28 embedded request has none) and
   `requestState` an `rmc2` of stage `secret` (15 minutes, no `in`). The
   request id is always `secret`. The URL is `consoleLinkBase()` plus
   `orgPath(orgSegment(org), "/p/<projectId>/cloud/secrets")`, the
   Console's own secrets page (the organization's slug from the
   membership re-read, its id when the slug is taken by a Console path).
   It has no query, carries no secret and is not pre-authenticated; the
   secret is typed only on that page. Other roles get
   `cloud_secret_missing` at once.
2. The retry with `accept` consumes the stage `secret` token (outcome
   `used`) and runs the preflight again. With the secret present the
   call continues to the confirmation with a new token (route 2 when the
   client declared `elicitation.form`, else route 1). Still missing, it
   is the preflight's refusal, the `cloud_secret_missing` tool error,
   never a second URL request. Anything but `accept` on `secret` is
   `declined` (outcome `declined`).
3. On the modern generation the Worker renders `cloud_secret_missing` as
   a tool result with `isError: true`. The legacy generation keeps its
   answer (`-32603` with `data.error = "cloud_secret_missing"`).

**What the Worker does with elicitation.** It forwards a modern retry's
`requestState` and `inputResponses` unchanged; a `requestState` that is
not a string of 1 to 4096 characters, or `inputResponses` the Console
would refuse (not an object, more than 8 answers, a key outside 1 to 64
characters, an answer that is no object or whose `action` is not
`accept`, `decline` or `cancel`, a `content` that is present and no
object: the wrapped `{method, result}` form included), is `-32602`
("Invalid or expired requestState", `data.reason =
"invalid_request_state"`) without a Console call, never a tool error
about the arguments. The legacy generation
never forwards either. It rebuilds an `input_required` from the Console's
answer, keeping per request only `method` (`elicitation/create`) and the
fields of its mode (`mode`, `message`, plus `requestedSchema` for `form`
or `url` for `url`); a mode the request did not declare, a `url` that is
not an absolute http(s) URL, no request or more than 8, or a
`requestState` that is not a string of at most 4096 characters is
`-32603` `unsupported_outcome`, and nothing of it reaches the client.
Neither the state nor the link goes into telemetry.

No other flow uses URL elicitation. The Pages upload link moves to the
files extension for clients that declare it (see "Files").

### Error mapping

| Console answer | MCP answer |
|---|---|
| `404 operation_not_found` | JSON-RPC `-32602` Unknown tool |
| `403 scope_required` (`reason` = scope) | HTTP `403` `insufficient_scope` challenge |
| `403 mcp_access_revoked` | JSON-RPC `-32003` |
| `400 payload_invalid`, `403 operation_forbidden`, `403 capability_class_not_allowed`, `403 cloud_run_write_not_approved`, `409 confirmation_invalid` / `confirmation_expired` / `confirmation_used` / `operation_confirmation_required`, `429 operation_rate_limited`, `503 operation_unavailable` | tool result `isError: true`, `structuredContent: {error, fieldErrors?, reason?}`; the text repeats `reason` and `fieldErrors` (both generations) |
| `409 cloud_secret_missing` | modern: tool result `isError: true`; legacy: JSON-RPC `-32603` as before |
| `404 task_not_found`, `404 skill_not_found`, `400 request_state_invalid` (modern only) | JSON-RPC `-32602` |
| `400 capability_required` with `requiredCapabilities` (modern only) | HTTP `400`, JSON-RPC `-32021` with `data.requiredCapabilities` |
| unreachable Console (a fetch failure, a `3xx` or an opaque redirect) | `tools/call`: the `operation_unavailable` tool result (`isError: true`; the outcome is unknown and the Worker never resends); every other method: JSON-RPC `-32603` `console_unreachable`. Both are recorded with `status_class = upstream_unavailable` |
| other | JSON-RPC `-32603` |

The texts of `confirmation_invalid`, `confirmation_expired` and
`confirmation_used` depend on the route the call took
(`workers/mcp/src/console-mode.ts`), not only on what the client
declared:

- A modern request that declared `elicitation.form` and carried
  `requestState` or `inputResponses` (the person's answer to a form,
  route 2), or sent no `confirmationToken` argument, gets
  `FORM_TOOL_ERROR_TEXT`. The model holds no token there, so it is never
  told to call without one or to ask for a new preview: the first two
  say that nothing changed and to call the tool again only if the person
  still wants the change (their client asks them again),
  `confirmation_used` that the change may already have been applied and
  to check with the read tools before calling again, and only if the
  person still wants it.
- A modern request that declared `elicitation.form`, sent a
  `confirmationToken` argument and carried neither `requestState` nor
  `inputResponses` is on the token route (the preview of an operation
  with steps first, point 5 of route 2: `ravi_pages_ship` with files)
  and gets `FORM_TOKEN_TOOL_ERROR_TEXT` for `confirmation_invalid` and
  `confirmation_expired`: nothing changed, call again without
  `confirmationToken` and only if the person still wants the change, do
  the steps a new preview lists, and their client then asks them to
  confirm. Without that, the model resends the expired or foreign token
  and gets the same error again. `confirmation_used` does not come from
  this route (the token is not spent before the form) and keeps the
  route 1 text.
- The legacy generation and modern requests without the form keep the
  route 1 texts byte for byte.

A successful call returns `content: [{type: "text", text: JSON}]` and
`structuredContent` (the output object, or `{result}` for a
non-object).

### Tasks

The tasks extension (`io.modelcontextprotocol/tasks`, 2026-07-28) lets a
long call answer at once with a task the client polls. The SDK has no
tasks runtime; the Console owns the tasks in `mcp_tasks`
(`src/server/mcp/console-tasks.ts`) and the Worker relays.

- **When.** Only for `tools/call`, only when the request declared the
  extension (`protocol.client.tasks`), the bridge is a person's, the
  caller's token names an OAuth client (a task row is bound to one), and
  the call is past its confirmation (and, for a files-mode publish, past
  the upload). Otherwise the call answers exactly as it would without
  tasks. An operation opts in with `mcpTask` on its definition:
  `ravi.cloud_agents.runs.start` (`cloud_run`) and the files-mode retry of
  `ravi.pages.ship` (`background`, wired with the files extension).
  Legacy clients keep the 25 s ceiling.
- **Every other operation stays inline.** Checked against the 25 s
  Worker-to-Console ceiling: the Bases, Library, bugs, feedback, comments
  and inbox writes are bounded database writes; `ravi.mail.send`,
  `ravi.channels.deliver`, `ravi.cloud_agents.runs.message`,
  `runs.stop`, `approvals.decide` and `questions.answer` hand one message
  to a provider or a stream and return when it is accepted;
  `ravi.actions.cursor.launch` and `ravi.actions.devin.start` make one
  provider call that starts a remote job and returns its id;
  `ravi.bases.rows.agent_fill` stores a value an agent already produced;
  the reads are bounded queries (paged lists, one transcript, one
  retrieval with a result cap). None waits for work that outlives the
  call. `runs.start` itself also returns as soon as the run exists: its
  task follows the run, not the call.
- **Id and binding.** The task id is `mct_` plus 32 random bytes in
  base64url; only its SHA-256 is stored (`task_id_hash`). The row is
  written before the result returns, so `tasks/get` resolves at once.
  Every lookup binds organization, bridge, OAuth client and subject; an
  unknown, foreign, malformed or expired id answers the same `404
  task_not_found` (JSON-RPC `-32602` "Task not found or expired"). An
  agent run's bridge and a token without an OAuth client own no task, so
  every id is unknown to them. A task that reached a terminal status
  keeps it: every status change is a conditional update of a `working`
  row.
- **Console answers.** `tools/call`: `{status: "task", operationId,
  class, task}`. `tasks/get`: `{task}`. `tasks/update` and
  `tasks/cancel`: `{acknowledged: true}`. A `task` holds `taskId`,
  `status`, `statusMessage?`, `createdAt`, `lastUpdatedAt`, `ttlMs` and
  `pollIntervalMs`; a `completed` one an `outcome` (`{type: "output",
  output, isError}` or `{type: "tool_error", status, error, reason?,
  fieldErrors?}`), a `failed` one an `error` (`{code, message}`). The
  Worker renders the outcome as `tools/call` renders a call: an output as
  `content` plus `structuredContent`, a registry error as the `isError`
  tool result of its code (`TOOL_ERROR_TEXT`, or "The call ended with an
  error. Check with the read tools what changed before trying again." for
  a code it has no text for).
- **Creation result:** `{resultType: "task", taskId, status: "working",
  statusMessage?, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs}`, only
  to a request that declared the extension (the Worker refuses it
  otherwise, `-32603` `unsupported_outcome`).
- **`tasks/get`** re-reads the membership (a revoked member gets
  `-32003`) and returns the task with `resultType: "complete"`: a
  `completed` task carries `result`, a `CallToolResult` with its own
  `resultType: "complete"`; a tool error is `completed` with
  `result.isError: true`; `failed` carries `error` (`{code, message}`)
  and means a protocol error only. No task asks for input, so
  `input_required` is never a task status today (the Worker refuses one).
  A `taskId` that is not a string of 1 to 200 characters is `-32602`
  from the Worker, without a Console call.
- **`cloud_run`** (`ravi.cloud_agents.runs.start`): the run starts inside
  the confirmed call; `ref_id` is the run id from the operation's output,
  `pollIntervalMs` 10 000, `ttlMs` 24 hours. A run that already ended, or
  an output that names no run, is answered with the output as without
  tasks. If the row cannot be written, the call answers the run's output
  (the run started once). Each `tasks/get` runs
  `ravi.cloud_agents.runs.get` with `{runId}` through `runOperation` as
  the person on surface `mcp`, so the mcp module imports no cloud agents
  code and the read is gated, limited and audited like a tool call. The
  run's output is read again on each poll and never stored; the task's
  status and message are stored when they change. A completed task
  follows its run: a follow-up message (`ravi.cloud_agents.runs.message`)
  reopens the run, and the task stays `completed` while its result shows
  the run as it is now (`isError` from the run's status now), so a client
  that needs the result at completion reads it once. When the person can
  no longer read the run (an administrator took it over), `tasks/get` of
  the completed task answers that read error and the task stays
  `completed`. Run status to task status:

  | Run status | Task |
  |---|---|
  | `starting`, `running` | `working` |
  | `waiting_approval`, `waiting_input` | `working`, `statusMessage` "Waiting for a person in the Ravi Console" |
  | `completed` | `completed`, `result` = the tool result of the `runs.get` output |
  | `failed`, `budget_exceeded` | `completed`, `result` = the tool result of the `runs.get` output with `isError: true` |
  | `stopped` | `cancelled`, `statusMessage` "The cloud run was stopped." |
  | any other (a newer cloud agents module) | `working` (never terminal; the TTL bounds it) |

  A `runs.get` that answers `403` or `404` while the task is `working`
  (the person lost access to the run, say) fails the task for good:
  `failed` with `error: {code: -32603, message: <its error code>}`. Any
  other error (the per-actor rate limit, the provider away) fails that
  poll only (JSON-RPC `-32603` with the code), and the task keeps its
  status. A `cancelled` or `failed` task is answered from its row,
  without reading the run.
- **`background`**: the confirmation token is spent before the answer
  (the run comes after it, so a retry never runs it twice), the row is
  written as `working` with `lease_expires_at = now + 300 s`, then the
  work runs in `after()` (`next/server`); the `tools/call` route exports
  `maxDuration = 300`. Right before it dispatches (`runOperation`'s
  `beforeDispatch`) the work reads the row again and runs nothing unless
  it is still `working`. Right before its irreversible step
  (`runOperation`'s `beforeCommit`: a staged publish's default host and
  finalize) the work claims the row in one statement: `commit_started_at
  = now` and `lease_expires_at = now + 300 s`, only while the row is
  `working`, not cancelled, not claimed and within its lease; when the
  claim fails the work commits nothing. The output is written to `result_json` as an
  `output` outcome (at most 256 KiB, otherwise the task fails with
  `result_too_large`), a registry error as a `tool_error` outcome
  (`completed`), any other error as `failed` `internal_error`; the
  outcome is written only while the row is still `working`.
  `pollIntervalMs` 3000. A `working` row past its lease reads, and is
  stored, as `failed` with `{code: -32603, message: "interrupted"}` (the
  update checks the lease again, so a claim that renewed it wins), and
  a result that arrives later is dropped; the publish is idempotent by
  its key, so publishing again is safe. `expires_at` is completion plus
  1 hour, and `ttlMs` reports the time from creation to `expires_at`
  (lease plus 1 hour while working).
- **Acknowledgement.** The Worker answers `tasks/update` and
  `tasks/cancel` with `{resultType: "complete"}` only when the Console's
  `200` body carries `acknowledged: true`; any other `200` body is `-32603`
  `unsupported_outcome`. The Worker never follows a redirect from the
  Console (`redirect: "manual"`; a `3xx` counts as unreachable: `-32603`
  `console_unreachable` here, the `operation_unavailable` tool result on
  `tools/call`, see "Error mapping"), so a request that did not reach the route (a
  sign-in redirect) is never mistaken for an acknowledgement and its
  signed headers go nowhere else. Every route the Worker calls
  (`/api/internal/mcp/console/**`) is a public auth path of the Console
  (`src/lib/auth/public-paths.ts`; a test walks the folder), since the
  Worker has no browser session.
- **`tasks/update`** is acknowledged (`{resultType: "complete"}`) after
  the lookup; it changes nothing.
- **`tasks/cancel`** is acknowledged after the lookup. A `working` task
  becomes `cancelled` (`cancel_requested_at` is set), and `tasks/get`
  answers `cancelled` from then on; a finished task stays as it is.
  - `background`: the work checks the row before it dispatches and runs
    nothing once it is cancelled, and its commit claim fails on a
    cancelled row, so a cancel that lands before the claim publishes
    nothing; a result that arrives after the cancel does not overwrite
    `cancelled`. A cancel that lands after the claim (a publish under
    way) is acknowledged and changes nothing: the cancel is cooperative,
    and the task ends with what the work did, never `cancelled` over a
    live publish. A cancelled background task is served for 1 hour.
    Note for clients: the claim lands within milliseconds of the task's
    creation for a files publish, so most cancels of one arrive after it,
    and the acknowledgement is the same either way. A client learns the
    outcome only from `tasks/get`: after a cancel acknowledgement it
    should read the task once more and show the status it reads, not
    assume `cancelled` (the OSS client's ADDENDUM A8 assumes it today; see
    `RUNBOOK.md`).
  - `cloud_run`: the run keeps going (detach, not stop): Claude Code sends
    `tasks/cancel` when a person stops a turn, and a run spends the
    organization's budget only on a deliberate stop. The cancelled
    task's `statusMessage` says the run keeps going and to stop it with
    `ravi_cloud__agents_runs_stop`.
- **Rate.** `tasks/*` count in the task polling bucket (60 per minute per
  bridge and OAuth client, see "Rate Limiting"). To pick the bucket the
  Worker reads and sorts a POST before the rate limits (sorting is pure);
  a body that is not JSON is still refused after the limits, as before.
  A bridge's `rate_limit_overrides_json.tasksPerMinute` overrides the 60.
- **Results at rest.** A background task keeps its output (the publish
  result: URLs and ids, no page bytes) in `result_json`. A row past
  `expires_at` is never served. The Console clears `result_json` and
  `error_json` of expired rows of the organization whenever it creates a
  task there, and the Worker's daily purge deletes them, so an output is
  served for at most 1 hour after completion and stored until the next
  purge at the latest. A cloud run's output is never stored. Task rows
  are not telemetry: no event, log or audit row copies `result_json` or a
  task id; the telemetry of `tasks/*` records the method only.
- **Purge.** The Worker's `scheduled()` handler, on the existing 03:00
  UTC cron, runs the usage rollup and `purgeExpiredConsoleState`
  (`workers/mcp/src/db.ts`), each whatever the other does: it deletes
  `mcp_tasks` rows with `expires_at < now` and `mcp_confirmations` rows
  with `expires_at < now - 1 day`. The module contract matches jobs to
  crons by Worker config and schedule, and the `worker-usage-rollup` job
  of `modules/mcp/module.json` already declares that cron, so the purge
  needs no new job entry.

### Skills

The skills extension (`io.modelcontextprotocol/skills`) serves the
organization's published Library skills (rules for what is served:
`console/library`, "Skills over MCP").

- Three registry operations, `ravi.library.skills.list|get|read`
  (`src/server/console/operations/library-skills.ts`), on their own
  surface `mcp_skills`: class `read`, not for guests, registered
  statically, never in `tools/list` and never callable through
  `tools/call`. `src/server/mcp/console-skills.ts` calls them through
  `runOperation` with `actor.surface = "mcp_skills"`, so every skills
  request is gated, rate limited and audited like a tool call.
- Person's bridges only: an agent run's bridge gets an empty list and
  `-32602` on get and read.
- Without `mcp.console.skills.read`: `skills/list` answers an empty list;
  `skills/get` and `resources/read` answer the HTTP `403`
  `insufficient_scope` challenge naming `mcp.console.skills.read`. With
  the organization switch off: an empty list, and `-32602` on get and
  read exactly as for a skill that is not published (`skill_not_found`);
  a client cannot tell the switch from a removed skill (a distinct
  answer would be a contract change, left to the owner).
- URIs: `skill://org/<slug>/SKILL.md` for an org skill and
  `skill://project/<projectSlug>/<slug>/SKILL.md` for a project skill;
  the skill's other files are at the same prefix plus their path.
- An entry is `{uri, frontmatter, resources, _meta}`:
  - `frontmatter` is `(await skillEntry(prefix, {"SKILL.md":
    content})).frontmatter` from `@modelcontextprotocol/server/ext/skills`
    (its own frontmatter parser, so no YAML dependency);
  - `resources` lists every file of the version as `{uri, digest:
    "sha256:" + the stored hex, size: the stored byte length}`, from
    `library_files` without loading the other files' text; the SKILL.md
    digest `skillEntry` computes equals the stored one;
  - `_meta: {"bot.ravi/library": {ref, version, contentHash}}`.
- A skill whose frontmatter `name` is not its slug, or that `skillEntry`
  refuses, is left out; the list operation's output counts them
  (`skipped`), and the Worker does not pass the count on. `skills/get`
  and `resources/read` answer `-32602` for it, as for an unpublished
  skill. Known gap: the Library's publish accepts such a skill and tells
  nobody that MCP clients will not see it.
- Paging: 50 entries per page with an opaque cursor; org skills first,
  then by project slug, then by slug.
- `resources/read` returns the stored text unchanged (`text/markdown` for
  `.md`, `text/plain` otherwise), only for URIs in the skill's current
  manifest; any other URI is `-32602`.
- Two projects may publish the same slug: two entries with the same
  frontmatter name and different URIs. Clients tell them apart by URI.
- The Library reads behind the operations (the selection, the keyset
  order in the `"C"` collation, manifests and `SKILL.md` texts) are in
  `src/server/console/library/mcp-skills.ts`; the operations take them as
  a replaceable store.
- The Worker relays each answer with `resultType: "complete"`, the cache
  hints (`ttlMs: 300000`, `cacheScope: "private"`) and the server info.
  A Console `404 skill_not_found` or `400 payload_invalid` is `-32602`; a
  Console answer without the method's shape is `-32603`
  `unsupported_outcome`. Telemetry records `skills_list` (no `tool_name`,
  never the cursor), and `skills_get` and `resources_read` with the
  address as `tool_name`.
- **The organization switch** (`mcp_org_settings.skills_enabled`, on
  without a row; `src/server/mcp/org-settings.ts`). `GET` and `PATCH
  /api/internal/mcp/settings` (session, selected organization, then the
  `console.connectors` gate, as the bridge routes): `GET` answers
  `{skillsEnabled, canManage}` to every member; `PATCH {skillsEnabled}`
  takes exactly one boolean (`400 payload_invalid` otherwise) and only
  from a role allowed `organization.settings.manage`, owners and admins
  (`403 organization_forbidden` otherwise), and only from the Console's
  own pages (`403 forbidden` otherwise); turning skills on from an
  impersonated session is `403 impersonation`, turning them off is not
  (`src/server/mcp/settings-request.ts`). The write inserts the row at
  its default, locks it, and changes it with its
  `mcp.skills_setting.changed` audit event in one transaction, so two
  changes at once write one event per real change. The panel
  (`src/features/mcp/skills-setting-panel.tsx`,
  `OrgSettingsMcpSkillsPanel`) is the mcp module's contribution to
  `core/org-settings-panels`; it shows only in an organization with
  `console.connectors` and only to a member the settings answer
  `canManage` for. Known limit: it renders nothing while the settings
  load or when they fail to load (no skeleton, no error), so a failed load
  hides the switch without a word; a skeleton and an inline error with a
  retry are left to a follow-up.

### Files

The files extension (`io.modelcontextprotocol/files`, an experimental
draft) lets a client upload the files of a files-mode `ravi.pages.ship`
out of band, so no upload link reaches the text the model reads.

- **The variant.** `tools/list` for a request that declared
  `files.upload` describes `ravi_pages_ship` with `files: {type: "array",
  minItems: 1, maxItems: 10, items: {type: "object", "x-mcp-file":
  {maxSize}, required: ["id", "mimeType", "size", "digest"], properties:
  {id, mimeType, size, name, digest: {algorithm: "sha-256", value}, data}}}`
  plus `paths: string[]` aligned by index. `x-mcp-file` sits on the array
  items, never on the schema root; `maxSize` is the Pages per-file limit;
  `maxItems` 10 matches the per-call limit of Claude. Other clients get
  today's schema.
- The Console turns the variant into today's manifest before validation:
  `{path: paths[i], sha256: hex of the base64url digest, sizeBytes: size,
  contentType: mimeType}`. Inline `data` is a tool error (the server
  advertises no inline size), and so are `paths` that do not align.
- A `files` item in the FileInput shape without `data` from a request
  that did not declare `files.upload` is HTTP `400` `-32021` with
  `data.requiredCapabilities = {extensions:
  {"io.modelcontextprotocol/files": {upload: {}}}}`.
- **Order.**
  1. First call: the checks that need no bytes (role, route and
     visibility, the manifest as the upload session checks it: safe and
     distinct paths, the per-file, total size and count limits, then
     project write access and a cloud run's project), then the
     confirmation (route 1 or 2). A manifest the session would refuse is
     `payload_invalid` here, so the person is never asked to confirm a
     publish that cannot open. The session keeps each path decoded and
     the finalize normalizes that stored path again, so a path whose
     decoded form would decode again differently (`100%25.css` kept as
     `100%.css`, `a%2520.css` kept as `a%20.css`) is `payload_invalid`
     here too. `files` and `paths` must be JSON arrays:
     sent as JSON text they are `payload_invalid` here, since the Worker
     matches each target to a file input of the arguments as sent. The
     preview of these clients has no upload link line.
  2. Confirmed call: the confirmation token is consumed, then an upload
     session opens as for today's files mode, keyed by the `jti` of a new
     `rmc2` of stage `upload` (60 minutes, the hour a client keeps a
     `requestState`). The session and its targets live 75 minutes
     (`UPLOAD_SESSION_TTL_MS`, `createPageUploadSession`'s `ttlSeconds`),
     15 past the token, so a retry the token still accepts finds the
     session alive at the finalize; a session found again by its
     idempotency key keeps its own expiry. The answer is `upload_required` with one target per file from
     the Pages upload policy: `{fileId, url, method: "PUT", headers,
     credentials: "omit", expiresAt}`, and `requestState` = that token.
     The token carries the staged input (never the file inputs) and `cv`.
     Targets are paired with files by the normalized (decoded) manifest
     path, the path the session keeps, so `assets/dark%20mode.css` gets
     the target of `assets/dark mode.css`; step 1 admits only paths whose
     decoded form is stable, so the retry publishes that path.
     A target that is not a PUT to an https URL without userinfo, matches
     no file or more than one, or carries a forbidden header is `503
     operation_unavailable` (`reason: upload_targets_unavailable`): nothing
     is answered half-shaped. The forbidden headers are credentials
     (`Authorization`, `Cookie`, `Set-Cookie`), the Fetch standard's
     forbidden request headers (`Host`, `Content-Length`, `Connection`,
     `Origin`, `Referer`, `Proxy-*`, `Sec-*` and the rest) and the
     forwarding and method-override headers (`Forwarded`, `X-Forwarded-*`,
     `X-HTTP-Method-Override` and kin); the Worker checks the same list.
  3. Retry with the same arguments and `requestState`: the stage `upload`
     token is verified and consumed, then the staged publish runs. The
     retry repeats the call that got `upload_required`, so after route 1
     its arguments still hold the `confirmationToken` that confirmed: the
     state names that token by its digest (`ot`) and the retry is accepted
     with exactly that token or without any (second review, 2026-11-25); its
     finalize checks and re-hashes every file. With tasks declared it runs
     as a `background` task: the task's guard runs before the dispatch,
     and the task's commit claim right before the default host and the
     finalize (`runOperation`'s `beforeCommit`), so a cancel that lands
     before the claim changes nothing, and one that lands after it leaves
     the task to answer the published page (see "Tasks"). The preview and
     the confirmed call are never tasks.
- **Wiring.** The operation describes its files flow with `mcpFiles` on
  its definition (`console/operations`): `filesIn`, `needsUpload`,
  `toOperationInput`, `precheck` and `openUpload`; `inputSchema(surface,
  {filesExtension})` gives the variant. `console-tools.ts` knows no
  operation by name.
- **Errors.** A consumed, invalid or expired `requestState`, another
  principal, another OAuth client, changed arguments, a token sent next
  to it other than the one its `ot` names (any token, after a form), or
  a stage `confirm` token sent as one is `400 request_state_invalid`
  (`-32602`). A stage `upload` token sent as a
  `confirmationToken` is `confirmation_invalid`. A request that no longer
  declares `files.upload` is `capability_required` (`-32021`) before its
  state is read. A client that declared `files.upload` and sends the
  manifest form (`{path, sha256, sizeBytes}`) is `payload_invalid`: it is
  told to list file inputs and never gets an upload link. Missing or
  different bytes are a tool error, nothing is published and the upload
  is used up: the text says to call again with the files, so the person
  confirms again and the client uploads again.
- Targets and `requestState` are never logged, traced or written to
  telemetry or audit.
- Clients that do not declare `files.upload` keep today's upload link
  (`rpu1`, `console/operations` rule 11): it is their only way to send
  files. A client that declared `elicitation.form` gets it in the preview
  of route 2, point 5, before the form, so the model uploads before the
  person confirms; the form never carries the link.

### Deploy order

1. The Console merges first: migration `0074`, the routes and the three
   security fixes. A Worker that predates the 2026-07-28 generation sends
   no `protocol` block, so the Console answers it as today apart from
   those fixes.
2. Then the Worker: `bun run mcp:worker:dry-run`, then `bun run
   mcp:worker:start-check` (the entry really starts in workerd), then
   `bun run mcp:worker:deploy`, run by hand by the owner. The entry
   module (`workers/mcp/src/index.ts`) exports only the default handler,
   the Durable Object classes and functions: workerd refuses to start a
   Worker whose entry exports anything else, such as a constant.
3. Probe both generations: a legacy `initialize` (Claude Code), an SDK
   v2 client with `versionNegotiation: {mode: "auto"}`, and a Managed
   Agents cloud run.

The steps, the counts to take before the merge, the probe checklist and
the rollback are in `RUNBOOK.md` next to this file.

Deploy the Worker soon after the Console merge. Until it is deployed,
the Worker that predates this work has no `TOOL_ERROR_TEXT` entry for
`capability_class_not_allowed` or `confirmation_used`, so a write call on
a read-only bridge and a reused confirmation token reach clients as
JSON-RPC `-32603` "The Ravi Console could not answer this request." with
`data.error` set to the code, not as the `isError` tool results described
above; nothing runs in either case. Its `operation_unavailable` text also
still says that repeating a confirmed call with the same token never
applies it twice, which now ends in `confirmation_used`. Both are fixed
by the Worker deploy (its new texts only add entries, so they are safe
against either Console).

A Worker deployed before the Console breaks more than the new methods:

- Before `0074` is in the database, its OAuth queries select and insert
  `registration_kind` and `metadata_fetched_at`, so dynamic registration,
  `/authorize` and `/token` fail (`42703`) for every bridge, legacy
  clients included; every telemetry insert fails too (it always writes
  `protocol_version`), and so does the daily purge, while the rollup
  still runs. All of it fails closed; telemetry failures do not fail the
  request.
- Before the Console routes are deployed, it calls routes that answer
  `404` (`-32603` for the client); and its per-bridge metadata advertises
  `authorization_response_iss_parameter_supported` while the old approve
  route adds no `iss`, so SDK v2 clients (which check `iss`) refuse the
  sign-in, and client metadata document clients get no loopback port
  leniency from the old approve route's exact redirect match.

Rollback of the Worker is `wrangler rollback`; a Console rollback after
the Worker deploy leaves skills and tasks failing until the Worker is
rolled back too. After a Worker rollback, the old Worker looks a client up
by `client_id` alone, so a metadata document client stored on more than
one bridge resolves to an arbitrary row and its exchange fails closed:
such clients sign in again or register dynamically (`RUNBOOK.md`,
Rollback).

When the migration runs: every build that runs `deploy:build` migrates
the database it is configured with (`scripts/migrate-with-lock.ts` has no
environment guard). If preview builds share the production database, the
first preview build after the journal `when` is stamped runs `0074` there,
and the merge build does not run it again (the migrator runs only entries
newer than the newest applied one). The backfill's 90-day window is then
measured at that build, and a migration merged to main in the meantime
with a lower `when` would be skipped silently. Whether previews share the
production database is a Vercel setting the repository does not show;
`RUNBOOK.md` says what to check and what to run after the merge.

## Telemetry

Every interaction is recorded.

```text
mcp_bridge_events
  id, bridge_id, organization_id, project_id
  event_type    -- connect | disconnect | initialize
                -- tools_list | tools_call | resources_read
                -- prompts_get | error | daemon_offline | rate_limited
                -- discover | skills_list | skills_get
                -- tasks_get | tasks_update | tasks_cancel
  tool_name nullable
  model nullable                  -- when call originates from a
                                  -- model-aware client
  tokens_input nullable
  tokens_output nullable
  cost_estimate_usd numeric(10,6) nullable
  duration_ms
  status_class                    -- ok | client_error | server_error
                                  -- | upstream_unavailable
  request_id
  oauth_client_id nullable        -- FK to mcp_oauth_clients
  client_user_agent nullable
  protocol_version nullable       -- "2026-07-28" on the modern path;
                                  -- on the legacy path the version the
                                  -- request names (initialize
                                  -- protocolVersion or the
                                  -- MCP-Protocol-Version header), else null
  occurred_at
```

Writing an event never fails the request: the Worker catches and logs a
telemetry error (`recordTransportEvent`) and answers the client as if it
had been written. On the Console endpoint `tool_name` is the MCP tool
name, or the skill file URI for `resources_read`; never a task id, a
`requestState`, an upload target or a confirmation token.

Known gaps, accepted for now: on the Console endpoint an HTTP error the
Worker throws before a method has an outcome is not recorded, for any
method and either generation: the `401` of a bearer it rejects, the `403`
`insufficient_scope` challenge (the base read scope, a write's
`mcp.console.tools.write` on `tools/call`, `mcp.console.skills.read` on
`skills/get` and `resources/read`, a task method's scope), the `404` of
an unknown bridge and the `405` of another HTTP method; `429` is
recorded (`rate_limited`). A background task whose lease expires
becomes `failed` `interrupted` on its next `tasks/get` with no event or
log of its own; `tasks/update` and `tasks/cancel` are telemetry events
only, with no audit row, although a cancel can stop a confirmed write
before its commit claim. On the Console side an unexpected error of a
Worker route (anything but a registry error or a bad payload) is logged
as `mcp console request failed` with the request id and the error's name
only, and answered `503 operation_unavailable`.

Rolled up daily into `mcp_bridge_usage`:

```text
mcp_bridge_usage
  bridge_id, day
  calls_total, calls_ok, calls_error
  tokens_input_total, tokens_output_total
  cost_estimate_total_usd
  unique_clients
  daemon_offline_count
```

Aggregation runs as a Cloudflare Cron Trigger on the Worker (daily,
03:00 UTC per organization). Aggregation is idempotent so a re-run
produces the same totals.

Telemetry payloads MUST NOT contain tool arguments, response bodies,
or PII derived from responses. Only sizes, durations, and identifiers.
Task results (`mcp_tasks.result_json`) are not telemetry and are never
copied into events (see "Tasks").

## Cost model (billing readiness)

The Worker computes a `cost_estimate_usd` per event using a
provider-cost table (`mcp_pricing_overrides` keyed by `model`) when
the client identifies the model in the call metadata. This is
**estimate only** — it is a forecast based on declared model, not the
actual provider invoice. It gives Ravi a defensible baseline to bill
the user in the future without making billing decisions today.

Future billing modes the schema MUST support:

- Per-call (any MCP call charged a flat unit price).
- Per-token (input/output tokens × model rate).
- Per active bridge / month (subscription).
- Per project / month (subscription).

## Bridge URL Token Rotation

The path segment `{bridge_token}` in `mcp.ravi.so/{bridge_token}/mcp`
is a public-facing secret. It can leak through proxy logs, screen
recordings, browser history, or screenshots. Compromise alone does
not grant call access (every call still needs a valid OAuth bearer),
but it does identify the bridge to an attacker who might pair it with
a separately-leaked OAuth token.

To keep that combination uninteresting on a long-enough timeline:

- The URL token is 256-bit CSPRNG, encoded as base32 (lowercase, no
  padding) for paste-friendly URLs.
- Rotation cadence default: **90 days**. A daily Worker cron picks
  bridges with `last_url_rotation_at < now() - 90d` and rotates them
  with a 24-hour overlap window so users have time to update their
  client config. After the overlap, the old token returns 401
  `bridge_url_revoked` and clients must reconnect with the new URL.
- Manual rotation via CLI `ravi bridges rotate-url <id>` and Console
  UI button on the bridge detail page; no overlap by default for
  emergency rotation.
- Notification: rotation generates a Console-side notification on the
  bridge owner's account; the new URL appears in
  `/p/{projectId}/bridges/{id}` and is downloadable as updated client
  config snippets.

## Schema

```text
mcp_bridges
  id, organization_id, project_id, created_by_user_id
  session_id (FK to ravi sessions if separate; or stored as
              session_ref text + channel_kind = "mcp")
  channel_id (FK to omni channels; created on bridge insert)
  name, description, status (active | revoked | paused)
  bridge_token_hash             -- SHA-256 of the URL token (URL form:
                                --   mcp.ravi.so/{token}/mcp)
  previous_bridge_token_hash nullable
                                -- valid during 24h rotation overlap
  last_url_rotation_at
  allowed_capability_classes_json
                                -- ["read"] | ["read","write"]
                                -- | ["read","write","destructive"]
  rate_limit_overrides_json nullable
  cached_tools_json nullable
  cached_tools_at nullable
  metadata_json (JSON)
  created_at, updated_at, last_used_at, expires_at nullable

mcp_oauth_clients
  id, bridge_id (FK)
  client_id (random opaque, or the CIMD URL), client_secret_hash nullable
  registration_kind               -- 'dcr' | 'cimd' (default 'dcr')
  metadata_fetched_at nullable    -- CIMD: when the document was read
                                  -- unique (bridge_id, client_id); a plain
                                  -- index on client_id serves lookups by
                                  -- client_id alone
  client_name, software_id nullable, software_version nullable
  redirect_uris_json
  grant_types_json
  token_endpoint_auth_method      -- "none" (public) | "client_secret_basic"
  created_at, last_used_at

mcp_oauth_authorizations
  id, bridge_id, oauth_client_id
  code_hash, code_challenge, code_challenge_method
  scopes_json, redirect_uri, state nullable
  subject_user_id                -- approving Ravi user
  created_at, expires_at, consumed_at nullable

mcp_oauth_tokens
  id, bridge_id, oauth_client_id, subject_user_id
  access_token_hash, refresh_token_hash
  access_token_expires_at, refresh_token_expires_at
  scopes_json
  device_label nullable          -- "Claude Desktop on macbook-luis"
  rotated_from_token_id nullable
  revoked_at nullable
  created_at, updated_at, last_used_at

mcp_bridge_events    -- see telemetry section
mcp_bridge_usage     -- see telemetry section

mcp_confirmations    -- one row per consumed rmc2 token
  jti uuid pk
  organization_id, bridge_id, subject_user_id   -- FKs, on delete cascade
  oauth_client_id nullable                      -- FK, on delete set null
  operation_id
  stage                          -- confirm | upload | secret
  outcome                        -- used | declined
  created_at, expires_at         -- index on expires_at

mcp_tasks
  id uuid pk, task_id_hash unique   -- sha256 of the task id
  organization_id, bridge_id, oauth_client_id, subject_user_id  -- FKs,
                                 -- not null, on delete cascade
  operation_id, input_hash
  kind                           -- cloud_run | background
  ref_id nullable                -- cloud_run: the run id
  status                         -- working | input_required | completed
                                 -- | failed | cancelled
  status_message nullable
  result_json, error_json nullable
  cancel_requested_at, lease_expires_at nullable
  commit_started_at nullable     -- background: the work claimed its
                                 -- irreversible step; never cancelled
  poll_interval_ms, ttl_ms
  created_at, last_updated_at, expires_at
  -- indexes (bridge_id, status) and expires_at

mcp_org_settings     -- absent row: every setting at its default
  organization_id pk (FK)
  skills_enabled boolean not null default true
  updated_by_user_id nullable (FK, on delete set null)
  created_at, updated_at
```

All of them come from one hand-written migration that is safe to run
again, `drizzle/0076_mcp_2026.sql` (`CREATE TABLE IF NOT EXISTS`, `ADD
COLUMN IF NOT EXISTS`, `DROP INDEX IF EXISTS
mcp_oauth_clients_client_id_unique`, `CREATE UNIQUE INDEX IF NOT EXISTS
mcp_oauth_clients_bridge_client_unique`, and `ALTER TYPE
mcp_bridge_event_type ADD VALUE IF NOT EXISTS` for the six new event
types, none of them used in the same transaction). Tables keep the `mcp_`
prefix and their foreign keys point only to core and mcp tables. The
migration also adds `write` to bridges in use, one-shot per bridge (see
"Capability classes on the Console endpoint"). Its first statement is
`SET LOCAL lock_timeout = '5s'`: the migrator holds its locks on
`mcp_oauth_clients`, `mcp_bridges` and `mcp_bridge_events` to the commit,
and a build that queues behind a long reader of `mcp_bridge_events` fails
(and is retried) instead of stalling every token lookup. Its last
statement is `SET LOCAL lock_timeout = DEFAULT`: the migrator applies all
pending migrations in one transaction, and a migration applied after
0074 in the same run waits with the session's lock timeout, not 5 s. The
build log carries no Postgres error for a failed migration (RUNBOOK,
"Before the merge", step 4). The drizzle
snapshots stop at 0071, so `drizzle-kit generate` repeats 0072 to 0074 in
what it writes; its output is trimmed by hand until a snapshot is
committed.

All tables: `organization_id` + `project_id` for the multi-tenant
RLS pattern already used elsewhere, with three exceptions that carry only
`organization_id`: `mcp_org_settings` (an organization's settings),
`mcp_tasks` and `mcp_confirmations` (bound to a bridge). An admin project
move updates the tables with `project_id` (`projectMoveProjectScopedTables`)
and the MCP module's `project.moved` consumer (`moveProjectMcpRows`,
`src/server/mcp/module.ts`) moves `mcp_tasks` and `mcp_confirmations`
through their bridge in the same transaction, so a task in flight stays
readable by its client after the move.

## CLI

```text
ravi bridges create --project <ref> [--name "Claude Desktop / Sales"] [--session <id>]
ravi bridges list [--project <ref>]
ravi bridges show <id>
ravi bridges revoke <id>           # revokes bridge + all tokens
ravi bridges tokens <id>           # lists OAuth clients & token expiry
ravi bridges tokens revoke <id> <token-id>
ravi bridges usage <id> [--since 7d]
```

Project resolution uses the same `resolveProjectRef` helper that
connectors use.

## Console UI

`/p/[projectId]/bridges`:

- List bridges in the project (status, last used, calls/24h, est cost/24h).
- "Create bridge" form (name, optional session pick from existing).
- Detail view per bridge:
  - Connect URL (with copy button + setup snippet for Claude Desktop,
    Cursor, ChatGPT app).
  - The "Allow changes" switch (see "Capability classes on the Console
    endpoint"), or a note for a managed bridge.
  - Live event tail (last 50 events).
  - Per-client list (each registered OAuth client with revoke button).
    A client metadata document client is named by the host of its
    `client_id` URL, with its client name and when the document was last
    read; a dynamically registered client by the name it gave itself,
    marked as not verified (the consent card's rule,
    `mcpConsentClientHost`). The read model (`oauthClientSummary`,
    `src/server/mcp/read-model.ts`) carries `registrationKind`,
    `clientHost` and `metadataFetchedAt`, never the secret hash or the
    redirect URIs.
  - Usage chart (24h / 7d / 30d, calls + tokens + cost).
- A "console mcp" card (`BridgeConsoleNotes`,
  `src/features/mcp/bridge-details.tsx`) says that the same URL ending in
  `/console/mcp` is the Console used as the person who signs in; that it
  answers both generations (2025 revisions with `initialize` and a
  preview token, 2026-07-28 with confirmation forms, tasks, file uploads
  and skills); what a person grants, with the consent screen's own copy
  of the three Console scopes (`scopes.ts`); who turns "Allow changes" on
  (write access to the project) and off (anyone who can open the page);
  and that owners and admins choose in Organization settings whether
  apps receive Library skills (the "Skills" switch).
- Consent screen at `/mcp/authorize` for the OAuth handshake.
- Known limits of this screen, left to its redesign: the new bridge
  details and notes use the legacy utility classes of the screen they
  sit in (`col`, `t-body`, `t-mono`, `t-mute`; `src/ui/README.md` asks new
  code not to), format dates with `toLocaleString()` during render, as the
  rest of the screen does (server and client may differ), and the
  disabled "Allow changes" switch gives a member without write access no
  hint of who can change it. The consent copy of
  `mcp.console.tools.read` ("see your projects, Pages and the Bases views
  you can open") predates this work and undersells the 36 read tools it
  covers (mail, calendar, meetings, knowledge, cloud runs, the Library,
  bug reports); naming those areas, grouped like the write copy, is a
  follow-up.

## Audit

Beyond telemetry, the standard audit log captures lifecycle changes
and policy denials:

- `mcp.bridge.created` / `.revoked` / `.paused` / `.url_rotated`
- `mcp.bridge.allowlist_changed`
- `mcp.bridge.classes_updated` (old and new capability classes; written
  by the "Allow changes" switch and, as `system` with `source`
  `migration.0074`, by the migration's one-shot backfill)
- `mcp.skills_setting.changed` (the organization switch for skills over
  MCP, old and new value)
- Console mode runs write `operations.run.allowed` / `.denied`
  (`console/operations` rule 8); a confirmed write records how it was
  confirmed (`via: "token"` or `"elicitation"`), the token's `jti` and
  the OAuth client id
- `mcp.oauth_client.registered` / `.revoked`
- `mcp.oauth_token.issued` / `.refreshed` / `.revoked`
- `mcp.bridge.consent_granted` / `.consent_denied`
- `mcp.tool_call.denied` (with `reason ∈ { scope_missing,
  capability_class_not_allowed, stepup_missing, stepup_invalid,
  rate_limited, bridge_revoked, bridge_paused }`)
- `mcp.stepup.issued` / `.consumed` / `.expired`

Audit rows never contain plaintext tokens, codes, step-up tokens,
session ids, confirmation tokens, `requestState`, task ids, upload
targets, tool arguments, or response bodies. A confirmation's `jti` is
not a secret: it cannot be turned back into a token.

## Billing Integrity (forward-looking)

Cost estimates are derived from the model declared by the client and
the token counts reported by the daemon. Both are externally
influenced, so v1 treats `cost_estimate_usd` as a forecast — never
an invoice. Before any real billing ships, the schema and pipeline
MUST be tightened against three known abuse vectors:

1. **Model lying** (client declares cheaper model than it used).
   Mitigation: server-side model registry with cryptographic
   attestation from supported clients, OR billing on token counts
   only (regardless of declared model) with a flat rate.

2. **Token undercount** (daemon under-reports tokens to reduce
   billable usage). Mitigation: cross-check against provider-side
   audit logs (Anthropic, OpenAI billing exports) on a periodic
   reconcile, OR have the Worker measure request/response byte sizes
   independently and use those as a billable floor.

3. **Tool spam** (loop calls inflating events). Mitigation: rate
   limiting (see above) absorbs short bursts; sustained patterns
   surface in the anomaly heuristic.

These mitigations are NOT v1 acceptance criteria. They are explicit
prerequisites for flipping the billing flag on.

## Acceptance Criteria

- A user can create an MCP bridge in `/p/{id}/bridges`, copy the
  connect URL into Claude Desktop, complete the OAuth dance through
  the Console consent screen, and call a tool defined on the local
  Ravi agent end-to-end.
- The daemon can be offline at connect time and the client receives a
  graceful `agent_warming` error with cached `tools/list`; once the
  daemon returns, a retried call lands successfully without manual
  reconnect.
- Two separate Claude Desktop installations registering against the
  same bridge get distinct `client_id` rows and can be revoked
  independently.
- Every successful tool call writes a `mcp_bridge_events` row with
  duration, tokens (when present), status_class, and oauth_client_id.
- `ravi bridges usage <id> --since 24h` returns calls / tokens /
  estimated cost totals that match the sum of underlying events.
- Plaintext OAuth tokens are NEVER in Postgres, NEVER in logs, NEVER
  in audit. Only hashes.
- Removing a bridge cascades cleanly: bridge row marked `revoked`,
  all `mcp_oauth_tokens` revoked, NATS subjects drained, future
  requests on the URL return 401 `bridge_revoked`.
- An OAuth client registered with `tools.read` only cannot invoke any
  tool, regardless of its scope set elsewhere.
- A destructive tool call without a valid `X-Ravi-Step-Up` header is
  rejected unconditionally, even with full OAuth scopes.
- A bridge whose `allowed_capability_classes_json` is `["read"]`
  rejects every `tools/call` outside the read set, audits
  `tool_call.denied`, and never reaches the daemon.
- Per-bridge and per-client rate limits trip cleanly under synthetic
  load, surface in `mcp_bridge_events` as `rate_limited`, and recover
  after the window.
- `ravi bridges rotate-url <id>` issues a new path token; the old
  token serves traffic for 24 hours and then returns 401
  `bridge_url_revoked`.
- A standard MCP client given only `mcp.ravi.so/{token}/console/mcp`
  discovers the protected resource metadata from the 401, registers on
  the bridge through the per-bridge issuer, completes consent for
  `mcp.console.tools.*`, and lists and calls Console tools as the
  person.
- A Console write call without a confirmation token changes nothing
  and returns a preview + token; the same call with the token runs
  once; a second use, a token for different input, another bridge or
  another OAuth client, or one past 5 minutes never runs.
- A 2026-07-28 client that declares `elicitation.form` confirms a write
  in a form; the model never holds a token it could resend.
- A legacy client receives the same bytes as before the 2026-07-28
  generation, apart from the three security fixes.
- A bridge without `write` in its classes neither lists nor runs a write.
- A person whose membership or bridge is no longer active gets
  `mcp_access_revoked` on the next call even with a valid token.
