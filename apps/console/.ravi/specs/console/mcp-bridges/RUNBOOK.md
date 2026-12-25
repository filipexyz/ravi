# MCP Bridges Runbook: shipping MCP 2026-07-28

The Console MCP server (`mcp.ravi.so/{bridge_token}/console/mcp`) gains the 2026-07-28 generation (server/discover,
elicitation, tasks, skills, file uploads), single-use `rmc2` confirmations, enforced capability classes and client metadata
documents. The Console and the Worker ship separately: the Console first, then the Worker, by hand. See `SPEC.md` (Deploy
order) for why.

## Before the merge

Run against production, read only (`psql "$DATABASE_URL"`). Record the numbers in the pull request. No new environment
variable or secret is needed on either side: `RAVI_MCP_BASE_URL` and the Worker's bindings (`RAVI_MCP_RATE_LIMIT_CLIENT`
included) already exist.

0. Find out whether preview builds migrate the production database. Every Vercel build runs `deploy:build`, which runs
   `scripts/migrate-with-lock.ts` against the `DATABASE_URL`/`DATABASE_URL_UNPOOLED` of its environment, with no environment
   guard. Look at the Preview-scoped values of those two variables (or a Neon branching integration) in the Vercel project.
   If they point at production, `0074` runs at the first preview build after its journal `when` is stamped, not at the
   merge, and the merge build does not run it again. Then:
   - check whether it has run: `SELECT max(created_at) FROM drizzle.__drizzle_migrations;` equal to the `when` of `0074`
     means it has;
   - until the merge, no other pull request may merge a migration whose `when` is at or below that stamp: the migrator runs
     only entries newer than the newest applied one and would skip it without an error. Compare that `max(created_at)` with
     the journal of every migration merged in the meantime;
   - run `0074` once more right after the merge (Deploy, step 2).
1. Bridges that will only read once classes are enforced while people hold tokens that may write, and of those, the ones
   migration `0074` gives `write` back (the exact predicate of its backfill: active, no `write`, no
   `mcp.bridge.classes_updated` audit event, and a successful call of one of the 28 Console write tools in the last 90 days).
   If `0074` already ran (step 0), take the count after it: the second number is then 0 and the first is what stays read
   only.

   ```sql
   WITH write_tools(name) AS (
     SELECT unnest(ARRAY[
       'ravi_actions_cursor_launch', 'ravi.actions.cursor.launch', 'ravi_actions_devin_start', 'ravi.actions.devin.start',
       'ravi_bases_charts_create', 'ravi.bases.charts.create', 'ravi_bases_charts_update', 'ravi.bases.charts.update',
       'ravi_bases_create', 'ravi.bases.create', 'ravi_bases_properties_create', 'ravi.bases.properties.create',
       'ravi_bases_properties_update', 'ravi.bases.properties.update', 'ravi_bases_rows_agent__fill', 'ravi.bases.rows.agent_fill',
       'ravi_bases_views_create', 'ravi.bases.views.create', 'ravi_bases_views_rows_archive', 'ravi.bases.views.rows.archive',
       'ravi_bases_views_rows_create', 'ravi.bases.views.rows.create', 'ravi_bases_views_rows_update', 'ravi.bases.views.rows.update',
       'ravi_bases_views_update', 'ravi.bases.views.update', 'ravi_bugs_comment', 'ravi.bugs.comment',
       'ravi_bugs_create', 'ravi.bugs.create', 'ravi_channels_deliver', 'ravi.channels.deliver',
       'ravi_cloud__agents_approvals_decide', 'ravi.cloud_agents.approvals.decide',
       'ravi_cloud__agents_questions_answer', 'ravi.cloud_agents.questions.answer',
       'ravi_cloud__agents_runs_message', 'ravi.cloud_agents.runs.message', 'ravi_cloud__agents_runs_start', 'ravi.cloud_agents.runs.start',
       'ravi_cloud__agents_runs_stop', 'ravi.cloud_agents.runs.stop', 'ravi_feedback_submit', 'ravi.feedback.submit',
       'ravi_inbox_notify', 'ravi.inbox.notify', 'ravi_library_propose', 'ravi.library.propose', 'ravi_mail_send', 'ravi.mail.send',
       'ravi_pages_comments_mark__read', 'ravi.pages.comments.mark_read', 'ravi_pages_comments_reply', 'ravi.pages.comments.reply',
       'ravi_pages_ship', 'ravi.pages.ship'
     ])
   )
   SELECT count(*) AS read_only_bridges_with_write_tokens,
          count(*) FILTER (WHERE NOT EXISTS (
            SELECT 1 FROM audit_events a
            WHERE a.action = 'mcp.bridge.classes_updated' AND a.target_type = 'mcp_bridge' AND a.target_id = b.id::text
          ) AND EXISTS (
            SELECT 1 FROM mcp_bridge_events e
            WHERE e.bridge_id = b.id AND e.event_type = 'tools_call' AND e.status_class = 'ok'
              AND e.occurred_at >= now() - interval '90 days' AND e.tool_name IN (SELECT name FROM write_tools)
          )) AS of_which_0074_gives_write
   FROM mcp_bridges b
   WHERE b.status = 'active'
     AND NOT (jsonb_typeof(b.allowed_capability_classes_json) = 'array' AND b.allowed_capability_classes_json ? 'write')
     AND EXISTS (
       SELECT 1 FROM mcp_oauth_tokens t
       WHERE t.bridge_id = b.id AND t.revoked_at IS NULL AND t.refresh_token_expires_at > now()
         AND t.scopes_json ? 'mcp.console.tools.write'
     );
   ```

   Every other such bridge answers writes with `capability_class_not_allowed` after the merge; a member with write access to
   the project turns "Allow changes" on in the bridges panel. The backfill audits each bridge it changes
   (`mcp.bridge.classes_updated`, actor `system`, `metadata_json.source = 'migration.0074'`), which is how to count them
   afterwards.

