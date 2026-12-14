---
id: cloud/agents
title: Cloud Agents
kind: capability
domain: cloud
capability: agents
tags:
  - cloud
  - agents
  - anthropic
  - managed-agents
  - tasks
  - library
applies_to:
  - src/cloud-agents
  - src/cli/commands/cloud-agents.ts
  - src/cli/cloud-agents-contract.ts
  - src/cli/cloud-task-dispatch.ts
  - src/cli/commands/tasks.ts
  - src/library/agent-definitions.ts
  - src/daemon.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Cloud Agents

## Intent

A Library agent definition (`ravi agents publish`) can run as a cloud agent:
the Console compiles it into an Anthropic managed agent and environment and runs
it with the organization's own Anthropic key. `ravi cloud` drives this from the
CLI and `ravi tasks dispatch --cloud` runs a local task there. The Console owns
the provider, the key, budgets, approvals and roles (Console spec
`console/managed-runtime/claude-managed-agents`); this side is a client.

## Non-Goals

- No local execution of cloud runs, no provider SDK, no provider key on disk.
- No TUI and no `ravi eval` for cloud runs.
- No new Console scopes: the `ravi login` session's CLI scopes are enough.

## Console Routes

The client (`src/cloud-agents/client.ts`) calls only these routes under
`/api/cli/cloud-agents`, with the `ravi login` access token, and reads only the
contract's fields from the answers:

```
GET  credential                       -> { credential }
POST credential                       { provider:"anthropic", apiKey, monthlyAlertUsd? }
POST credential/remove
GET  agents?project=                  -> { agents }
POST agents/deploy                    { project, agent, version? } -> 201 { agent, changed, warnings } | 200 unchanged
GET  agents/<id>                      -> { agent }
POST agents/<id>/archive              -> { agent }
POST runs                             { project, agent, prompt, budgetUsd?, repositories?,
                                        trigger?, origin?, idempotencyKey? } -> 201 { run }
GET  runs?project=&agent=<cloud agent id>&status=&cursor=&limit=&origin=installation -> { runs, cursor }
GET  runs/<id>                        -> { run }
GET  runs/<id>/events?after=          -> { events, cursor }
POST runs/<id>/messages               { text }
POST runs/<id>/stop
POST runs/<id>/approvals/<approvalId> { decision, reason? } -> { run }   (messages, stop, delivered too)
GET  runs/<id>/outputs/<outputId>     -> bytes
POST runs/<id>/delivered
GET  schedules?project=               -> { schedules }
POST schedules                        { project, agent, cron, timezone, prompt?, budgetUsd?, enabled? } -> 201 { schedule }
POST schedules/<id>                   { cron?, timezone?, prompt?, budgetUsd?, enabled? } -> { schedule }
POST schedules/<id>/delete            -> { deleted: true, id }
```

One call goes outside `/api/cli/cloud-agents`: to find a run's person by
their `ravi link`, `resolveLinkedContact` reads the identity-link route
(spec `cli/ravi-link`), `GET /api/cli/link?consoleUserId=`, which answers in
the plural, `{ version, bindings: [...] }`. A user linked from exactly one
contact on this installation resolves to it; no link, or more than one
contact, answers null.

- Reads need the `console.projects.read` scope and writes also
  `console.projects.link`; a missing scope is `PROJECT_ACCESS_DENIED`.
- `runs list --agent` resolves a slug or name to the cloud agent id the Console
  filters by.
- An expired access token MUST be refreshed once (or taken from a login another
  process refreshed) and the call retried.
