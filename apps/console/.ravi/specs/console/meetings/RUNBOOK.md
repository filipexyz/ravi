---
id: console/meetings
title: "Cloud meeting bots Runbook"
kind: feature
domain: console
capability: meetings
owners:
  - ravi-console
status: draft
---

# Cloud meeting bots runbook

## Turn it on

1. In Recall.ai, create an API key in the region you want (default
   `us-east-1`) and a webhook endpoint
   `https://console.ravi.bot/api/internal/meetings/recall/webhook` subscribed to
   the `bot.*` status events plus `transcript.done` and `transcript.failed`.
   Create the workspace verification secret (`whsec_...`).
2. Set on the Console (Vercel), never in chat or logs:
   `RAVI_RECALL_API_KEY`, `RAVI_RECALL_WEBHOOK_SECRET`, and `RAVI_RECALL_REGION`
   when it is not `us-east-1`.
3. Merge to `main`: Vercel runs migration `0051_meeting_bots` and deploys the
   routes. Until the key is set, `POST /meetings` answers `503`.

## Use

```bash
ravi meetings join --url https://meet.google.com/abc-defg-hij --json
ravi meetings cloud list --json
ravi meetings cloud show <meeting-id> --json
ravi meetings cloud leave <meeting-id> --json
ravi meetings cloud fetch <meeting-id> --json   # registers the recording locally if the daemon missed it
```

Raise or lower an organization's limits in its `console.meetings` entitlement:
`{ "enabled": true, "limits": { "maxConcurrentBots": 5, "monthlyBudgetUsd": 100 } }`.

## Diagnose

1. `meeting_bots` holds the state, the vendor sub-code (`status_sub_code`) and
   the failure reason. `timeout_exceeded_waiting_room` means nobody admitted
   the bot.
2. `provider_webhook_deliveries` with `provider = 'recall'` lists every
   delivery received; none for a bot means the webhook is not configured.
3. A bot stuck in `done` with `transcript_status = 'pending'` means the
   `transcript.*` events are not subscribed; the local Ravi can still fetch it
   with `ravi meetings cloud fetch`.
4. Usage per bot: `usage_events` with `dimensions_json->>'meetingBotId'`.

## Kept transcripts

See `.ravi/specs/console/knowledge/meetings/RUNBOOK.md`: why a call is not
searchable, changing the retention months, deleting a transcript on request.
