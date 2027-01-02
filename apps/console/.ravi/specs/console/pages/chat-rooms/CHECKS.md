---
id: console/pages/chat-rooms
mode: checks
---

# Checks

- Opening twice returns the same shared room; private rooms differ per person.
- A guest without a grant, no session, or a site with `pageChat.text: false` is refused with its own code.
- Another person cannot list a private room (`chat_room_not_found`).
- In a shared room the agent answers the only writer, then only a mention, a button click or `replyPolicy: always`.
- `@ravi` inside an email address or a longer word is not a mention; accents and case are ignored.
- A repeated `clientMessageId` creates one message and one turn.
- A click on a button the agent did not offer is `payload_invalid`; a click is stored with the agent's label.
- Voice lines and comments start no turn; `speaker: "assistant"` is refused unless `source: "voice"`; the panel cannot send `source: "comment"`.
- A comment is mirrored once into the shared room with its anchor; a site without text chat mirrors nothing.
- A write tool call produces a pending confirmation and runs only after the stored status is `confirmed` by the person who called the agent.
- A turn records one `pages.chat.text_turns` row with the cost, and token rows only when non-zero; idempotency keys are unique per turn.
- The org budget (shared with voice) and the person's daily cap each stop new turns with a system notice.
- The Base projection stops at a streaming reply, copies each message once, blanks deleted messages, and skips private rooms and orgs without Bases.
- Only `RAVI_PAGES_RAVI_CHAT_ENABLED=1` turns the Ravi-answered rooms on, and it never turns the Console model on; with it on, the site settings command passes the gate, and a single-tenant install has `console.pages.chat` without an entitlement unless one says no (`engine.test.ts`, "text rooms answered by the installation's Ravi"; Worker: `ai-policy.test.ts`, "the Ravi chat serves text rooms without the voice engine").
- With the Console model off and the Ravi chat on, a message starts a turn with model `ravi:<agentId>`; a site without `pageChat.raviAgent` gets a system notice and no turn; with both off, opening a room is `page_chat_engine_disabled` (`service.test.ts`, "Page chat rooms answered by the installation's Ravi").
- A Ravi-answered turn sends one Library request with the question and earlier messages and calls no model; the answer replaces the reply; a failed request writes its reason; a slow one says the answer will come; a removed member or a closed agent gets a visible refusal and no request (`turn.test.ts`, "Page chat turn answered by the installation's Ravi").
- The slow case writes the "still working" text only after the follow-up has started (`markRaviTurnPending`); a retried ask sends the same request id, derived from the turn; a deleted message is never in the forwarded history; a question deleted before a retry closes the turn with the refusal and sends nothing; the usage row names the agent the request went to when the site changed agent before the first ask; each history line starts with its author's kind from the server (`[membro]`, `[convidado]`, `[agente]`) and a guest's line breaks or name cannot forge a member's line; the history skips the turn's own notices by their stored mark (an answer with the same words stays), a late multi-line failure never goes back to the agent, every history line is whole within the 8 000 limit, no line break of any kind survives in a line, and 60 deleted messages do not crowd out the 10 slots; a late answer is projected into the Base after it is posted, an empty late answer shows "…" and a late failure uses the same sentence as a quick one (`turn.test.ts`, same block). A guest on a route marked for page viewers, with only the Ravi chat on, gets the text dock behind the floating button and no voice link, head shim or same-origin framing (Worker: `index.test.ts`, "a guest gets the text panel when only the installation's Ravi answers"). With the Console model off, voice and assistant sends are `page_chat_engine_disabled` and the room reports `voiceEnabled: false` (`service.test.ts`, "with the Console model off, voice lines are refused and the panel offers no call").
- A standalone with Pages made before `RAVI_PAGES_RAVI_CHAT_ENABLED` upgrades without it and keeps the chat off (`deploy/standalone/test_prepare.py`, `test_a_pages_installation_from_before_the_ravi_chat_upgrades`).
