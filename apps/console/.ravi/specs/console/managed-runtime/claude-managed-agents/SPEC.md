---
id: console/managed-runtime/claude-managed-agents
title: "Cloud Agents on Claude Managed Agents"
kind: feature
domain: console
capabilities:
  - managed-runtime
  - cloud-agents
tags:
  - managed-runtime
  - cloud-agents
  - provider-adapter
  - anthropic
  - claude
  - library
  - scheduled-execution
  - security
applies_to:
  - console-cloud-agents
  - console-library
  - console-mcp-bridges
  - console-operations
  - console-runtime-traces
  - console-usage
owners:
  - ravi-console
status: active
normative: true
---

# Cloud Agents on Claude Managed Agents

## Intent

An agent designed with the OSS CLI and published to the Library runs remotely
on Anthropic Claude Managed Agents. A run starts from the Console, the CLI
(`ravi cloud`), a Console schedule, a Page (page chat or MCP) or a local
agent's task. It uses the organization's own Anthropic API key, the Console
MCP as its Ravi tools, Ravi approvals for writes, and its result lands in
Console Runs.

```text
Library agent version (AGENTS.md, HEARTBEAT.md, agent.json + cloud block)
  -> compileCloudAgent (pure)                     -> compiled_hash
  -> provider projection (skills, environment, agent version)
  -> run: MCP run token + vault + resources + session + user.message
  -> sync: provider events -> runtime traces, approvals, cost, status
  -> result, outputs, usage, inbox, audit
```

Ravi remains the control plane. Claude Managed Agents is one execution
provider behind `CloudAgentProvider`; an OpenAI or self-hosted provider (F4)
is a new adapter and nothing more.

This version (2026-10-19) replaces the June 2026 draft. Decisions D1-D12 below
are binding; the June rules that still hold are kept in "Provider Boundary".

## Source Documentation

Anthropic Managed Agents (beta `managed-agents-2026-04-01`, SDK
`@anthropic-ai/sdk@0.135.0`, `client.beta.agents|environments|sessions|vaults`,
`client.beta.skills`, `client.beta.files`), reviewed on 2026-10-19: overview,
agents and versioning, environments and networking, sessions and session
budgets, events and steering, tools and permission policies, MCP servers and
vaults, skills, session outputs, GitHub repository resources.

## Decisions

- **D1** Anthropic Managed Agents, on their cloud container, is the first
  provider.
- **D2** Cloud agents are separate from the Firecracker "managed Ravi
  installation" drafts (`console/managed-runtime`, `console/ravi-control`).
  Neither changes the other.
- **D3** The Library is the source of a cloud agent. Ravi Apps arrive later as
  MCP servers plus skills; they are not a prerequisite. The OSS contract lives
  in `ravi/.ravi/specs/cloud/agents`.
- **D4** The template is the Library agent definition plus a `cloud` block in
  `agent.json`.
- **D5** Each organization uses its own Anthropic API key, stored encrypted in
  the Console. The key never leaves the server and is never echoed.
- **D6** A run acts as the person who pressed run; a scheduled run as the
  person who scheduled it. Never the operator of an installation, never the
  agent's owner by default.
- **D7** Ravi tools are the Console MCP (`mcp.ravi.so`, Console mode) with a
  run-scoped OAuth token, placed in the session vault as an `mcp_oauth`
  credential with refresh so Anthropic refreshes it; revoked when the run ends.
- **D8** The Console owns schedules and creates sessions. Provider scheduled
  deployments are not used.
- **D9** Container defaults: networking `limited` (package registries and MCP
  hosts allowed), web search and web fetch off, writes outside the container
  ask first (MCP write tools `always_ask`).
- **D10** Hard budget per run, default US$ 5, adjustable per agent
  (`cloud.budgetUsd`) and per run. The organization's monthly amount only
  alerts.
- **D11** The provider session is deleted 30 days after the run ends. The
  Console keeps summary, events and cost.
- **D12** Owner, admin and developer deploy, run and schedule; viewer reads;
  only owner and admin set or remove the key. Open to any organization with its
  own key; the optional env allowlist `RAVI_CLOUD_AGENTS_ORGS` (comma list of
  org slugs or ids; unset means every organization) narrows it.

