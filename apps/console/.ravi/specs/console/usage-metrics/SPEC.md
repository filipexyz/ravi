# Console Usage Metrics

## Intent

Ravi needs to know who uses the Console and Pages, and how much, without a
third-party analytics vendor. The numbers are computed from what the Console
already records, written once a day to two Bases of one project, and read by a
private Ravi Page and by agents through the normal Bases tools.

## Scope

This spec owns:

- the activity definition (who counts as an active person, per area);
- the daily and per-person metrics (`src/server/console/metrics/compute.ts`);
- the sync into the `uso-dias` and `uso-pessoas` Bases (`sync.ts`);
- the organization cost metrics (`cost.ts`) and their sync into the
  `custo-orgs-dias` and `custo-orgs` Bases (`cost-sync.ts`);
- the dashboard page HTML (`dashboard.ts`);
- the admin and cron routes under `/api/internal/admin/metrics`.

Out of scope: product analytics vendors, client-side tracking, per-page view
counts by visitor, funnels, and any new event table. A new signal is added to
the activity union in `compute.ts`, never through a tracking SDK.

## Activity

A person is a Console user (`users`). An activity is one of:

| Source | Counts when | Kind |
|---|---|---|
| `audit_events` | `actor_type in ('user','cli')`, `actor_id` is the user | `read` for `pages.private_route.allowed`, else `action` |
| `base_row_ledger` | `actor_type in ('user','cli')` | `action`, area Bases |
| `page_publishes` | `status = 'completed'`, `created_by_actor_type in ('user','cli')` | `action`, area Pages |

`cli` covers the CLI and the agents acting with the user's login: both count
as the person. The area of an audit event comes from its action prefix
(`pages.`/`page_` Pages, `bases.` Bases, `knowledge` Knowledge, `meetings.` Meet,
`library` Biblioteca, `mail` Mail, `connector` Conectores,
`organization_invite`/`access_` Convites, `cli_session` CLI, else Outros).

Rules:

- Days are local dates in `America/Sao_Paulo`.
- Platform operators (`platform_operators`, the Ravi team) never count in the
  daily people numbers. They appear in the people table flagged `equipe_ravi`.
- Organizations listed in `RAVI_METRICS_EXCLUDE_ORG_IDS` (comma-separated
  uuids, e.g. test orgs) are left out of every usage number. They still count
  in the organization cost metrics: a test organization costs the same.
- Pages traffic comes from `usage_events` with metric keys
  `pages.requests.public` and `pages.requests.private`. It counts served files,
  not visitors.
- Active installations are `local_installations` seen in the last 7 days.

## Bases

Both Bases live in the project named by `RAVI_METRICS_PROJECT` (a project uuid
or `org-slug/project-slug`) and are created by the first sync.

`uso-dias`, one row per local day, key `dia`: `pessoas_ativas`, `pessoas_7d`,
`pessoas_30d`, `orgs_7d`, `pessoas_novas`, `publicadores_7d`, `publicacoes`,
`leitores_7d`, `req_publicas`, `req_privadas`, `sites_visitados`,
`instalacoes_7d`.

`uso-pessoas`, one row per person active in the last 90 days, key `user_id`:
`nome`, `email`, `orgs`, `areas` (multi-select, last 30 days),
`ultima_atividade`, `entrou_em`, `acoes_30d`, `publicacoes_30d`,
`aberturas_30d`, `usa_cli`, `ativa_7d`, `equipe_ravi`.

Each Base has a hidden `assinatura` property holding a sha256 of the row's
values; a sync writes only rows whose values changed. The first sync of the
days Base backfills 120 days; later syncs rewrite the last 3 days. People who
leave the 90-day window keep their last row.

Each Base has a view named `Painel` readable by project members
(`project_role` viewer) and by Pages viewers of the project's default active
site (`page_viewer`). The view hides `assinatura` and `user_id`.

## Organization cost

The cost metrics say which organization makes the platform spend, and on
what. They are shares to split a provider invoice by, not a bill: nothing here
is shown to customers or used for charging.

An organization's load is measured by:

