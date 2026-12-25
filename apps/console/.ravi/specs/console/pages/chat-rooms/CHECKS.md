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
