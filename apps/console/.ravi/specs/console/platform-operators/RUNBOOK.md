---
id: console/platform-operators/runbook
title: "Console Platform Operators / RUNBOOK"
kind: runbook
domain: console
capability: platform-operators
owners:
  - ravi-console
status: draft
normative: false
---

# Console Platform Operators / RUNBOOK

## Mark a WorkOS user as platform operator

1. Open WorkOS Dashboard → Users.
2. Select the staff user (they do not need a WorkOS/Ravi organization).
3. Set user metadata:
   - key: `ravi_platform_operator`
   - value: `true`
4. Sign in to Console (or open `/manage/bugs` while signed in). Console
   identity sync reads the flag from WorkOS User Management
   `GET /user_management/users/:id` using `WORKOS_API_KEY`. AuthKit's session
   `user` object typically does **not** include Dashboard metadata, so
   logout/login alone is not enough if the API fetch is skipped.
5. Open `https://console.ravi.bot/manage/bugs`.

API equivalent: WorkOS User Management update-user with metadata
`{ "ravi_platform_operator": "true" }`.

To revoke: delete the key or set it to `false`, then have the user load a
Console page so identity sync can re-read User Management metadata and clear
the Ravi mirror.

## Local/dev break-glass

Outside Vercel/production only:

```bash
# comma-separated Ravi user ids and/or emails
RAVI_PLATFORM_OPERATOR_DEV_ALLOWLIST=anonymous@local,you@ravi.bot
```

Anonymous local mode can use `anonymous@local`. This env is ignored on hosted
or production runtimes. Production assignment is WorkOS metadata.

## QA

1. Non-operator session: `/manage` and `/manage/bugs` → 404. `/api/console/manage/bugs` → 403 `forbidden`. Reporter `/bugs` still lists only that user's reports.
2. Operator with metadata `true`, any org role or no selected org: `/manage/bugs` loads the global inbox. Switching organization does not hide it.
3. Clear metadata and refresh: `/manage/bugs` 404s again.
4. Browser network tab MUST NOT show `RAVI_ADMIN_TOKEN`. Harness/CLI still uses `/api/internal/admin/bugs*` with that token.
