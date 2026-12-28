# Why

The Model Context Protocol made it cheap for any LLM host (Claude
Desktop, Cursor, ChatGPT desktop, Continue, JetBrains AI Assistant,
and many emerging ones) to discover and invoke external tools at
runtime. Today that means each tool integration is a separate
install, separate auth, separate update path on the developer's
machine. Ravi already runs an agent locally per user with a session
model, omni channels, and a permission boundary. We can put a thin
bridge in front of that agent and instantly become "the MCP server"
for every LLM host without rebuilding tool inventories everywhere.

Three design choices flow from that goal:

1. **Bridge as omni channel.** Ravi's omni model already abstracts
   "user identity arrives over a channel and lands on a session".
   Treating an MCP client as just another channel reuses sessions,
   contacts, agent routing, audit, and rate-limiting. We don't
   invent a parallel identity stack.

2. **OAuth 2.1, not bearer tokens.** The MCP 2025-03 authorization
   profile mandates OAuth 2.1 with PKCE and dynamic client
   registration. We adopt it because (a) it's the future-proof
   contract for new MCP clients, (b) it lets users revoke a single
   device without invalidating the bridge for everyone else, and
   (c) it gives us a hook for step-up auth on destructive tool calls
   later. The setup cost is real (~2 days of OAuth plumbing) but
   pays off forever.

3. **Telemetry from day one.** A bridge that runs in production
   without server-side observability has no business model. By
   recording `mcp_bridge_events` per call and rolling up into
   `mcp_bridge_usage`, we make the bridge billable without changing
   the wire later. The cost estimate is a forecast, not an invoice;
   we keep the door open to per-call, per-token, or subscription
   pricing without breaking the schema.

Graceful daemon-offline handling is the experience differentiator.
Other tools fail loudly when their backend isn't running; Ravi
deliberately accepts the request, caches `tools/list`, queues the
call in JetStream, and responds with a soft "agent warming" so the
client can retry without raising errors to the user. That is the
quality of polish that makes Ravi feel less like glue and more like
infrastructure.

### Console mode (K13, 2026-10-18)

People also want their MCP client to work *in the Console*: list their
projects, read a Page, query a Bases view, add a row. That surface
already exists as the operation registry the Page chat agent uses, so
the Console mode serves the same registry instead of inventing MCP-only
tools. Choices:

- **A second MCP server on the same bridge URL**
  (`/{token}/console/mcp`) rather than a new host or a mode flag on the
  daemon path. It reuses DCR, consent, tokens, rate limits and
  telemetry unchanged, and leaves daemon-bridge clients untouched.
- **Separate scopes** (`mcp.console.tools.read|write`). A token the
  person approved for the daemon agent must not silently reach their
  Console data, and the reverse. The consent screen names the Console
  scopes, and RFC 8707 `resource` narrows a token to one server.
- **The Console decides, the Worker relays.** The Worker resolves who
  the token belongs to; the Console re-reads the membership and role,
  so revoking a member or a bridge takes effect on the next call.
- **Two-step writes with a signed token.** MCP had no confirm click,
  so the first call returns a preview and an HMAC token bound to the
  exact input; the second call runs it. Signing with a key derived from
  the existing Worker HMAC key avoids a new secret. (The first version,
  `rmc1`, was stateless and could be replayed for 5 minutes; see below
  for why that changed.)
- **No publish, visibility, invite or delete.** Those change who can
  see what, or cannot be undone; they stay in the Console UI and CLI.
- **Per-bridge issuer metadata and RFC 9728 metadata**, because MCP
  clients discover auth from the server URL alone; without the bridge
  in the registration endpoint, standard clients could not register.

### MCP 2026-07-28 (2026-11, approved by Luís as a seven-phase plan)

The 2026-07-28 revision makes MCP stateless and adds what the Console
mode lacked: a way to ask the person (elicitation), long calls
(tasks), skills and file uploads. Choices:

- **Two generations on one URL, legacy untouched.** Connected clients
  and every Managed Agents cloud run speak the legacy generation. The
  SDK's pure `classifyInboundRequest` sorts each request, legacy goes to
  the unchanged handler, and a golden test pins its bytes. A second URL
  would have made every person reconnect.
- **The Worker stays a hand-written relay.** The SDK 2.4.0 has no tasks
  or files runtime, its stateless legacy leg cannot carry elicitation,
  and it cannot turn a Console scope refusal into an HTTP 403 without an
  out-of-band override. Serving through it would still leave most of the
  modern leg hand-written, next to a second style. Only the classifier
  (and, in the Console, `skillEntry`) is taken from the SDK.