- A run's `url` MUST be kept only when it is on the Console's own origin.
- Output bytes MUST come through the Console, never from a provider URL.
- Console error codes (lowercase or uppercase) map to contract codes:
  `CLOUD_AGENTS_UNCONFIGURED` (1), `CLOUD_AGENTS_NOT_ENABLED` (3),
  `CLOUD_CREDENTIAL_MISSING` (1), `CLOUD_CREDENTIAL_INVALID` (1),
  `CLOUD_AGENT_DEFINITION_INVALID` (2), `CLOUD_AGENT_PROVIDER_UNSUPPORTED` (2),
  `CLOUD_AGENT_REPOSITORY_UNAVAILABLE` (1), `CLOUD_RUN_NOT_ACTIVE` (1),
  `forbidden` -> `CLOUD_AGENTS_FORBIDDEN` (1), `VALIDATION_FAILED` (2),
  `IDEMPOTENCY_CONFLICT` (1), `provider_error` -> `CLOUD_PROVIDER_ERROR` (1,
  retryable); `not_found` becomes the command's own `CLOUD_*_NOT_FOUND`.

## Commands

Every command takes `--json`; project commands take `--project` and otherwise
use the Console scope of the cwd (`CLOUD_PROJECT_REQUIRED`, exit 2, when none).
`agents list` and `schedules list` page the Console's list with `--limit`/`--offset`;
`runs list` follows the Console's `--cursor`.

| Command | Effect | Brake |
|---|---|---|
| `cloud key status` | read the key hint, status and month cost | read |
| `cloud key set --stdin` | send the org's Anthropic key | braked; CLI-only |
| `cloud key remove` | revoke the key | immediate |
| `cloud agents list`, `show <agent>` | read | read |
| `cloud agents deploy <agent> [--version n]` | create or update provider objects | braked |
| `cloud agents archive <agent>` | no new runs | immediate |
| `cloud runs start <agent> "<prompt>" [--budget] [--repo]... [--idempotency-key]` | spend money | braked |
| `cloud runs list`, `show <run>` | read | read |
| `cloud runs follow <run>` | poll events until terminal; `--json` is NDJSON ending with `{type:"run", run}` | read; CLI-only |
| `cloud runs stop <run>` | stop | immediate |
| `cloud runs reply <run> "<text>"` | the run continues and spends | braked |
| `cloud runs approve <run> <approval>` | the run writes as the approver | braked |
| `cloud runs deny <run> <approval> [--reason]` | deny | immediate |
| `cloud runs outputs <run> [--download <dir>]` | list or write files | immediate |
| `cloud schedules list` | read | read |
| `cloud schedules add <agent> --cron [--timezone] [--prompt] [--budget] [--disabled]` | create | braked unless `--disabled` |
| `cloud schedules update <id> ...` | change | braked when the schedule ends up enabled |
| `cloud schedules remove <id>` | delete | immediate |

- `key set` MUST read the key only from redirected stdin and only with
  `--execute`; the key MUST never appear in a plan, output, log or argument.
  It MUST be refused inside an agent runtime (`CLOUD_AGENT_CANNOT_SET_KEY`,
  exit 3).
- `runs start` plans MUST carry `promptChars`, never the prompt text. A run
  started inside an agent runtime has trigger `agent`, otherwise `manual`.
- `runs approve` MUST be refused on an agent turn that is not the operator's
  own (`CLOUD_APPROVAL_NOT_OPERATOR`, exit 3); a missing approval is
  `CLOUD_APPROVAL_NOT_FOUND` and a decided one `CLOUD_APPROVAL_NOT_PENDING`.
- `runs outputs --download` MUST keep every file inside the folder and MUST
  refuse to overwrite an existing file (`CLOUD_OUTPUT_EXISTS`). Before writing
  anything it MUST refuse unsafe names and two outputs on one path, compared
  case-insensitively, or a file where another output needs a folder
  (`CLOUD_OUTPUT_NAME_CONFLICT`); files are created exclusively (`wx`).
- The `agent` sent to the Console is the Library slug (`org/x` and
  `clinica/x` become `x`), or the deployed agent's Library slug.

## Agent Definition

`agent.json` of a Library agent may carry a `cloud` block. Every key is
optional:

