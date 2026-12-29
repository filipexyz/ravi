---
id: console/meetings
title: "Cloud meeting bots Checks"
kind: feature
domain: console
capability: meetings
owners:
  - ravi-console
status: draft
---

# Checks

- `console.meetings` is entitlement-required; migration `0051_meeting_bots` grants it once to existing organizations and writes an audit event per grant.
- Only Google Meet links or codes are accepted; other hosts, credentials in the URL, ports and malformed codes are refused.
- Reads need `console.projects.read`; sending and leaving need `console.projects.link`; a bot is visible only in its project.
- The vendor key and webhook secret come only from the Console environment; vendor error bodies are not echoed.
- Concurrency and budget deny with their own reason; open bots reserve their cap; a join that crosses a cap after its row is written ends `failed` before any bot is sent.
- A `joinAt` that is not in the future joins now; vendor API calls time out after 15 seconds.
- Webhooks with a bad signature or a stale timestamp are refused; deliveries are processed once, and a delivery whose processing failed is processed on retry; foreign bots are ignored.
- Status never moves backwards and never leaves `done` or `failed`.
- A bot that recorded nothing ends `failed` with the vendor's sub-code.
- Usage is written once per bot with stable idempotency keys and a priced estimate.
- One inbox item per bot, with ids and states but no transcript, link or media: a ready recording goes only to the installation that sent it, a failure to that installation or, with none, to the member who requested the bot.
- The recording response carries no participant email.
- The session envelope checks `console.meetings`, records UI bots with no local installation, points `media[].path` at its own route, and passes only a single-range `Range` to the media stream (`206` with `content-range`).
- The Meetings tab shows only with `console.meetings`; states and failures read as words with no vendor name or sub-code.
- The recorded page builds one timeline (`src/features/meetings/conversation.ts`): turns by speaker with chat in place, talk share, accent-insensitive search, `?t=` moments, and parts placed by absolute time; `conversation.test.ts` covers it.
- Tests: `bun test src/server/console/meetings src/features/meetings`.
- No CLI response, inbox item or error names the vendor or carries its ids or links; media downloads go through `GET <id>/media/<kind>`.
- With Knowledge on, the join notice states the project's retention months; with it off, the notice is unchanged.
- `settings`, `<id>/stored-transcript` and `<id>/transcript/delete` answer only the Console envelope (404 on the CLI), with `settings` matched before `<id>`; delete and settings changes need project admin.
- The webhook still answers 202 when the Knowledge enqueue fails, and nothing is enqueued when Knowledge is off.
- A cross-site `POST` to the session envelope (or one with a foreign or missing `Origin` and no `Sec-Fetch-Site`) is 403 before auth (`src/app/api/console/projects/[projectRef]/meetings/[[...segments]]/route.test.ts`).
- The recorded page falls back to the kept transcript with "Media expired; showing the transcript Ravi kept." and never says "Nobody spoke" when one exists; a failed background refresh of a loaded recording neither asks for the kept transcript nor shows the skeleton (`conversation.test.ts`).
- A meeting is visible to a member who can read its project, or to a guest with an unexpired, unrevoked `meeting#viewer` grant while the organization keeps `console.meetings`; anything else is `404` (`sharing.test.ts`, `sharing.db.test.ts`).
- Share, access and unshare answer only the Console envelope; sharing needs project write, sharing again updates the grant, and revoking closes the shared page on the next request.
- `meetings.external_agents` is off by default, only owners and admins change it, and a no-op change writes no audit.
- A cross-organization CLI read is refused with `external_agents_disabled` unless the meeting's organization allows it, and both outcomes are audited there; a same-organization read writes no audit.
- `/api/cli/meetings/read` returns no media paths and names no vendor.
- A vendor `402` on join marks the row failed, answers `503` with a message naming `402` and billing, and calls `reportProviderFailure` once with the row id; a `507` calls it zero times (`flows.test.ts`).
- A join that fails at the vendor records one `meetings.recording.failed` inbox item that names no vendor; a failed bot with no installation targets its requesting member, a ready one targets no one (`flows.test.ts`).
- A failed report or a failed inbox write does not change the answer of a failed join: `503` for a `402`, `429` for a `507`, `400` for a `400`, and a `400` is not reported (`flows.test.ts`).
- An error that is not a vendor response reaches the reporter as a fixed-message error that keeps only its name (a `SyntaxError` quoting a vendor body does not leak it), and a vendor `402` error reaches it as the same instance (`flows.test.ts`).
