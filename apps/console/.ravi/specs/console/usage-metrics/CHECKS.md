# Checks: console/usage-metrics

- [ ] Only `user` and `cli` actors count; `system` and service actors never do.
- [ ] Platform operators never count in daily people numbers and show `equipe_ravi` in the people table.
- [ ] Organizations in `RAVI_METRICS_EXCLUDE_ORG_IDS` are left out of every usage number and still count in the cost metrics.
- [ ] Days are `America/Sao_Paulo` local dates, including summer time.
- [ ] The first sync backfills 120 days; a second sync with no new activity writes nothing.
- [ ] The `Painel` views are readable by project members and by Pages viewers of the project's default site, and hide `assinatura` and `user_id`.
- [ ] The dashboard HTML holds only view ids; every value is read through the viewer's Pages session and written with DOM text APIs.
- [ ] The cron tick answers `skipped` when `RAVI_METRICS_PROJECT` is unset and 401 without `CRON_SECRET`.
- [ ] The summary, POST tick and dashboard routes require the admin token.
- [ ] Cost rows count every organization; rows with no organization go to `plataforma` and are never spread over organizations.
- [ ] The first cost sync backfills 30 days; a second sync with no new activity writes nothing.
- [ ] The 30-day organization totals equal the sum of the stored day rows of the window.
- [ ] The cost `Painel` views hide `chave`, `org_id` and `assinatura`.
- [ ] The costs route requires the admin token and writes nothing.
- [ ] No cost number is shown to customers or used for charging.
