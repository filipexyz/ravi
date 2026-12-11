---
id: cli/ravi-link
title: "ravi link checks"
---

# ravi link / CHECKS

## Static Checks

- `ravi link --help`, `ravi unlink --help` and `ravi identity link --help`
  MUST expose only `--json`.
- No code path MUST print, log, publish or return the approval URL or token.
  It goes from `createLinkRequest` straight into `LinkMessenger.send`.
- `cloud_link_requests` and the binding cache MUST hold ids and chat
  coordinates only.
- Link calls MUST NOT send `installationId`.
- The client MUST NOT call `POST /api/cli/link` (closed by the Console).

## Requester

- No context, an agent or automation principal, an unresolved actor, or an
  actor whose `contactId` differs from the principal MUST fail
  `CONTACT_REQUIRED` with the matching `details.reason`, before any Console
  call or message.

## Link

- `already_linked` MUST write the cache, update context metadata and send no
  message.
- `pending` MUST send exactly one private message to the author and record
  the local request with the chat the message landed in. Slack asked in a
  shared chat: an ephemeral card in that chat and thread whose `user` is the
  author, the URL only in the button and never in the text, falling back to
  the author's DM; the recorded private chat is never the shared chat. Slack
  asked in a DM: the author's user id, unfurl off.
- The DM fallback MUST run when the broker refuses `chat.postEphemeral`, and
  MUST be authorized on `chat.postMessage` before it is posted; a refusal of
  that method MUST post nothing.
- When neither the ephemeral card nor the DM is accepted, nothing MUST be
  posted to the shared chat, the log MUST carry one sanitized cause per path
  and the link MUST fail `LINK_DM_FAILED`.
- No source under `src/identity-link/` MAY import a `channels/slack/` module
  or name a channel's private-delivery mechanics (ephemeral, DM fallback,
  Block Kit, a DM-id rule, link syntax). The adapter answers with one typed
  result (`delivered`, `refused`, `unavailable`); anything but `delivered`
  MUST cancel the Console request and fail `LINK_DM_FAILED`.
- A click on the link button MUST be acknowledged and dropped by the Socket
  Mode adapter: no interaction is published.
- A failed private message MUST cancel the Console request, record nothing and
  fail `LINK_DM_FAILED` without ids.
- A second `ravi link` while pending MUST leave only the newest local request
  pending.
- Slack outside the native adapter, a non-person Slack sender, a WhatsApp
  group as recipient, and other channels MUST fail `LINK_DM_UNSUPPORTED`.

## Private Chat Flow

- A WhatsApp `ravi link` from a group MUST return `awaiting_dm`, send no
  message, make no Console call and record the state with the agent and the
  origin chat.
- A private message from someone outside the flow MUST go on to the agent.
- The first private message in the flow MUST get the approval link in that
  chat and record `link_sent`; the next one, while the link is valid, MUST get
  a reminder with no new Console request. The Omni consumer MUST NOT publish a
  prompt or commit a route for either.
- Approval MUST route a private chat that reaches no agent to the agent of the
  turn (`policy: open`), end the flow and confirm in the DM and the origin
  chat. An explicit route, a chat the default agent answers and DMs `closed`
  MUST stay as they are.
- Expiry MUST go back to `awaiting_dm`; denial MUST end the flow.
- A Console refusal (`ACTOR_NOT_LINKED`) for a named contact MUST start the
  person's link, and its error MUST carry `details.linkFlow`, word the
  refusal locally (CLI envelope and gateway relay) with exit 3 and a
  `chatLinePt`. No `chatLinePt` MAY contain an error code (`[A-Z_]{4,}`), a
  `ravi` command or a URL.

## Watcher

- `approved` MUST cache the binding and confirm in the private chat and in
  the origin chat once (a Slack top-level message gets a thread reply).
- `denied` and `expired` MUST tell the person privately.
- A request unknown to the Console MUST close as `failed`.
- Requests created under another installation MUST be left alone until an
  hour after they expire.
- Revalidation MUST drop cached bindings the Console no longer reports and
  MUST NOT touch bindings of another installation.
- Revalidation MUST cache every binding of the login owner on this
  installation that is not cached for it (an entry of another installation
  does not count), reading the plural answer of
  `GET /api/cli/link?consoleUserId=` (`bindings: [...]`), only after the
  Console confirms each one again by contact, and MUST NOT look up anyone
  else. Tests MUST fake that query with the plural payload the Console sends.
- With nothing cached, owner discovery MUST NOT refresh, hydrate or delete
  the stored credentials, and MUST NOT call the Console with an expired
  session.
- `approved` with no binding (revoked right after approval) MUST close the
  request without caching or confirming.
- An unlink MUST win over a poll or a revalidation already in flight: the
  watcher claims the request before caching, and revalidation never rewrites
  or deletes an entry whose binding id, Console user or installation changed,
  or that disappeared, during its call.

## Validation

```bash
bun test src/identity-link/ src/cloud-auth/ src/omni/consumer-context.test.ts src/cli/remote-gateway.test.ts
bun test src/router/router-db.link-requests.test.ts
bun test src/channels/slack/text-send.test.ts
bun test src/cli/remote-gateway.test.ts
```