```json
{
  "cloud": {
    "model": "sonnet",
    "effort": "high",
    "budgetUsd": 5,
    "environment": {
      "networking": "limited",
      "allowedHosts": ["api.github.com"],
      "packages": { "apt": [], "pip": [], "npm": [] }
    },
    "mcp": { "ravi": true, "servers": [{ "name": "linear", "url": "https://mcp.linear.app/sse" }] },
    "tools": { "webSearch": false, "writes": "ask" },
    "repositories": [{ "repo": "owner/name", "branch": "main" }],
    "schedule": { "cron": "0 9 * * 1-5", "timezone": "America/Sao_Paulo" }
  }
}
```

- `model`: `opus`, `sonnet`, `haiku` or a `claude-*` id; `effort`: `low`,
  `medium`, `high`, `xhigh`, `max`; `budgetUsd`: 0.5 to 200 (default 5);
  `networking`: `limited` or `unrestricted`; `writes`: `ask` or `auto`.
- At most 25 allowed hosts (bare hostnames), 50 packages per manager, 10 MCP
  servers (https, no userinfo, query or fragment; the name `ravi` is reserved)
  and 10 repositories.
- A key that looks like a credential (token, secret, password, api key,
  authorization, cookie) MUST be refused anywhere in the block, as MUST unknown
  keys.
- `ravi agents publish` MUST validate the agent's own `agent.json` block and
  refuse an invalid one with `CLOUD_AGENT_DEFINITION_INVALID` (exit 2) and its
  issues; a valid block goes into the published `agent.json`.
- `ravi agents install` MUST write the block to the new agent's `agent.json`,
  so publishing it again keeps the block. Like `AGENTS.md`, an existing
  `agent.json` in the target folder is never replaced: install MUST refuse it
  (`AGENT_CWD_IN_USE`). An invalid published block is left
  out (the Console refuses it on deploy).

## Task Dispatch

`ravi tasks dispatch <task> --agent <id> --cloud [--budget usd] [--project p]`
runs a task as a cloud run of the local agent's Library definition.

- The Library item is the one the agent was installed from; otherwise an agent
  definition with the agent's id as slug. With neither, dispatch MUST fail with
  `CLOUD_AGENT_NOT_PUBLISHED` before anything is sent.
- It is braked like other spend. The plan names the task, agent, Library ref,
  project, budget, the session that gets the result, and `promptChars`.
