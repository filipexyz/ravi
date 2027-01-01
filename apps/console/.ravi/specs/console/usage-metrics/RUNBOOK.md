# Usage Metrics Runbook

## Turn it on

1. Create a project for the metrics in an organization where only Ravi
   operators are members, e.g. `<org>/metricas`.
2. In Vercel (production), set `RAVI_METRICS_PROJECT=<org>/metricas` and,
   if needed, `RAVI_METRICS_EXCLUDE_ORG_IDS=<uuid>,<uuid>`. Redeploy.
3. Ship any page to the project so its default host exists:
   `ravi pages ship --project metricas --title "Uso do Ravi" --body "<p>...</p>" --json`
4. Run the first sync (backfills 120 days):
   `curl -X POST -H "authorization: Bearer $RAVI_ADMIN_TOKEN" https://console.ravi.bot/api/internal/admin/metrics/tick`
5. Get the dashboard HTML:
   `curl -H "authorization: Bearer $RAVI_ADMIN_TOKEN" https://console.ravi.bot/api/internal/admin/metrics/dashboard -o uso/index.html`
6. Ship it on a private route:
   `ravi pages ship --project metricas --title "Uso do Ravi" --route / --dir uso --visibility private --uses ravi.bases.views.describe ravi.bases.views.query --json`

The Vercel cron then refreshes the Bases every day at 09:00 UTC: it calls the
same tick with `GET` and the `CRON_SECRET` bearer, where the manual run above is
a `POST` with the admin token.

## Check it

- `GET /api/internal/admin/metrics?days=7` with the admin token shows the
  numbers without writing.
- `ravi bases rows query uso-dias --project metricas --json` shows the stored days.
- With `RAVI_METRICS_PROJECT` unset, the cron's `GET` answers 200 `skipped`;
  a manual `POST` and the dashboard answer 409 `metrics_project_not_configured`.

## Organization costs

- The same tick writes `custo-orgs-dias` and `custo-orgs`; its answer carries
  them under `result.costs`.
- `GET /api/internal/admin/metrics/costs?days=7` with the admin token shows the
  organizations and days computed now, without writing.
- `ravi bases rows query custo-orgs --project metricas --json` shows who writes
  and stores the most; `custo-orgs-dias` shows it per day and per log table.
- To split a database or storage invoice, multiply it by
  `parcela_escrita_30d` or `parcela_armazenamento`. Keep the `plataforma` row
  apart: it is what no organization caused.
- A new write-heavy table goes into `COST_WRITE_SOURCES` in `cost.ts`, with its
  `linhas_*` property in `ORG_DAYS_BASE` (`cost-sync.ts`).

## Change the metrics

Add the signal to the activity union or the daily query in
`src/server/console/metrics/compute.ts`, add the property to `DAYS_BASE` or
`PEOPLE_BASE` in `sync.ts` (the next sync creates it), and re-run steps 5 and 6
if the page should show it. Run
`METRICS_TEST_DATABASE_URL=... DATABASE_URL=... bun test src/server/console/metrics`.
The test database must run in UTC, as production does: the usage backfill
counts one day less in a session time zone with daylight saving time.

## Turn it off

Unset `RAVI_METRICS_PROJECT`. The Bases and the page stay as they are; archive
them in the project if they should go.