- **The Console decides, by bridge kind.** Whether an answer may ask
  the person, upload or become a task depends on who is calling. A
  person's bridge can; an agent run's cannot, whatever generation its
  client speaks, so a run never confirms its own write.
- **A confirmations table after all: single use.** A review found three
  gaps that reach every client: the write consent named no writes, a
  stateless token could be replayed for its 5 minutes and was not bound
  to a bridge or OAuth client, and the bridge's capability classes were
  stored but not enforced. `rmc2` binds the token to the bridge and to
  the OAuth client row (read from the token id in the Console, so it
  works with the Worker as deployed and survives refresh), and a row
  inserted with `ON CONFLICT DO NOTHING` when the token is used makes it
  single-use. Writing a row only at use, not at every preview, keeps the
  state to what single use needs. The idempotency seed stays the token
  id, so a write the Console finished after the Worker gave up is not
  applied twice; the client is told the change may already be applied.
- **A form when the client can show one, the token otherwise.** A form
  puts the person between the model and the write; the token stays for
  clients without forms. A host can accept a form on its own, so the
  audit records which route and which client confirmed.
- **URL elicitation only for a missing secret.** It is the one flow
  where the person must act on a page; secrets must never pass through a
  form or the model. The link is the Console's own secrets page, not a
  pre-authenticated one.
- **Tasks as a projection.** A cloud run already has a durable row, so
  its task status is read through `ravi.cloud_agents.runs.get` as the
  person; the open mcp module then needs no cloud agents code. A
  files-mode publish can outlive the 25 s Worker ceiling, so it runs
  under a lease and fails visibly when its instance dies. Cancelling a
  run's task detaches: Claude Code cancels when a person stops a turn,
  and that must not stop a run that spends the budget.
- **Skills as registry operations.** Serving them through `runOperation`
  on their own surface gives the same gate, rate limit and audit as
  tools, and keeps Library internals out of the mcp module. Tokens
  without the new scope get an empty list instead of a forced re-consent,
  and an organization can turn the whole feature off.
- **`server/discover` is static.** Clients cache it and connector
  directories expect it to be the same for every user, so per-person
  decisions happen on the methods, not in discover.
- **Files only for clients that declare uploads.** An upload link in
  the model's text is the weakest part of today's files mode; clients
  that can upload out of band never see one, the others keep the link
  because it is their only way.

References checked on 2026-05-20:

- MCP Specification (2025-03 revision): https://modelcontextprotocol.io/specification/2025-03-26/
- MCP Authorization specification: https://modelcontextprotocol.io/specification/2025-03-26/basic/authorization
- MCP Streamable HTTP transport: https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#streamable-http
- OAuth 2.1 draft: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1
- OAuth 2.0 Dynamic Client Registration (RFC 7591): https://datatracker.ietf.org/doc/html/rfc7591
- OAuth 2.0 Authorization Server Metadata (RFC 8414): https://datatracker.ietf.org/doc/html/rfc8414
- OAuth 2.0 PKCE (RFC 7636): https://datatracker.ietf.org/doc/html/rfc7636
- NATS JetStream WorkQueue retention: https://docs.nats.io/nats-concepts/jetstream/streams
- OAuth 2.0 Protected Resource Metadata (RFC 9728): https://datatracker.ietf.org/doc/html/rfc9728
- Resource Indicators for OAuth 2.0 (RFC 8707): https://datatracker.ietf.org/doc/html/rfc8707
- MCP Authorization (2025-06-18): https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization
- MCP Tools, annotations and tool names: https://modelcontextprotocol.io/specification/2025-06-18/server/tools

References for the 2026-07-28 generation, read in November 2026:

- MCP 2026-07-28 changelog, transports and server/discover: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- MCP elicitation (2026-07-28): https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation
- MCP tasks extension: https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks.html
- MCP skills extension: https://modelcontextprotocol.io/extensions/skills/overview
- MCP file uploads extension (experimental draft): https://github.com/modelcontextprotocol/experimental-ext-file-uploads
- Claude connectors and files: https://claude.com/docs/connectors/building/files
- OAuth 2.0 Authorization Server Issuer Identification (RFC 9207): https://datatracker.ietf.org/doc/html/rfc9207
- OAuth Client ID Metadata Document: https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/
- OAuth 2.0 for Native Apps, loopback redirects (RFC 8252 section 7.3): https://datatracker.ietf.org/doc/html/rfc8252#section-7.3
