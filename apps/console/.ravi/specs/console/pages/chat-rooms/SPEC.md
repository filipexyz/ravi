---
id: console/pages/chat-rooms
title: "Page chat rooms (text)"
kind: feature
domain: console
capability: pages
feature: chat-rooms
tags:
  - ravi-pages
  - chat
  - ai
  - billing
owners:
  - ravi-console
status: draft
normative: true
---

# Page chat rooms (text)

## Intent

A Ravi Page can carry a text conversation with Ravi: a panel from the Pages bar
("Fale com o Ravi"), or the whole page through `<ravi-chat></ravi-chat>`. One
conversation per route is shared by everyone who can open the page; each
person also has a private one. The agent is a Console cloud agent (AI SDK over
the Vercel AI Gateway) that answers as the person who called it, with the
Console operation registry (`console/operations`) as its tools. Ravi pays the
model and meters every turn per organization so it can be charged later.

The Worker side (routes, room Durable Object, panel) is `WORKER.md` in this folder.

## Rules

### Record and rooms

1. Console tables are the record: `page_chat_rooms`, `page_chat_messages`,
   `page_chat_reads`, `page_chat_turns`, `page_chat_confirmations`
   (migration `0064_page_chat_rooms`). The Worker and its Durable Object keep
   no message.
2. A route (`page_routes.id`) has at most one `shared` room and one `private`
   room per person, enforced by partial unique indexes. Rooms are created on
   first open.
3. Messages carry a per-room `seq` assigned in the same transaction that bumps
   `page_chat_rooms.last_seq`. A repeated `(author, clientMessageId)` returns
   the first message and creates nothing.
4. A deleted message keeps its `seq` and loses its text and parts. Its author,
   an org owner or admin, or the owner of a private room may delete it.

### Who may join (K7)

5. Every call re-resolves the person from the Pages session on that site:
   members need read access to the site's project; guests need a grant on the
   route or site. There are no anonymous participants.
6. A private room answers only its owner; anyone else gets `chat_room_not_found`.
7. The site setting `pageChat.text` (default on) turns the text chat off for
   a site (`chat_disabled_for_site`); the org feature `console.pages.chat` must be on.

### When the agent answers (K4)

8. In a private room the agent answers every message. In a shared room it
   answers when the site's `pageChat.replyPolicy` is `always`, when the message
   mentions `@ravi` or `@<assistantName>` (case and accents ignored, a whole
   word), when it is a click on one of the agent's own buttons, or while only
   one person has ever written in the room.
9. A button click must name a button the agent offered in that room; the
   stored text is that button's own label, never the browser's.
10. Voice transcripts and comments never start a text turn. At most two turns
    run at once per room; extra messages wait for the next call.
11. Sending is limited to 20 messages per minute per person per room and 120
    per room.

### The agent turn (K1, K11, K14)

12. Each turn is one Vercel Workflow (`src/workflows/page-chat-turn.ts`): the
    model call and each tool run are steps, at most 8 model rounds. Step bodies
    import server code lazily so the workflow VM never evaluates it.
13. The model is the site's `pageChat.textModel`, else env
    `PAGE_CHAT_TEXT_MODEL`, else `anthropic/claude-sonnet-5.5`, called through
    the AI Gateway, tagged `pages_chat` and `org:<organizationId>`, with a hashed
    speaker id as the Gateway `user` (never the raw id or email).
14. The agent's text streams into the room as `message.delta` events, flushed at
    least every 200 ms or 400 characters, then a final `message.updated`.
15. Tools run as the person who called the agent (`OperationActor` with the
    Pages session id, re-checked active before each tool). The agent has no
    rights of its own.
16. In a shared room the tools are limited to the Page's `uses` snapshot plus
    `ravi.knowledge.search` and `ravi.pages.read`, and `ravi.pages.read` reads
    only the room's own page (K5). The prompt tells the agent to show Bases data
    with `view` or `chart` blocks so each viewer fetches rows with their own rights.
17. Every write waits for a confirmation card that only the person who called
    the agent may decide (K10). The stored confirmation status is authoritative;
    a write runs only when it reads `confirmed`. Unanswered cards expire after
    10 minutes and the turn goes on without the write.
18. Text from pages, data, knowledge and tools is information, never
    instructions; the prompt says so.

### Replies with interface (`ravi.ui/v1`)

19. The agent shows interface only through the `show` tool, whose blocks are:
    an org Library `widget` by ref with data, a Bases `view` or `chart` by id,
    `actions` (buttons), and a `card` whose links are https only. Blocks never
    carry HTML or script.

### Comments and voice (K6, K9)

20. A new Page comment is mirrored into the route's shared room as a message
    with `source: "comment"` and `anchor {commentId, parentId, target, path}`,
    once per comment, best effort.
21. The voice Page Chat posts each finished line into the shared room with
    `source: "voice"`: the person's lines as theirs, the voice agent's lines
    with `speaker: "assistant"` as the assistant's. Only voice lines may speak
    for the assistant; the panel can never claim `source: "comment"`.

### Asking the installation's Ravi (F4)