## Provider Boundary

These rules hold from the June draft:

- Provider ids (agent, environment, session, vault, skill, file) are
  provenance columns. They are never Ravi primary keys, never shown to normal
  users, never authorization authorities.
- The provider beta header and API version live in one constant in
  `providers/anthropic.ts`, the only file that imports `@anthropic-ai/sdk`.
- Provider events are normalized before they reach a Ravi surface. Raw
  provider payloads are not stored in audit metadata or sent to OSS bridges.
- Provider usage is recorded in Ravi metering before any quota or alert reads
  it.
- Any provider failure (outage, rate limit, invalid key, beta change) becomes a
  run or agent state with a code and a message, never silence.
- No long-lived Ravi secret, WorkOS session or browser cookie is sent to the
  provider. The only Ravi credential in a session is the run token (D7), held in
  the provider vault, never in prompts, files or metadata.
- Provider multiagent, outcomes and scheduled deployments are not used in this
  phase.
- Tenants that require Zero Data Retention or a HIPAA BAA stay off until Ravi
  explicitly gates them; the org allowlist is the gate today.

## Module

`src/server/console/cloud-agents/` holds the provider-neutral core:
`compiler.ts`, `crypto.ts`, `credential.ts`, `deploy.ts`, `runs.ts`, `sync.ts`,
`approvals.ts`, `schedules.ts`, `tick.ts`, `mcp.ts` (run tokens), `github.ts`,
`access.ts`, `cli.ts` (HTTP routes) and `service.ts` (the API the Console UI
calls). The cloud block of `agent.json` (`definition.ts`) and the cron parser
(`cron.ts`) are pure and live in `src/server/console/library/`, where the library
validates the block on publish; the cloud agents import them from there.

`providers/types.ts` defines `CloudAgentProvider`: `verifyKey`, `ensureSkill`,
`upsertAgent`, `ensureEnvironment`, `createVault`, `updateVaultCredential`,
`deleteVault`, `createSession`, `sendMessage`, `confirmTool`, `interrupt`,
`getSession`, `listEvents(after cursor)`, `listOutputs`, `downloadOutput`,
`deleteSession`. `providers/anthropic.ts` implements it; `providers/fake.ts`
is the in-memory provider tests use. The core never sees SDK types.

## Configuration

- `RAVI_CLOUD_AGENTS_KEY`: base64 (or base64url), 32 bytes. AES-256-GCM key
  for every `*_encrypted` column. Without it every cloud agents call fails with
  `503 cloud_agents_unconfigured`; nothing else breaks.
- `RAVI_CLOUD_AGENTS_ORGS`: optional allowlist (D12). An organization outside
  it gets `403 cloud_agents_not_enabled`.
- Feature `console.cloud_agents`: available by default, roles owner, admin,
  developer and viewer. A disabled entitlement gives `cloud_agents_not_enabled`.
- `RAVI_GITHUB_APP_ID` and `RAVI_GITHUB_APP_PRIVATE_KEY` (PEM, or PEM in
  base64): needed only to mount repositories.
- `RAVI_MCP_BASE_URL` (default `https://mcp.ravi.so`).

## Storage

Migration `0069_cloud_agents.sql` (idempotent) adds:

- `cloud_agent_credentials`: one non-revoked row per (organization, provider).
  `secret_encrypted`, `key_hint` (last 4), status `active|invalid|revoked`,
  `verified_at`, `last_error`, `monthly_alert_usd`, `alerted_month`.
- `cloud_agents`: one non-archived row per (project, Library item). Deployed
  `library_version_id`, provider agent id and version, environment id,
  `skills_json` (skill content hash -> provider skill id and version),
  `compiled_hash`, `config_json` (resolved cloud block plus provider hashes),
  status `ready|failed|archived`, `last_error`, deployer.