2. Confirm `0074` is still the next free migration on `main` and its journal entry is the newest.

3. Confirmation previews in flight at the merge (`rmc1`, 5 minutes) are refused once with `confirmation_invalid`; the person
   is asked again. Nothing else needs a window.

4. Merge away from 03:00 UTC (the Worker's daily rollup and purge read `mcp_bridge_events`). `0074` starts with
   `SET LOCAL lock_timeout = '5s'` (and sets the session's value back as its last statement): a build whose migration
   queues behind a long reader of `mcp_bridge_events` fails instead of holding `mcp_oauth_clients` (every token lookup)
   while it waits. A build can also fail on a deadlock with a member who turns "Allow changes" on or off while `0074` runs:
   the migration holds a table lock on `mcp_bridges` while its backfill waits for that bridge's row, and the switch holds
   the row while it waits for the table, so Postgres ends one of the two. If it ends the switch, the member sees the switch
   fail and should simply try again; if it ends the migration, the build fails.

   The build log does not say why a migration failed: `drizzle-kit migrate` prints no Postgres error, so a lock timeout, a
   deadlock and a real error in the file all end the same way, with the spinner and `Database migration command exited
   with 1.`. In every case the migrator's single transaction rolled back (nothing changed, `0074` is not recorded) and the
   migration lock was released. Before redeploying, find the cause in the Postgres log of the production database (the
   provider's log view): `canceling statement due to lock timeout` or `deadlock detected` at the build's time means
   redeploy (away from 03:00 UTC). Anything else, or nothing in the log, will fail again: reproduce it on a scratch database
   at 0073 with `psql -v ON_ERROR_STOP=1 -1 -f drizzle/0076_mcp_2026.sql`, which prints the error, and fix it first.

## Deploy

1. Merge the Console pull request. The merge (or, per step 0 above, an earlier build) runs migration `0074` and deploys the
   routes. A Worker that predates this work sends no `protocol` block. What clients of the legacy generation see change
   from the merge, whatever the Worker version (SPEC, "The legacy generation keeps its transport"): the three fixes
   (consent copy, `rmc2`, capability classes); `tools/list` sorted by operation id with the new descriptions; and, once the
   Worker is deployed, the `operation_unavailable` text, the OAuth metadata (`iss`, the CIMD flag, the skills scope), the
   redirect rules and the per-bridge OAuth budgets (registrations and metadata document reads). `legacy-golden.test.ts` pins only the Worker's own bytes against a
   scripted Console. Until step 3, `capability_class_not_allowed` and `confirmation_used` reach clients as JSON-RPC
   `-32603` with the code in `data.error`; nothing runs in either case.
2. If `0074` ran before the merge (Before the merge, step 0), run it once more against production right after the merge:

   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f drizzle/0076_mcp_2026.sql
   ```

   Its schema statements change nothing and its backfill is one-shot per bridge: it gives `write` only to bridges that
   made a successful Console write call since the first run (main did not enforce classes until the merge) and never to a
   bridge whose classes a person or an earlier run set. Record the `INSERT 0 n` it prints (bridges backfilled now).
   Changing nothing is not locking nothing: `ADD COLUMN IF NOT EXISTS` takes its `ACCESS EXCLUSIVE` lock before it finds the
   column, so this run takes `ACCESS EXCLUSIVE` on `mcp_oauth_clients`, `mcp_bridge_events` and `mcp_tasks` as the
   migration did (measured on a scratch database already at `0074`; `mcp_bridges` gets only the backfill's row locks), and
   `-1` holds them to the commit, across the backfill. Token lookups and
   telemetry inserts wait for it as they did for the migration. Keep the `-1` (without it `SET LOCAL` only warns and the
   5 s bound is gone), run it away from 03:00 UTC like the merge, and if it stops on the lock timeout or a deadlock
   (`psql` prints which), nothing changed: run it again.
3. Deploy the Worker, by hand, soon after:

   ```bash
   bun run mcp:worker:dry-run      # bundles with the workerd conditions; nothing is uploaded
   bun run mcp:worker:start-check  # starts the entry in local workerd (wrangler dev --local); GET / must answer 200
   bun run mcp:worker:deploy
   ```

   Never skip the start check. workerd refuses to start a Worker whose entry module (`workers/mcp/src/index.ts`) exports
   anything but the default handler, classes and functions; two exported constants once passed the tests, the typecheck,
   the dry run and `wrangler check startup`, and only a real start showed `Incorrect type for map entry …`. Deployed, that
   Worker would not have started and mcp.ravi.so would have been down for every client of both generations. The check
   writes only to a temporary directory and lowers the compatibility date to what the installed workerd knows, which does not
   change which exports it accepts. If it fails, do not deploy: the last lines it prints name the cause.

   No new Durable Object class: the wrangler `[[migrations]]` do not change. The bundle is about 946 KiB (194 KiB gzip),
   up from about 143 KiB: the one SDK import (`classifyInboundRequest` from `@modelcontextprotocol/server`) brings the
   server package, its own zod 4.5 and the CfWorker validator, built at module scope. A review measured local startup CPU
   at about 71 ms against 18 ms before (`wrangler check startup`); compare after the deploy. Well within Worker limits.
   Run `wrangler check startup` only on a prebuilt bundle (`wrangler deploy --config wrangler.mcp.toml --dry-run --outfile
   <file>`, with `--compatibility-date` no newer than the installed workerd knows, then `wrangler check startup --worker
   <file>` from a scratch directory): without `--worker` it builds the
   repository root as a project, and in this repository that rewrote `package.json`, `bun.lock`, `next.config.mjs` and
   `.gitignore` for the Next.js adapter. It only profiles startup; it is not a start check.
4. Run the probes below.

Never deploy the Worker before the Console: before `0074` its OAuth queries fail for every bridge (sign-in and token
refresh, legacy clients included) and every telemetry insert fails; before the Console routes, it calls routes that answer
`404` (`-32603` for clients), and clients that check `iss` refuse the sign-in (SPEC, "Deploy order").

Background tasks (`ravi_pages_ship` and other `background` tasks) run in `after()` of the `tools/call` route, which exports
`maxDuration = 300`; the 300 s lease relies on that limit on Vercel and on the self-hosted deployment alike. A platform that
cuts `after()` short leaves the task `failed` `interrupted` once its lease passes.

## Probe checklist

Use a test bridge of a test organization, with a person who is a developer there.

- [ ] Legacy, Claude Code: `claude mcp add --transport http ravi-test https://mcp.ravi.so/<token>/console/mcp`, sign in, list
      tools, call `ravi_projects_list`, then a write (`ravi_feedback_submit`): the answer is a preview with an `rmc2.`
      token, the confirmed call runs once, and the same token again answers "This confirmation was already used".
- [ ] Legacy bytes: `initialize` answers the same instructions as before (`legacy-golden.fixture.json`), with an
      `Mcp-Session-Id`; `DELETE` answers `204`, `GET` `405`.
- [ ] 2026-07-28: an SDK v2 client (`@modelcontextprotocol/client` 2.4.0) with `versionNegotiation: {mode: "auto"}` gets
      `server/discover` with `supportedVersions: ["2026-07-28"]`, the three extensions and the instructions, no
      `Mcp-Session-Id`; `tools/list` carries `ttlMs: 300000` and `cacheScope: "private"`; `ping` answers `404 -32601`.
- [ ] Form confirmation: the same client with an elicitation handler confirms a write through the form; declining answers
      "Nothing changed: the person did not confirm." and a second retry is `confirmation_used`.
- [ ] Capability classes: turn "Allow changes" off on the test bridge; `tools/list` lists no write and a write call answers
      the `capability_class_not_allowed` tool error; turn it back on.
- [ ] Skills: with `mcp.console.skills.read` granted, `skills/list` lists the organization's published Library skills;
      `resources/read` of an entry's `SKILL.md` returns text whose sha256 equals the entry's digest. Turn the skills
      switch off in Organization settings: the list is empty at once.
- [ ] Tasks: with the tasks extension declared, `ravi_cloud__agents_runs_start` (after confirmation) answers a task;
      `tasks/get` follows it to `completed`; `tasks/cancel` answers acknowledged and the task reads `cancelled` while the run
      goes on.
- [ ] Files: with `files.upload` declared, `ravi_pages_ship` lists `files` as file inputs; after confirmation the call
      answers `upload_required`; PUT each file to its target, retry with the `requestState`, and the page is published once.
- [ ] OAuth: the per-bridge metadata (`/.well-known/oauth-authorization-server/<token>`) advertises
      `authorization_response_iss_parameter_supported` and `client_id_metadata_document_supported`; the authorization
      response carries `iss = https://mcp.ravi.so/<token>`. A client metadata document client shows its host in the consent
      card's heading and in the bridges panel, and the whole document address in the card's App row.
- [ ] Worker to Console routes: as the Worker (signed, no session), `tasks/get`, `tasks/cancel` and `skills/list` reach their
      handlers in production (a `tasks/get` of an unknown id answers `-32602` "Task not found or expired", never
      `console_unreachable`): the routes are public auth paths, so WorkOS never redirects them.
- [ ] Managed Agents: start a cloud run whose agent uses the Console tools; its calls stay on its project and its writes
      wait for an approval, with no elicitation, task or skills.
- [ ] Telemetry: the bridges panel's event tail shows `discover`, `tools_list`, `tools_call`, `skills_list`, `tasks_get`.
      Rollout by generation:

      ```sql
      SELECT protocol_version, event_type, count(*)
      FROM mcp_bridge_events
      WHERE occurred_at >= now() - interval '1 day'
      GROUP BY 1, 2 ORDER BY 1 NULLS FIRST, 2;
      ```

- [ ] The Worker's database role may purge: as the Hyperdrive user of `wrangler.mcp.toml` (the role the migrations run
      as owns the tables; any other role needs the grant),

      ```sql
      SELECT has_table_privilege('mcp_tasks', 'DELETE') AS tasks_delete,
             has_column_privilege('mcp_tasks', 'expires_at', 'SELECT') AS tasks_read,
             has_table_privilege('mcp_confirmations', 'DELETE') AS confirmations_delete,
             has_column_privilege('mcp_confirmations', 'expires_at', 'SELECT') AS confirmations_read;
      ```

      All four must be true: the purge deletes `WHERE expires_at < ...`, and Postgres needs SELECT on a column
      the WHERE clause reads. Without them the daily purge logs `purge` and fails while the rollup still runs.
- [ ] The next 03:00 UTC cron purges expired rows:

      ```sql
      SELECT (SELECT count(*) FROM mcp_tasks WHERE expires_at < now()) AS expired_tasks,
             (SELECT count(*) FROM mcp_confirmations WHERE expires_at < now() - interval '1 day') AS old_confirmations;
      ```

## Rollback

- Worker: `wrangler rollback --config wrangler.mcp.toml` to the previous version. The Console keeps answering the old
  Worker as before step 3. The old Worker looks a client up by `client_id` alone, while `0074` lets one metadata document
  URL be stored once per bridge: a client metadata document client used on more than one bridge resolves to an arbitrary
  row and its authorize or token exchange fails closed. Such clients sign in again (or register dynamically). To clear
  them: `DELETE FROM mcp_oauth_clients WHERE registration_kind = 'cimd';` (their tokens go with them).
- Console: revert the merge. Migration `0074` stays (it is safe to run again, nothing old reads the new tables, and old
  code ignores the CIMD rows' repeated `client_id`s except for the Worker case above). Roll the Worker back first: a new
  Worker in front of an old Console leaves skills and tasks failing with `-32603`. Relanding later with a new `when` runs
  `0074` again, which changes nothing a person set.
- Capability classes: a bridge that lost writes it needs gets them back with "Allow changes" in the bridges panel; no SQL.

## Known limits

- Nothing of this work has run in real workerd or against production before the merge; the probes above are the first.
- `wrangler dev --config wrangler.mcp.toml` does not start with the repository's wrangler 4.90.0: its workerd supports
  compatibility dates up to 2026-05-14 and the Worker sets 2026-05-21 (unchanged by this work). For a local run, copy the
  config with an earlier date into a scratch folder; `mcp:worker:dry-run` works as is.
- `drizzle-kit generate` repeats 0072 to 0074 (the snapshots stop at 0071); trim its output by hand.
- Callback logs of a web client hold the bridge URL (the token is inside `iss`): rotate the URL if they leak.
- A client registered before the merge with a plain `http` redirect outside loopback gets no `iss` on its callback, so the
  bridge token never crosses the network in clear text. A client that checks `iss` then refuses the sign-in after the person
  clicked Allow (the Console shows nothing; the code is never redeemed). Before the merge it signed in. The fix is on the
  client: register an `https` or loopback redirect.
- Whoever holds a bridge URL can spend that bridge's OAuth budgets (30 registrations and 30 metadata document reads a
  minute): until the minute turns, new dynamic registrations and the first sign-in or daily re-read of a metadata document
  client on that bridge answer `429 mcp_rate_limited`. Clients the bridge already knows still sign in, token refreshes and
  other bridges are untouched. A bridge held under such a flood is a reason to rotate its URL (SPEC, "Rate Limiting").
- A cancel of a files publish almost always lands after its commit claim and changes nothing, yet is acknowledged like any
  cancel; the OSS client (ADDENDUM A8) shows `cancelled` after any acknowledgement. Until it reads the task once more after
  a cancel, a page it shows as cancelled may have been published.
- `@modelcontextprotocol/server` 2.4.0 brings its own zod 4.5.4 beside the app's 4.4.3 (bundle size only: no app schema is
  passed to the SDK). Align with `bun update zod` in a follow-up if wanted.