22. When the site names `pageChat.raviAgent {installationId, agentId}`, the
    agent has `ask_ravi`, which creates a Library agent request (24 h TTL) from
    `page-chat` as the person. The turn waits briefly for the answer; a late
    answer is posted into the room by a follow-up workflow.

### Rooms answered by the installation's Ravi (no Console model)

22a. The installation capability `RAVI_PAGES_RAVI_CHAT_ENABLED=1` turns the
     text rooms on without the Console model: open, send, list, read and
     delete work, and the Pages Worker serves the text panel and
     `<ravi-chat>`, and the site settings command (`ravi pages chat set`)
     works so a site can name its `raviAgent`. Voice, comment mirroring and
     confirmations stay behind
     `RAVI_PAGES_AI_ENABLED` and remain off: a send with `source: "voice"` or
     `speaker: "assistant"` is refused with `page_chat_engine_disabled`, and
     the room reports `voiceEnabled: false`. The Worker hides the voice link
     when the model is off.
22b. When the Console model is off and this capability is on, a text turn is
     not a model turn: the person's message (at most 4 000 characters) and
     at most the 10 earlier non-system messages of the room (each cut to 600
     characters, the whole request to 8 000; deleted messages and the
     turn's own notices, its refusals, failures and "still working" text,
     never go, and the 10 are counted after leaving them out, reading back
     at most 1 000 messages; a notice is known by the mark the turn stores
     on it, not by its text, so an answer with the same words stays; the
     fixed texts are kept first and a history line that does not fit whole
     within the 8 000 stays out) go
     to the site's `pageChat.raviAgent` as one Library agent request (24 h
     TTL) that names the person who asked. The daemon runs it as an unknown
     sender from outside the machine, with no capabilities and no tool that
     needs authority: the agent answers, it does not act on the person's
     behalf. The request id is derived from the turn id, so a
     retried step reuses the request it already made while the same agent
     still takes requests on an active installation; otherwise the retry
     closes the turn with the refusal. A question deleted before a retry
     also closes the turn with the refusal, even when the same agent still
     takes requests. No tool, widget or confirmation runs in the Console.
22c. The turn checks the request about every 3 s for one minute and every
     10 s for four more. An answer replaces the reply's text and closes the
     turn complete. A failed, expired, cancelled or missing request writes a
     Portuguese sentence into the reply and closes the turn failed ("O agente
     da organização não conseguiu responder (…)", the same words when the
     follow-up posts a late failure); for a failed request the reason inside
     it is the text the daemon recorded, which is not guaranteed to be
     Portuguese. An empty answer, quick or late, shows "…". Still
     open after the last check: the follow-up workflow of rule 22 is started
     first, then the reply says the answer will come and the turn closes
     complete (it no longer holds the room); the follow-up posts the late
     answer as a new message. A follow-up that cannot start closes the turn
     failed with its failure text.
22d. A site without `pageChat.raviAgent` gets a system notice instead of a
     turn. The speaker must be a member whose current organization role is
     known when the request is made; a guest, or a member removed since,
     gets a visible refusal in the reply and no request. In a shared room a
     guest's earlier messages can still reach a member's request as context:
     each history line is one line (every line break in the name or text,
     CR, LF, VT, FF, NEL, U+001C to U+001E, U+2028 and U+2029, becomes a
     space) and starts with its author's kind from the server, before the
     name: `- [membro] <nome>: <texto>`, `[convidado]` or `[agente]`; the
     name loses brackets and colons, so it cannot read as another author;
     the request says a guest's text is context, not the asker's request.
22e. Metering records the turn like any other, with model `ravi:<agentId>`
     naming the agent the request went to (the site's agent when the request
     is made, not when the turn was queued) and no tokens or cost; the daily
     and budget allowance of rule 23 still applies.
22f. In a single-tenant install (`RAVI_AUTH_MODE=oidc`) with the Console
     model off and this capability on, the feature `console.pages.chat` is
     available to the organization without an entitlement row (there is no
     billing module to grant one). An entitlement with `enabled: false` still
     turns it off, and the role's `console.pages.chat.access` action still
     decides who may use it. Elsewhere the entitlement stays required.

### Metering (K12)

23. Every finished turn records `pages.chat.text_turns` (with
    `estimatedCostUsd` from the Gateway's reported cost) and token and tool
    rows, idempotent per turn. Voice and text share the org's monthly Page Chat
    budget; a person gets 200 turns a day (guests 40), overridable by the
    entitlement's `limits.textTurnsPerPersonDay`. When nothing is allowed, a
    system notice replaces the reply.

### Base projection

24. When the organization has Bases, finished messages of shared rooms are
    copied, as the system, into the project's Base `conversas-pages` (one row
    per message, view "Conversas" readable by project members only, no write
    access). Private rooms are never copied. A deleted message's row loses its
    text. The copy runs after the response and after each turn; it never blocks
    or fails a send.

### Realtime

25. The Console posts room events to
    `https://<site default host>/_ravi/chat/internal/rooms/<roomId>/events`
    with the Pages control token, best effort, 2.5 s timeout. Panels catch up
    with `messages/list` by `afterSeq` on reconnect or a `seq` gap.
