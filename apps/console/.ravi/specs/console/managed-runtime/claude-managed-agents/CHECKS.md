# Cloud Agents on Claude Managed Agents / CHECKS

## Spec Checks

- `ravi specs get console/managed-runtime/claude-managed-agents --mode full`
- `git diff --check -- .ravi/specs/console/managed-runtime`

## Configuration And Access

- Without `RAVI_CLOUD_AGENTS_KEY` every call fails with `503
  cloud_agents_unconfigured` and nothing else breaks.
- An organization outside `RAVI_CLOUD_AGENTS_ORGS` (when set) gets `403
  cloud_agents_not_enabled`; unset admits every organization.
- Viewers read agents, runs and schedules; they cannot deploy, run, stop,
  approve or schedule (`403 forbidden`).
- Only owners and admins set or remove the key.
- A developer cannot deploy `writes: "auto"` or `networking: "unrestricted"`.

## Credential

- The key is verified before it is stored; a rejected key stores nothing and
  answers `cloud_credential_invalid`.
- No response, log or audit event carries the key; reads carry `keyHint` only.
- Remove wipes the secret and sets status `revoked`.

## Cloud Block And Compiler

- `agent.json` with a `cloud` block publishes; unknown keys, credential-like
  keys, URLs with userinfo or a query, and out-of-range budgets are refused.
- The same validator runs in the Library publish path and the compiler.
- Model aliases map to `claude-opus-5-5`, `claude-sonnet-5-5`,
  `claude-haiku-5-5`; `claude-*` passes; anything else, or `provider` other
  than `claude`, is `cloud_agent_provider_unsupported`.
- The system prompt is the fixed preamble plus AGENTS.md.
- `compiled_hash` is stable for the same files and changes when they change.
- A deploy with an unchanged hash creates no provider agent version.

## Runs

- A run starts as the caller; a scheduled run as the schedule's actor.
- The provider session is created with the agent version pinned, the
  environment, the run's vault and a `max_list_cost` budget.
- A failure at any start step leaves the run `failed` with a code, the run
  token revoked and the created vault and session deleted.
- Sync maps `requires_action` to approvals and `waiting_approval`, `end_turn`
  to `completed`, `budget_reached` (or cost >= budget) to `budget_exceeded`,
  and provider errors to `failed`.
- Every terminal status revokes the run token chain and records usage once.
- The same idempotency key returns the same run; a different request with it
  is `409 idempotency_conflict`.
- Stop interrupts the session and sets `stopped`.
- Outputs download through the Console; no provider URL reaches the client.

## MCP Run Token

- The run token is bound to the cloud bridge of the run's project and to the
  run's actor, with Console read and write scopes, refresh until the hard end.
- A write from a run runs only with an approved, unconsumed approval for the
  same run, tool and input hash, and consumes it.
- A write from a run never accepts a confirmation token (`rmc2`; `rmc1` is retired).
- A write without a matching approval is refused with
  `cloud_run_write_not_approved`.
- `ravi.cloud_agents.runs.start` is refused for run tokens.

## Approvals

- One approval per provider tool-use event; a repeated sync creates no
  duplicate.
- Approve stores the decision before the provider confirmation is sent.
- Approvals expire after 24 h and are denied at the provider.

## Schedules And Tick

- `next_run_at` honors the timezone, including daylight saving changes.
- A due schedule fires once per `next_run_at`.
- A schedule whose actor lost access is disabled, not run.
- The tick syncs active runs, expires approvals, deletes provider sessions 30
  days after the end and alerts once per organization per month.

## Usage And Audit

- `cloud_agents.*` usage metrics are recorded and are not in
  `BILLABLE_METRICS`.
- Key set and remove, deploy, archive, run start and stop, approval decisions
  and schedule changes write `cloud_agents.*` audit events.

## Console UI

- A cross-site or Origin-less POST to `/api/console/cloud-agents/...` is 403
  before auth.
- Viewers see agents, runs and schedules without deploy, run, stop, approve,
  follow-up or schedule actions; developers do not see key actions.
- A run started from the Console is `manual` whatever the body says, and the
  same idempotency key returns the same run.
- The run detail refreshes while the run is active and stops when it ends;
  approve and deny show only to the run's actor or an owner or admin.
- Output downloads go through the Console route; no provider URL is in the
  page.
- Every screen renders loading, error, empty (with the next step) and
  no-access states.
