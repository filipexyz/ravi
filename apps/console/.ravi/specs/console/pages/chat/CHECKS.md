---
id: console/pages/chat
mode: checks
---

# Checks

- `console.pages.chat` is entitlement-required; a new organization does not get it.
- Migration `0049_page_chat_rollout` grants it once to existing organizations, keeps any existing row, and writes an audit event per grant.
- Entitlement limit overrides accept only positive finite numbers.
- No conversation opens with less than 15 seconds left under any limit.
- Concurrency, budget and viewer-day limits each deny with their own reason.
- Session events use Ravi metric keys, stable idempotency keys, and keep the model name out of dimensions.
- Cost estimates carry a price version and flag unpriced token use as incomplete.
- The serving-plane ingest rejects `pages_chat` events.
- A start marker is recorded once per conversation with quantity 0; open conversations are start markers without a close inside `sessionMaxSeconds + 120` seconds.
- A close report for an unknown session is refused; a repeated close does not double-count.
- Authorization refuses: no Pages session (401), unknown or inactive site (404), agent sessions (403), a site with Page Chat off (403), an unknown route (404), allowance denials (403 for the feature, 429 otherwise).
- Site settings fall back field by field; a patch keeps other metadata keys and writes an audit event.
- Only HTML routes on sites with Page Chat available get "Falar", the head script and a same-origin frame policy.
- The provider key never reaches the browser; the session endpoint is same-origin only.
- The Durable Object warns 60 seconds before the cap, closes at the cap, and reports at least 15 voice seconds.
- Write tools return `confirmation_required`; `confirm_pending` refuses without an affirmative after the summary, after a later negation, or after two minutes.
- Tool names match `^[a-zA-Z0-9_-]+$` and their schemas forbid extra properties.
- Open conversations' allowed durations count against the budget and the viewer's day until they close.
- Saving site settings locks the row, so concurrent writers of `metadata_json` keep their keys.
- Every client teardown after a session exists tells the Worker to close it.
- The Console login proxy lets the Worker reach `/api/internal/pages/chat/session` and `/close` without a browser session; the routes check the control token themselves (`src/lib/auth/public-paths.ts`).
- A guest Page Chat session is authorized only on a route with an active `page_viewers` mark, matched before the viewer is verified; it never gets a workspace or a member role, its data actions are `[ravi.knowledge.search]` only, and its navigable routes are the pages given to it.
- `resolvePageChatAllowance` for a guest checks `console.pages.chat` at the organization level, is not `feature_unavailable` when the org has it, and caps the guest's day at 900 seconds or less.
- `ravi.knowledge.search` and its instruction line are listed only when the site has an active `page_viewers` mark.
- The Worker injects the "Falar com o assistente" button and allows same-origin framing only when resolve sets `guestChat.enabled`; the button script is ASCII, has an accessible name, a focus ring and honors `prefers-reduced-motion`.