- `cloud_agent_runs`: status `starting|running|waiting_approval|completed|
  failed|stopped|budget_exceeded`, trigger `manual|schedule|task|page|agent`,
  actor and requester, encrypted prompt and result, budget, cost, running
  seconds, tokens, event cursor, run token id, runtime trace session id,
  `origin_json`, `idempotency_key` (unique per organization), error, timestamps,
  `provider_deleted_at`.
- `cloud_agent_approvals`: one row per provider tool-use event (unique per
  run), `tool_name`, `server_name`, `input_hash`, encrypted input preview,
  status `pending|approved|denied|expired`, decision, `consumed_at`,
  `inbox_item_id`, `expires_at` (24 h).
- `cloud_agent_schedules`: cron, timezone, encrypted prompt (null means the
  agent's HEARTBEAT.md), actor (who scheduled), budget, enabled, next and last
  run.

Run events live in `runtime_trace_sessions` (placement `cloud`, runtime
provider `anthropic-managed`, external trace id = run id) and
`runtime_trace_events` (source event id = provider event id). No separate
events table is needed.

## Authorization

- Every call needs `RAVI_CLOUD_AGENTS_KEY`, the allowlist and the feature, in
  that order.
- Reads (credential status, agents, runs, events, outputs, schedules) need
  project read access. Viewers read.
- Deploy, archive, run start, follow-up message, stop, approve, deny and
  schedule writes need org role owner, admin or developer **and** project write
  access.
- Setting and removing the key need org role owner or admin.
- An approval is decided by the run's actor, or by an org owner or admin.
- A follow-up message is sent by the run's actor, or by an org owner or admin,
  who then becomes the run's actor: a new run token in their name replaces the
  old one (revoked) and `cloud_agents.run.actor_changed` is audited.
- `cloud.tools.writes: "auto"` and `cloud.environment.networking:
  "unrestricted"` deploy only when an org owner or admin deploys; anyone else
  gets `403 forbidden`.

## Credential

- Set: validate the key shape, verify it with a cheap provider call, then
  store it encrypted with status `active`. A provider 401/403 is
  `400 cloud_credential_invalid` and nothing is stored. Replacing a key
  replaces the row's secret.
- Never echoed: reads return provider, `configured`, `keyHint`, status,
  `verifiedAt`, `monthlyAlertUsd` and this month's list cost.
- Remove is a revoke: status `revoked`, secret wiped.
- A provider 401 during any later call marks the credential `invalid` with
  `last_error`; calls then fail with `cloud_credential_invalid` until a new key
  is set. No key: `cloud_credential_missing`.

## Cloud Block

`agent.json` accepts an optional `cloud` object, validated by the same function
in the Library publish path and in the compiler:

```json
"cloud": {
  "model": "sonnet", "effort": "medium", "budgetUsd": 5,
  "environment": { "networking": "limited", "allowedHosts": ["api.example.com"],
                   "packages": { "apt": [], "pip": [], "npm": [] } },
  "mcp": { "ravi": true, "servers": [{ "name": "docs", "url": "https://mcp.example.com/mcp" }] },
  "tools": { "webSearch": false, "writes": "ask" },
  "repositories": [{ "repo": "owner/name", "branch": "dev" }],
  "schedule": { "cron": "0 9 * * 1-5", "timezone": "America/Sao_Paulo" }
}
```

Rules (`cloud_agent_definition_invalid` / Library `PAYLOAD_INVALID`):

- Only the keys above. Every field is optional.
- No credentials, routes or contacts: any key at any depth matching token,
  secret, password, apikey, api_key, authorization or cookie is refused; any
  URL with userinfo, a query string or a fragment is refused; MCP server URLs
  are `https`. External MCP servers carry no credential in this phase.
- `budgetUsd` from 0.5 to 200 (default 5). `effort` is `low|medium|high|xhigh|
  max`. `networking` is `limited` (default) or `unrestricted`. `allowedHosts`
  are hostnames (optionally `*.`-prefixed), at most 64. Package lists hold at
  most 50 names each. `writes` is `ask` (default) or `auto`. `webSearch`
  defaults to false. At most 10 MCP servers (names unique, never `ravi`) and
  10 repositories (`owner/name`, optional branch). `schedule.cron` is a 5-field
  cron and `schedule.timezone` an IANA zone.

## Compiler

`compileCloudAgent({ files, skills })` is pure:

- `AGENTS.md` becomes the system prompt, after a fixed preamble: the agent runs
  in a Ravi cloud run, writes deliverables to `/mnt/session/outputs`, finds Ravi
  tools on the `ravi` MCP server, and writes through Ravi tools are approved by
  a person.
- Model: `cloud.model`, else `agent.json` `model`. Aliases `opus`, `sonnet`,
  `haiku` become `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`;
  any `claude-*` id passes; no model means `claude-sonnet-5-5`. Any other model,
  or an `agent.json` `provider` other than `claude` or unset, is
  `cloud_agent_provider_unsupported` with the reason.
- `agent.json` `skills`: `org/<slug>` and `<project>/<slug>` resolve to the
  Library skill's current published version in the same organization and in
  the run's project; a bare name (a skill shipped with the OSS) is skipped and
  listed as a warning; a skill that does not resolve is
  `cloud_agent_definition_invalid`. Each skill is uploaded to the provider
  Skills API once per content hash (a changed skill adds a version to the same
  provider skill).
- `HEARTBEAT.md` is the default prompt of schedules.
- `compiled_hash` is the sha256 of the canonical compiled object.

## Deploy

`deployCloudAgent(project, agent, version?)`: resolve the Library agent visible
in the project (slug or item id; latest published version unless given) ->
compile -> ensure skills -> ensure the project's cloud MCP bridge -> ensure the
environment (one per cloud agent; updated when its config changes) -> upsert
the provider agent (a new provider version only when the definition hash
changes) -> row `ready`. Unchanged hash and version: a no-op that reports
`changed: false`. A provider failure leaves the row `failed` with `last_error`
and the error code. Archive marks the row `archived`; the provider agent is not
archived (archiving is permanent at the provider and sessions may still use
it).

The provider agent carries: system prompt, model (with effort), the agent
toolset (all built-in tools `always_allow` inside the container; `web_search`
and `web_fetch` enabled only with `webSearch`), the `ravi` MCP server and the
external servers, and MCP toolsets: with `writes: ask` every tool defaults to
`always_ask` and the `ravi` server's read tools (registry reads) are
`always_allow`; with `writes: auto` every MCP tool is `always_allow`.

## Runs

### Start

`startCloudRun`: authorization -> credential -> agent ready (an agent never
deployed in the project is deployed from its latest version first) ->
idempotency -> run row `starting` -> MCP run token -> vault with the
`mcp_oauth` credential for the `ravi` server URL -> repository resources ->
provider session (agent and version pinned, environment, vault, budget) ->
prompt sent as `user.message` -> status `running`. A failure at any step
revokes the run token, deletes the vault and session that were created, and
marks the run `failed` with the error code and message.

- Budget: `budgetUsd` of the run, else the agent's, else US$ 5, within
  0.5-200. The provider session budget (`max_list_cost`, cents) is set, and sync
  also enforces it: when cost reaches the budget the run is interrupted and
  marked `budget_exceeded`.
- Idempotency: the same `idempotencyKey` with the same agent and prompt
  returns the existing run; with a different request it is
  `409 idempotency_conflict`.
- Triggers: `manual` (Console, CLI), `task` (CLI with origin
  `{ kind: "task", installationId, sessionName, taskId }`, where the
  installation is the caller's), `agent` (CLI on behalf of a local agent),
  `page` (operations), `schedule` (tick only).
- Hard end: 24 hours after start. The tick stops a run past its hard end.

### Sync

`syncRun(runId)` pulls events after `event_cursor` (bounded per call), mirrors
them into runtime traces, updates tokens, list cost (from the provider's
reported usage), running seconds and status, and keeps the last agent message
as the result (encrypted). Status mapping:

- idle with `requires_action` -> approvals created, `waiting_approval`;
- idle with `end_turn` -> `completed`;
- idle with `budget_reached`, or cost >= budget -> `budget_exceeded`;
- idle with `retries_exhausted` or `refusal`, terminated without a completed
  turn, or a terminal session error -> `failed` (`provider_error`);
- running -> `running`.

On a terminal status: revoke the run token, record usage, notify the actor.
Sync runs on read when `last_synced_at` is older than 5 seconds, and from the
tick. A provider failure during sync leaves the status and records the error on
the run; it never throws to the reader.

### Follow-up, stop, outputs

- A follow-up message is accepted while the run is `running`,
  `waiting_approval` (queued by the provider) or `completed`, before its hard
  end and while the provider session exists. On a completed run a new run token
  is minted, the vault credential is rotated, and the run goes back to
  `running`. Otherwise `409 cloud_run_not_active`.
- Stop interrupts the session and marks the run `stopped`.
- Outputs are files the agent wrote to `/mnt/session/outputs`, listed and
  downloaded through the Console (bytes proxied); a provider URL never reaches
  the client.

### Approvals

- Each provider tool use that pauses for permission (`evaluated_permission:
  ask`) creates one pending approval (24 h), an agent inbox item for the actor
  (category `cloud_agents`, link to the run page) and a `waiting_approval`
  status.
- Approve records the decision first, then sends `user.tool_confirmation`
  `allow`. Deny sends `deny` with a message telling the agent a person denied
  it. Each decision is audited.
- The tick expires pending approvals after 24 h and denies them at the
  provider.

### MCP run token (D7)

- Each cloud project has one Console-managed MCP bridge named "Cloud agents"
  (metadata `kind: cloud_agents`, its bridge token encrypted in the bridge
  metadata), created on first deploy, and one internal OAuth client
  `ravi-cloud-agents` per such bridge (public client, refresh grant only, no
  redirect URIs), seeded idempotently.
- A run token is an `mcp_oauth_tokens` row minted without interactive consent:
  subject = the run's actor, scopes `mcp.bridge.connect`,
  `mcp.console.tools.read`, `mcp.console.tools.write`, access 1 h, refresh
  until the run's hard end. The vault credential carries the access token, the
  refresh token, the Worker's token endpoint and the client id; Anthropic
  refreshes it. Revoked (with every token rotated from it) when the run ends.
- The Console identifies a call on the cloud bridge as a run call through the
  bridge this module contributes to `mcp/agent-bridges` (`cloudAgentBridge`,
  kind `cloud_agents`; the open Console MCP keeps the flow below and asks the
  contribution for the runs, the approvals and the denied and always-ask
  operations). A bridge whose kind no installed module contributes is refused
  (`mcp_access_revoked`), never read as the person. The Worker
  sends the access token id; the Console walks its rotation chain to the run.
  Without a token id (an older Worker) it considers the actor's active runs in
  the bridge's project. Every run-token call, reads included, needs an active
  run (`cloud_run_not_active` otherwise) and works only in the bridge's
  project. A refreshed run token keeps its parent's refresh expiry.
- MCP tool names encode operation ids reversibly: `_` doubles, then `.`
  becomes `_` (`ravi.cloud_agents.runs.get` is `ravi_cloud__agents_runs_get`).
- Writes from a run replace the two-step `rmc2` confirmation with a matching
  approved `cloud_agent_approvals` row (same run, `ravi` server, tool name,
  `input_hash` = sha256 of the canonical JSON input without
  `confirmationToken`), consumed once. No match: the write is refused with
  `cloud_run_write_not_approved` and a message that the person denied or has
  not approved it. Agents with `writes: auto` skip the approval row.
- `ravi.cloud_agents.runs.start` is refused for run tokens (no recursion): the bridge denies it (`deniedOperations`).

### Repositories

`cloud.repositories` and per-run `repositories` mount as `github_repository`
resources with a short installation token minted from the organization's
GitHub App installation that covers the repository. A repository no linked
installation of this organization covers, or a missing App configuration, is
`cloud_agent_repository_unavailable`. Never another organization's repository.

### Notifications

A pending approval and a run that ends each create an agent inbox item for the
actor (`cloud_agents.approval.requested`, `cloud_agents.run.ended`). Task runs
(origin `task`) are also listed for the originating installation
(`GET runs?origin=installation`) and acknowledged with `runs/<id>/delivered`.

## Schedules

The Console owns schedules (D8): `cron` (5 fields), `timezone`, prompt (null =
HEARTBEAT.md; a schedule without either is refused), actor = who scheduled,
budget, enabled. Changing its prompt, cron, timezone or budget, or turning it
back on, makes the editor its actor. `next_run_at` is computed in the timezone. The tick starts due
schedules as the actor (trigger `schedule`), re-checking that the actor may
still run; otherwise the schedule is disabled and audited. A schedule never
fires twice for one `next_run_at`.

## Tick

`GET /api/internal/cloud-agents/tick` (Vercel cron, `* * * * *`,
`Bearer CRON_SECRET`; POST with the admin token for operators): sync active
runs (bounded batch), stop runs past their hard end, start due schedules,
expire approvals, delete provider sessions and vaults 30 days after a run ends
(D11, `provider_deleted_at`), and send the monthly alert once per organization
per month to owners and admins when this month's list cost passes
`monthly_alert_usd`.

## Usage And Audit

- `usage_events` metric keys `cloud_agents.runs`,
  `cloud_agents.running_seconds`, `cloud_agents.list_cost_usd_micros`, per
  organization and project, recorded as deltas with idempotency keys. They are
  not billable by Ravi (the organization pays Anthropic) and stay out of
  `BILLABLE_METRICS`.
- Audit events `cloud_agents.credential.set|removed`,
  `cloud_agents.agent.deployed|archived`, `cloud_agents.run.started|stopped`,
  `cloud_agents.approval.decided`, `cloud_agents.schedule.created|updated|
  deleted|disabled`.

## Operations

The registry exposes `ravi.cloud_agents.runs.start` (write: confirmation like
other writes; input `{ agent, prompt, budgetUsd? }` plus `project` on MCP; in a
page chat the site's project; trigger `page` or `agent`) and
`ravi.cloud_agents.runs.get` (read, `{ runId }`). Neither is in the Pages
implicit allowlist; guests cannot call them.

## HTTP API

`/api/cli/cloud-agents/...`, CLI bearer auth, the Library route's scopes
(`console.projects.read` for GET, `console.projects.link` for POST); project
in the body or query as `project` (id or slug).

```text
GET  credential                       -> { credential: CloudCredential }
POST credential                       { provider:"anthropic", apiKey, monthlyAlertUsd? }
POST credential/remove
GET  agents?project=                  -> { agents: CloudAgent[] }
POST agents/deploy                    { project, agent: "<slug>|<itemId>", version? }
GET  agents/<id>
POST agents/<id>/archive
POST runs                             { project, agent, prompt, budgetUsd?, repositories?,
                                        trigger?, origin?, idempotencyKey? } -> { run }
GET  runs?project=&agent=&status=&cursor=&origin=installation
GET  runs/<id>                        -> { run }   (syncs when stale)
GET  runs/<id>/events?after=          -> { events: CloudRunEvent[], cursor }
POST runs/<id>/messages               { text }
POST runs/<id>/stop
POST runs/<id>/approvals/<approvalId> { decision: "approve"|"deny", reason? }
GET  runs/<id>/outputs/<outputId>     -> bytes
POST runs/<id>/delivered
GET  schedules?project=
POST schedules                        { project, agent, cron, timezone, prompt?, budgetUsd?, enabled? }
POST schedules/<id>                   (partial update)
POST schedules/<id>/delete
```

Shapes (camelCase):

```text
CloudCredential { provider, configured, keyHint|null, status, verifiedAt|null, monthlyAlertUsd|null, monthCostUsd }
CloudAgent { id, projectId, name, library:{ itemId, slug, scope, version }, provider, model,
  status, deployedAt, deployedBy:{id,name}|null, lastError|null,
  config:{ budgetUsd, networking, webSearch, writes, raviMcp, mcpServers:string[], repositories:string[],
           schedule:{cron,timezone}|null } }
CloudRun { id, agentId, agentName, projectId, status, trigger, actor:{id,name}, prompt,
  result|null, budgetUsd, costUsd, runningSeconds, tokens:{input,output,cacheRead,cacheWrite},
  approvals: CloudApproval[], outputs:{id,name,size}[], startedAt, endedAt|null,
  error:{code,message}|null, origin|null, url }
CloudApproval { id, tool, server, inputPreview, status, requestedAt, decidedAt|null, decidedBy|null }
CloudRunEvent { seq, at, type: "message"|"tool_call"|"tool_result"|"status"|"approval"|"error",
  role?, text?, tool?, status? }
CloudSchedule { id, agentId, agentName, cron, timezone, prompt|null, budgetUsd|null, enabled,
  actor:{id,name}, nextRunAt|null, lastRunAt|null, lastRunId|null }
```

Errors use the CLI failure envelope (`{ error: { code, message, requestId,
details? } }`) with codes `cloud_agents_unconfigured`,
`cloud_agents_not_enabled`, `cloud_credential_missing`,
`cloud_credential_invalid`, `cloud_agent_definition_invalid`,
`cloud_agent_provider_unsupported`, `cloud_agent_repository_unavailable`,
`cloud_run_not_active`, `forbidden`, `not_found`, `validation_failed`,
`idempotency_conflict`, `provider_error`.

The Console UI calls the same service layer (`cloud-agents/service.ts`).

## Console UI

The screens call `/api/console/cloud-agents/...` (session cookie, POSTs only
from the Console itself, feature `console.cloud_agents`): the routes above
except `runs/<id>/delivered`, plus `GET availability` (`{ availability:
{ state: available|unconfigured|not_enabled, canWrite, canManageKey },
viewerId }`), `GET library-agents?project=` (published Library agents visible
in the project, with the deployed cloud agent if any), `GET
agents/<id>/heartbeat` (`{ heartbeat: string|null }`, the deployed version's
HEARTBEAT.md) and `POST credential/alert` (`{ monthlyAlertUsd: number|null }`).
A run started there is always `manual` and keeps only `project`, `agent`,
`prompt`, `budgetUsd`, `repositories` and `idempotencyKey`.

- Organization settings: a "Cloud agents" card with the provider, the key's
  state and last four characters, this month's list cost and the monthly
  alert. Owners and admins add, replace (password input, never shown again)
  and remove the key and set the alert; others read.
- Project nav "Cloud agents" (`/<org>/p/<project>/cloud`) with three tabs:
  Agents (deploy from the Library, status, model, budget, Run with a prompt
  and an optional budget, redeploy, archive, details drawer), Runs (status,
  trigger, who, cost, duration, newest first, filters, older pages) and
  Schedules (add, edit, pause and turn on, delete; "HEARTBEAT.md" shows the
  agent's file as the default prompt).
- Run detail (`/<org>/p/<project>/cloud/runs/<id>`, the run's `url`): status,
  prompt, result, activity from the events route (polled every 3 s while the
  run is active, appending after the last `seq`), pending approvals with
  their input preview and approve/deny (deny takes an optional reason) for
  the run's actor or an owner or admin, follow-up for running, waiting or
  completed runs, stop with confirmation, cost of budget, working time,
  tokens, and output downloads through the Console route.
- Empty states say the next step: no key links to Organization settings, no
  Library agent shows `ravi agents publish`, an unconfigured Console names
  `RAVI_CLOUD_AGENTS_KEY`.
- The legacy Runs page links a `cloud` placement trace to its run detail.

## Validation

- `bun test src/server/console/cloud-agents`
- `CLOUD_AGENTS_TEST_DATABASE_URL=... bun test src/server/console/cloud-agents`
- `bun run typecheck`
- `git diff --check -- .ravi/specs/console/managed-runtime`

## Known Failure Modes

- A run token outlives its run: every terminal path revokes the token chain,
  and the tick stops runs past their hard end.
- A cloud run self-confirms a write with a confirmation token (`rmc2`): run
  calls never take the confirmation-token path.
- An approval for one call runs a different call: the match is on run, tool and
  input hash, and an approval is consumed once.
- Provider beta changes break sync silently: every provider error lands on the
  run as `provider_error` with the message.
- Monthly spend surprises the organization: the monthly alert fires once per
  month; the per-run budget is the hard stop.