- `--execute` starts the run with trigger `task`, origin
  `{ kind:"task", sessionName, taskId }` (the Console adds the installation of
  the `ravi login` session) and an idempotency key, records it in `ravi.db`
  (`cloud_agent_task_runs`, with the login's installation and organization) and marks the task
  `in_progress` with one progress message when still eligible. The response
  includes the recorded run and `localProgress`. A pause, existing progress
  or terminal task MUST return `paused`, `already_in_progress` or `terminal`
  respectively, with a null event. A new progress event returns `applied`.
  A failed local progress publication MUST preserve the recorded run, event
  and progress state. The CLI reports `localEmission` as `published`,
  `failed` or `not_attempted`. No local assignment is created, so
  restart recovery and checkpoints never prompt a local session for it.
- The idempotency key is claimed in `ravi.db` (`cloud_agent_task_dispatches`)
  before the Console is called. While the claim is pending (the start got no
  answer), a retry or a concurrent `--execute` MUST send the same key, so the
  Console replays the same run. An HTTP error alone MUST NOT release the key.
  The binding covers the request body, task revision and thread, dispatching
  context, agent, destination, project, installation and organization. Missing
  or changed bindings MUST stop a retry. An unresolved attempt needs manual
  reconciliation when the Console cannot confirm it.
- The session that gets the result is `--report-to`, else the dispatching
  session. `--report-to` MUST resolve to an existing session (name, key or
  chat id) before the brake, or dispatch fails with `REPORT_TARGET_NOT_FOUND`. The Console requires one: without it dispatch MUST fail with
  `CLOUD_TASK_SESSION_REQUIRED` (exit 2) before anything is sent.
- A task that is done or failed (`CLOUD_TASK_FINISHED`) or already has an open
  cloud run (`CLOUD_TASK_RUN_ACTIVE`) MUST be refused.
- `--budget` and `--project` without `--cloud`, and the local-only flags with
  `--cloud`, are a usage error (`USAGE_ERROR`, exit 2).

## Watcher

The daemon runs the cloud task watcher. Every 30 s it reads the open rows of
`cloud_agent_task_runs`; with none it MUST NOT call the Console.

For each active run without a terminal observation it reads `runs/<id>`.
For a stored observation it resumes only the remaining local work.

1. Each new pending approval is relayed once to the session as a
   `[System] Inform` carrying `ravi cloud runs approve <run> <approval>
   --execute` and the deny command, and told not to approve on its own.
2. The first terminal observation wins, including an initial authoritative
   404. Persist the status, bounded summary and quoted result before any
   terminal effect. Retry without another GET. A later 404 on ACK closes
   delivery without replacing the frozen outcome or its publication IDs.
   When the run ends a watcher takes a temporary exclusive
   two-minute lease on the active row. It marks the task `done` (completed) or `failed`
   (failed, stopped, budget exceeded) and the session gets a `[System] Inform`
   with cost, files, the Console link and the result quoted inside
   `<result>...</result>` as untrusted text (tags inside the result are
   neutralized; cut at 12,000 characters).
3. Only after finishing the task and handing off the inform may the lease
   owner mark the row delivered and call `runs/<id>/delivered`. An expired
   lease is recoverable. A failed task update or inform releases the lease
   for the next tick. A failed acknowledgement is retried without
   delivering again. A run the Console no longer knows (404 for the login
   that started it) fails the task.

- A row started by another login (installation or organization) MUST be
  skipped, never polled or failed: the Console answers 404 for runs that login
  cannot see. A row without a recorded login only keeps the 404 as its error.
- For each pending dispatch claim the watcher reads
  `runs?origin=installation`. Adoption MUST require exactly one matching
  echoed idempotency key, installation, task and session. Missing keys,
  elapsed time and incomplete lists MUST NOT imply rejection.
- Blocked or archived tasks and open decisions suspend active delivery.
  A start reply MUST NOT clear a pause recorded during submission.
  Success, failure and a missing run MUST check the unexpired lease and
  suspension conditions inside the same write transaction as the terminal
  change. Check again before committing proof of handoff. Each session send
  is irrevocable at the broker call. Recheck after setup and before each
  attempt, including retries. A lost owner MUST NOT commit proof or ACK.
- Legacy `delivered` rows without proof MUST NOT authorize ACK. Reopen a
  nonterminal task's delivery for normal reconciliation. A terminal or
  absent task leaves an uncertain notification on hold with
  `LEGACY_DELIVERY_UNCERTAIN`, without automatic resend or ACK.
- Approvals have one stable ID per run, destination and approval. Persist
  each success atomically under the lease, even as the pending set changes.
- Terminal reports to a distinct configured session MUST also succeed before
  proof. A matching destination gets one result with report metadata.
  Retrying a failed handoff MUST NOT repeat the terminal transition.
- The terminal transaction MUST record the event ID, pending event publication,
  automation processing and configured recipients. Resume from that event
  even if the task is already terminal. Topic handoff precedes automations,
  which use the existing unique claim per automation and event.
- A missing report session or a failed send MUST NOT prevent an independent
  destination from receiving its notification. Record each completed handoff
  individually. Recheck suspension before the next effect. A pause after a
  successful handoff can preserve that receipt but MUST prevent final proof.
  Only an empty pending list permits proof and removal of the frozen output.
  An unresolved recipient keeps the run open without redirection.
- Watcher notifications MUST use automation provenance, background admission,
  no borrowed approval origin, an after-response barrier and a stable message
  ID for the destination and event.
- Error text and file names from the run MUST be collapsed to one line and
  quoted inside `<result>` with the result.

Overlapping ticks MUST NOT concurrently own a terminal delivery. A retry
after publication uses the same ID. Transport deduplication only covers the
stream window. A process crash after publish but before local persistence
can repeat an inform outside that window. Core NATS topic publication
is a handoff, without broker deduplication. A crash after handoff and before
recording success can repeat the same logical event ID. Consumers must use
that ID for deduplication. An already claimed automation is never blindly
started again after an interruption.

## Acceptance Criteria

- The client, every command's brake and JSON output, the cloud block rules,
  task dispatch and the watcher are covered by tests against a fake Console.
- `bun run sdk:check` passes with the new commands.

## Recovery of related effects

Before each session handoff, including each retry, the watcher MUST resolve
the registered session and check any session key captured during planning.
This applies to the origin alone, the combined notification, a separate
report and approval relays. A missing destination MUST remain pending.
If the session was already absent at planning, the stored reference is all
that can be checked when it returns.

ACK requires proof for the full set of terminal and related effects.
The watcher MUST resume each event by task and event ID. An automatic
dependent launch MUST bind the original plan, recheck readiness and
suspension, and journal the dispatched event and assignment in the same
transaction as admission. An assignment with no proof of publication
or admission MUST await reconciliation without another dispatch.
Core NATS handoff proves neither subscriber receipt nor completion.
A task trigger reserves each logical event durably before firing.
A reservation with an unknown external outcome may require intervention.

The binding for paid retries MUST use the verified contact identity across
turns of the same dispatching agent and session. Each command still passes
the live authorization gates. Adoption MUST search every installation page
and fail closed on repeated cursors. If readiness changes during start,
return the recorded run with a null event and local progress `not_ready`.
Track ACK errors until acknowledgement and clear stale delivery errors.

An approval MUST retain the registered origin key across attempts. Resolve
recipient equality by key when a name and key denote the same session.
Recheck pause and lease at each worker prompt handoff, including automated
children and dependent launches. A manual dispatcher that consumes the
same plan with matching executor settings and proven publication or
admission satisfies the launch. A conflicting assignment does not.

## Dispatch recovery boundaries

The caller MUST resolve the result session before starting a paid attempt.
Store its key with the reservation and recheck it at claim time. Direct
registration and adoption MUST copy that key from the reservation. Never
rebind a pending start using the current owner of its former name. An
unverified start or a started terminal plan without a recognized format
MUST remain pending for reconciliation, even if its list looks empty.

A dependent launch satisfied manually MUST retain the assignment ID and
the original dispatch event ID. Worker publication or admission proves
only the worker handoff. Before ACK, resume missing dispatch event effects
by that ID without sending another worker prompt. The CLI and watcher share
the topic receipt. A lost receipt can repeat a physical publication.
Recheck both source and recipient suspension at the worker handoff.

Registered runs are checked before adoption. Bound each adoption pass to
three pages and keep the cursor and candidate identity in memory. Only a
complete pass can prove a single matching run. Conflicting origins for the
same key prohibit adoption. Restarting the watcher starts a fresh scan.
An active run missing its reserved key MUST remain held. When a separate
report first resolves, persist its key before handoff. Use the verified
key for message identity across renames.

## Verified delivery through consumption

An active run MUST have both its recorded session reference and its
reserved origin key before polling, recording approval delivery, applying
a result or acknowledging it. Missing either retains the run, including
legacy starts. A proven delivery can resume just its ACK.

For implicit paid dispatch the resolved destination MUST match the
authenticated caller's session key, or the explicit actor's resolved key.
A stale name cannot choose a new recipient. For a separate report use the
persisted recipient key. Quote the cloud report as untrusted data.

Each watcher notification MUST carry its immutable recipient key. The
subscriber and dispatcher check the current subject owner at admission,
before retries and at launch, including a live runtime's key. A missing,
replaced or unverified recipient MUST NOT cause fallback session creation
or delivery to another session. Broker acceptance is a handoff only.
Rejection after handoff can outlast the broker retention window.