| Signal | Source | Stands for |
|---|---|---|
| Written rows | `usage_events`, `audit_events`, `runtime_trace_events`, `base_row_ledger`, `agent_inbox_items`, `managed_runtime_events` by `created_at`; `mcp_bridge_events` by `occurred_at` | Database writes and storage growth |
| Pages traffic | `usage_events` keys `pages.requests.public`, `pages.requests.private`, `pages.bytes_served` | Edge requests and bandwidth |
| Private files served | `audit_events` action `pages.private_route.allowed` | Console resolves, each with a session write and an audit row |
| Stored bytes | `assets.size_bytes` (through the artifact's project), `mail_messages.size_bytes`, `mail_attachments.size_bytes`, `knowledge_documents.size_bytes` | Object storage |
| Recorded spend | `usage_events.measurements_json.estimatedCostUsd` of Page Chat sessions and text turns and of meeting bots; `cloud_agents.list_cost_usd_micros` | Vendor spend the product already estimates |

Rules:

- Every organization counts; there is no exclusion list.
- A row with no organization (system audit rows, rows left behind by a deleted
  organization) belongs to the platform, row key `plataforma`. The platform is
  reported next to the organizations and never spread over them.
- Cloud agent cost is the provider's list cost, paid with the organization's
  own key: it is reported, not Ravi spend.
- Stored bytes are the sizes recorded at write time. Nothing deletes objects
  today, so this is everything ever stored.
- A new write-heavy table is added to `COST_WRITE_SOURCES` in `cost.ts`.

`custo-orgs-dias`, one row per organization and local day with anything
written, served or spent, key `chave` (`<day>:<org id or plataforma>`): `dia`,
`org`, `linhas_total`, `parcela_escrita` (percent of the day's rows),
`linhas_uso`, `linhas_auditoria`, `linhas_traces`, `linhas_bases`,
`linhas_inbox`, `linhas_mcp`, `linhas_runtime`, `req_pages`, `mb_servidos`,
`aberturas_privadas`, `custo_chat_usd`, `custo_reunioes_usd`,
`custo_cloud_agents_usd`, `org_id`.

`custo-orgs`, one row per organization that stores or wrote anything, key
`org_id`: `org`, `slug`, `membros`, `parcela_escrita_30d`, `linhas_30d`,
`principal_fonte` (the log table it wrote the most), `parcela_armazenamento`,
`armazenamento_mb`, `pages_mb`, `mail_mb`, `knowledge_mb`, `req_pages_30d`,
`aberturas_privadas_30d`, `custo_registrado_30d_usd`.

The first sync backfills 30 days; later syncs recompute the last 2 days. The
30-day totals are added up from the stored day rows, so a sync scans the log
tables only for the days it recomputes. An organization that leaves the window
and stores nothing goes to zero. Both Bases have the `Painel` view with the
same readers as the usage Bases; it hides `chave`, `org_id` and `assinatura`.

## Security

The people Base copies names and emails of users across organizations into one
project, and the cost Bases copy every organization's name and load. `RAVI_METRICS_PROJECT` MUST point to a project whose organization has
only Ravi operators as members, and the dashboard route MUST be `private`. The
page lists no row data in its HTML: it reads the views through
`ravi.bases.views.describe` and `ravi.bases.views.query` with the viewer's own
Pages session.

## Routes

| Route | Auth | Effect |
|---|---|---|
| `GET /api/internal/admin/metrics?days=1..120` | admin token | Numbers computed now, no writes |
| `GET /api/internal/admin/metrics/costs?days=1..30` | admin token | Organization costs computed now, no writes |
| `GET /api/internal/admin/metrics/tick` | `CRON_SECRET` (Vercel cron, daily 09:00 UTC) | Sync of the usage Bases, then of the cost Bases; `skipped` when `RAVI_METRICS_PROJECT` is unset |
| `POST /api/internal/admin/metrics/tick` | admin token | Same sync, on demand |
| `GET /api/internal/admin/metrics/dashboard` | admin token | Page HTML with the view ids; `x-ravi-pages-uses` header |

Configuration errors answer 409 with `metrics_project_not_configured`,
`metrics_project_not_found`, `metrics_project_not_active` or
`metrics_site_missing`.

## Known limits

- No lock against two ticks at once; the fingerprint makes a repeat harmless.
- `audit_events` has no global `created_at` index; the daily scan is accepted.
- The cost metrics count rows, not bytes or query time: a table with large
  rows weighs the same per row as one with small rows, and reads are not
  measured. Database time per organization needs request-scoped tagging that
  does not exist.
- The cost day scan filters five log tables by time without a matching index
  (`usage_events`, `audit_events`, `runtime_trace_events`, `base_row_ledger`,
  `mcp_bridge_events`); once a day is accepted.
- Compute that belongs to no organization (crons, controller loops, polling)
  is not measured; only its audit rows show up, under the platform.
- Every step is idempotent, so the tick can move to Vercel Workflows without a
  data change.
