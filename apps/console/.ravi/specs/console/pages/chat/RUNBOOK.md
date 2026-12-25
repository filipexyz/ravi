---
id: console/pages/chat
mode: runbook
---

# Page Chat Runbook

## Turn it on

1. Merge to `main`: Vercel deploys the Console with the authorization, close
   and settings routes. Nothing changes for viewers yet.
2. Set the platform key on the Pages Worker, once:

   ```bash
   bunx wrangler secret put OPENAI_API_KEY --config wrangler.pages.toml
   ```

3. Deploy the Worker (it adds the `PageChatSession` Durable Object):

   ```bash
   bun run pages:worker:dry-run
   bun run pages:worker:deploy
   ```

Until the key is set, "Falar" opens the frame and starting answers
`page_chat_not_configured`; every other route is unaffected. The backend model
defaults to the cheapest priced one; set `PAGE_CHAT_BACKEND_MODEL` on the
Console to change it, and add its price to `MODEL_PRICES` first so the budget
stays complete.

## Per site

```bash
ravi pages chat show <site> --project <project> --json
ravi pages chat set <site> --project <project> --voice tempo --name "Lia" --json
ravi pages chat set <site> --project <project> --enabled false --json
ravi pages chat set <site> --project <project> --enabled true --execute --json
```

## Diagnose

1. A refusal code from `POST /_ravi/page-chat/session` names the cause:
   `page_chat_viewer_required`, `page_chat_disabled_for_site`,
   `feature_unavailable`, `org_concurrency_limit`, `org_budget_exhausted`,
   `viewer_daily_limit`, `page_chat_busy` (the provider's rate limit).
2. Usage per conversation is in `usage_events` with
   `dimensions_json->>'chatSessionId'`: one `pages.chat.session_started` marker
   and, after the close, the `pages.chat.session_closed` metrics.
3. A start marker without a close stops counting as open after
   `sessionMaxSeconds + 120` seconds. Worker logs carry the chat session id for
   reports the Console refused or never received.

Never paste the OpenAI key in chat, logs or CLI arguments.

## Guests on marked routes

Guest Page Chat needs both halves deployed: the Console (resolve sets
`guestChat`) and the Pages Worker (draws the button). The Worker is deployed
by the operator, from the deploy environment, after the Console deploy:

```bash
bun run pages:worker:dry-run
bun run pages:worker:deploy
```

A guest sees "Falar com o assistente" only when the route has an active
`page_viewers` mark, the guest was given the route or its site, and Page Chat
is on for the organization and site. Guests get at most 15 voice minutes a
day.

