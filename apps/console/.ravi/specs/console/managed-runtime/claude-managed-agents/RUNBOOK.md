# Cloud Agents on Claude Managed Agents / RUNBOOK

## Going Live

1. Set `RAVI_CLOUD_AGENTS_KEY` on Vercel (32 random bytes, base64:
   `openssl rand -base64 32`). Losing it makes every stored key, prompt and
   result unreadable; rotate only with a re-encryption plan.
2. Optionally set `RAVI_CLOUD_AGENTS_ORGS` (comma list of org slugs or ids).
3. For repositories, set `RAVI_GITHUB_APP_ID` and `RAVI_GITHUB_APP_PRIVATE_KEY`.
4. Deploy the hosted Console (merging does not deploy it; the deploy is set up
   outside this repository). Its build (`deploy:build` in `vercel.json`) runs the
   migration, and the `vercel.json` cron starts `/api/internal/cloud-agents/tick`
   every minute (needs `CRON_SECRET`). The build uses the committed composition
   root, the open one: compose the cloud root first
   (`bun scripts/modules/generate.ts --distribution cloud` in `apps/console`).
5. Deploy the MCP Worker when the change touched `workers/mcp` (its Wrangler
   config is not in this tree; it comes with the Workers' deploy setup): it sends the access token id to the Console so run calls map
   to exactly one run. Without it the Console falls back to the actor's active
   runs in the project.
6. An org owner or admin sets the Anthropic key in Console settings.

## First Run Check

1. `ravi agents publish` an agent with a small `cloud` block.
2. `ravi cloud agents deploy <agent> --execute`; expect `ready`.
3. `ravi cloud runs start <agent> "say hello" --execute`; `ravi cloud runs
   follow <run>` until `completed`.
4. In the Console, the run shows events, cost and the result; Runs lists it with
   placement `cloud`.

## Debugging A Run

Check in order:

1. Run status, `error_code`, `error_message`, `last_synced_at`.
2. Credential status (`invalid` after a provider 401).
3. Pending approvals: a `waiting_approval` run waits for a person.
4. Budget: `cost_usd_micros` against `budget_usd_cents`.
5. Runtime trace events for the run (`external_trace_id` = run id).
6. The provider session in the organization's Anthropic workspace (operators
   only; the session id is on the run row).
7. MCP calls: `mcp_bridge_events` of the project's "Cloud agents" bridge.

## Containment

1. Stop the run (`runs/<id>/stop`): interrupts the session and revokes the run
   token.
2. To cut every run of an organization: remove the key (revokes it), then stop
   active runs; the tick finalizes them.
3. To cut Ravi tools only: revoke the project's "Cloud agents" bridge; every
   run token on it stops working.
4. Disable schedules of an agent before archiving it.

## Retention

- Provider sessions and vaults are deleted 30 days after the run ends
  (`provider_deleted_at`). A failed deletion is retried by the next tick.
- The Console keeps the run row, encrypted prompt and result, approvals and
  runtime trace events.

## Rotating The Encryption Key

Not automated. Decrypt every `*_encrypted` column with the old key and
re-encrypt with the new one in one maintenance job, then switch the env.
