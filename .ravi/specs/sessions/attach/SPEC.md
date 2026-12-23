---
id: sessions/attach
title: Session Attach
kind: capability
domain: sessions
capabilities:
  - attach
  - multi-surface-reply
tags:
  - sessions
  - chats
  - routing
applies_to:
  - src/router/sessions.ts
  - src/router/router-db.ts
  - src/runtime/delivery-queue.ts
  - src/runtime/session-dispatcher.ts
  - src/runtime/session-output-target.ts
  - src/runtime/session-surface-hint.ts
  - src/runtime/runtime-request-builder.ts
  - src/cli/commands/sessions.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Session Attach

## Intent

One session may participate in multiple chats while keeping one shared history.
Each inbound turn replies to the chat or thread that produced it.

## Model

A `session_chat_subscription` attaches one canonical chat to one session.

- One session MAY have many active subscriptions across channels.
- One canonical chat MUST belong to at most one active session.
- One active subscription MAY be selected as the session's default output.
- A thread is a distinct reply surface from its parent chat and from other
  threads.

Routes and attachments solve different problems:

- a route selects the agent/session that receives inbound traffic;
- an attachment records that the chat participates in that session.

When an active subscription and the matched route disagree on an inbound
(the native Slack service and the Omni consumer alike; both take the decision
from `src/channels/subscription-precedence.ts`):

- Routing MUST NOT pair one agent with another agent's session. A route that
  forces a session owned by a different agent than the resolved agent is a
  terminal routing error: logged with the agent and session keys, settled,
  and not retried.
- An automatic subscription (`attachedByType: system`) loses to a route that
  forces a session. The chat is rebound to the route's session. The route
  wins only when the chat can be attached to the session the commit lands in:
  the forced session, or the route's own key while the forced name does not
  exist yet (the commit then renames that session). A landing session on
  another instance than the chat's is refused by attach, and releasing first
  would leave the chat with no subscription, so the subscription keeps the
  chat and the route's forced session is dropped for it.
- An explicit attach (`user` or `agent`) keeps the chat on the attached
  session and agent; the route's forced session is ignored for that chat.
  The match handed to the commit MUST NOT force a session other than the
  attached one: the commit renames the session it lands in to the route's
  forced name, so a forced name left on a rerouted match renames the attached
  session (and a forced session that already exists redirects the chat away
  from it).
- A thread reply follows the subscription too: the route's forced session
  never pulls it away, even when a DM's session key does not carry the thread
  and agrees with the attach. When the subscription is the forced session
  itself, the thread is forked under it.
- `instances routes add`, `routes set <pattern> agent|session` and
  `instances pending approve` MUST release automatic subscriptions of the
  chats the pattern matches, including Slack channels matched by
  `group:<id>`.

## Reply Resolution

For every physical provider turn, the runtime MUST bind one immutable reply
surface when the turn starts.

1. An inbound turn replies to its attached source chat or thread.
2. A turn with no inbound source replies to the default output attachment.
3. An inbound source that is not attached MUST fail closed. It MUST NOT fall
   back to the default output.
4. A source-less turn with no default output MUST fail closed for *chat*
   delivery. It MUST NOT invent a chat `.response` sink.

An isolated cron with an explicit reply session is a proactive turn. It may
reply only to that same agent's selected output pinned at admission and
revalidated at turn preparation under the cron contract. This never attaches
the worker to a chat or permits fallback to a previous worker destination.
Inbound synchronization selecting the active output again MUST preserve its
selection time. A new selection after clearing, switching away or detaching
MUST advance it even if the same subscription row is reused within one
millisecond. Neither the chat ID nor the row ID alone identifies a selection.

CLI-only `sessions send` (no `--channel`/`--to`, no inbound chat, and no
output attachment) uses the CLI transcript as its output. The waiting CLI is the
destination. After `turn.complete`, `sessions send -w` MUST return this
turn's assistant transcript row (persist may lag). Missing chat delivery
is not empty success when that transcript exists.

CLI-only `sessions send` with `_cliDestination` (waiting CLI, no inbound
chat) remains a **session destination**. Leftover `lastChannel` / `lastTo`
MUST NOT be copied into `prompt.source` / `currentSource`. Chat emit MUST
fail closed for that CLI-only shape.

A session-relay continue without `_cliDestination` (operator/system
`sessions send` into an already-attached chat session) MUST rebind the
existing primary/default output attachment so replies reach that chat.
The CLI MUST NOT set `_cliDestination` when an output attachment exists.
Runtime presence MUST follow the bound reply target when there is no inbound
source, without fabricating inbound provenance. Suppressed chat output MUST
NOT expose a reply target for presence.
Leftover `lastChannel` / `lastTo` still MUST NOT become a fake inbound
source. Channel aliases (`whatsapp` / `whatsapp-baileys`) and WhatsApp
group chat-id forms (`group:<id>`, `<id>@g.us`, internal `chat_*`) MUST
match as one identity when stripping leftover lastChannel and when
binding an inbound source to its subscription. An inbound source that
is not attached still MUST fail closed.

A generator successor turn that loses `currentSource` (leftover lastChannel,
form mismatch, or source-less continue) MUST keep the previous bound chat
when that target is still attached and the new source is empty or the same
chat identity. It MUST NOT keep the previous target for a different
unattached inbound or for a CLI-only `_cliDestination` turn.

Observer sessions (`obs:*` / `_observation`) MUST NOT emit to a chat sink.
Missing chat delivery there is expected, not an unresolved user-chat drop.

Gateway Direct send (`ravi.outbound.deliver` with explicit `channel` /
`account` / `to`) is independent of this resolver. Approval UX may still
reach the attached group while streaming assistant emits fail closed on
`resolveSessionOutputTarget` / `emitResponse` when the per-turn source
does not match a subscription. That is a source/identity miss, not "no
WhatsApp route at all".

The default output is the fallback for source-less continues and for
proactive turns (cron, heartbeat, follow-up). It never overrides a real
attached inbound source.

`unresolved` means the session has no external target. It suppresses external
delivery only; the utterance MUST still be materialized per
`sessions/turn-output`.

## Turn Isolation

A provider session has one ordered transcript, so its turns MUST remain
serialized.

- Messages from different reply surfaces MUST NOT share one physical turn.
- A message from another surface MUST NOT steer or interrupt the active turn.
- It remains queued in FIFO order and starts after the active turn completes.
- Messages from the same surface MAY be coalesced or steered when their normal
  delivery-barrier and authority rules allow it.
- Provider-neutral channel turn envelopes remain isolated one per physical
  turn.
- `currentSource` MUST only be assigned at physical turn start. Queueing,
  waking, or steering MUST NOT replace it.
- The external reply target MUST be resolved once at physical turn start.
  Subscription changes during the turn MUST NOT redirect that turn.

## Prompt Contract

Every new logical turn has two payloads:

- **runtime prompt** — what the provider/model sees
- **persisted user row** — what `sessions read`, chat display, and transcript
  show

The dispatcher adds exactly one short English instruction to the
**runtime** prompt:

```text
[session surface] This turn came from a Slack chat. A normal reply returns there.
```

For a thread, it says `Slack thread`. For a CLI-only operator turn, it says
that a normal reply returns to the waiting CLI. For HTTP / app session-relay
send with no inbound chat, it says that a normal reply stays on this
session. For other source-less turns (cron, heartbeat, follow-up), it says
that the session default will be used when one is available.

The instruction MUST NOT include session names, chat ids, subscription lists,
roles, database fields, or routing commands. It is added centrally so every
channel uses the same contract, and it MUST remain idempotent across durable
replay.

Inbound WhatsApp/Slack may keep the instruction on the persisted user prompt
when the channel already shows the original message separately.

Operator CLI-only and HTTP/user `sessions.send` MUST persist the raw user
text. Honor `--raw`. Do not glue `[session surface]`, `waiting CLI`, or
`no inbound chat` into that `user.text`. Put the header on launch-prompt
metadata (`_sessionSurfaceHintText` / `_runtimePrompt`) and inject it into
the model prompt. Leftover `lastChannel` on a session-relay send is not an
inbound chat turn.

`[from:]` is only `callerSessionKey` inside `[System] Inform:`.
`SessionsSendInput` has no `from` field. App identity is `context issue`.
`sessions.set-display` is a session label, not a sender.

## CLI

```bash
ravi sessions attach <session> --chat <chat-id> [--reason "..."]
ravi sessions detach <session> --chat <chat-id>
ravi sessions subscriptions <session>
ravi sessions send <session> "<prompt>" -w --json
```

Operator CLI-only `sessions send` (no channel) sends the raw user text.
`[System] Inform:` remains for agent-to-agent / in-context sends. `--raw`
is the escape hatch. Chat-attached `-w` still means delivered.

- `attach` adds/reactivates the subscription and selects it as the default
  output.
- `attach` resolves `--chat` against existing canonical chats first. A Slack
  channel id (`C…`/`G…`, or `group:<id>`) with no canonical chat yet MAY be
  seeded when exactly one exact `group:<id>` route names it on a Slack
  account. The seeded chat MUST use the identity the Slack inbound upserts
  (`channel=slack`, canonical instance of the route account, platform chat id,
  `chatType=group`) so the first message lands on it. Glob routes, DMs, other
  providers, and routes on several Slack accounts MUST NOT seed; attach then
  fails `Chat not found`.
- `detach` removes the subscription and clears it as default.
- `subscriptions` lists active chats and the default marker.
- `--json` attach/detach MUST report the final state: session identity/name,
  requested chat id, whether that chat is attached, whether it is the default
  output, remaining active subscriptions (chat id, role, default output,
  detached flag), and explicit `legacy.status` of `none` for
  `session_chat_bindings`. Human output MUST summarize the same state.

There is no speech mode. `mute`, `unmute`, and `focus` are not part of this
capability.

`@@SILENT@@` suppresses only the current response. It does not modify session
wiring.

## Persistence

- `session_chat_subscriptions` is the sole source of truth for attach, detach,
  inbound chat participation, and default output.
- One chat belongs to at most one active session. One session MAY have many
  active chats. At most one active output exists per session.
- `detach` removes the active association and clears default output for that
  chat. It MUST NOT delete the session or its history. Repeated detach is
  idempotent.
- Resetting provider continuity MUST preserve chat subscriptions.
- Deleting a session MUST cascade to its subscriptions.
- Existing databases may retain obsolete speech columns; runtime and CLI code
  MUST ignore them. New schemas do not create them.
- Legacy `session_chat_bindings` MUST NOT be created, read, or written at
  runtime. Compatibility migration converts leftover useful rows into
  subscriptions once, then drops the table. Migration MUST be idempotent and
  MUST NOT resurrect an intentionally detached pair or insert a second active
  output for a session.

## Validation

```bash
bun test src/router/session-attach.test.ts src/runtime/session-output-target.test.ts
bun test src/runtime/delivery-queue.test.ts src/runtime/session-dispatcher.test.ts
bun test src/runtime/session-surface-hint.test.ts src/omni/consumer-context.test.ts
bun test src/cli/commands/sessions.test.ts
bun test src/channels/slack/socket-mode.test.ts src/channels/slack/thread-lifecycle.test.ts
```

Regression coverage MUST include:

- detach with another output selected in the same session;
- detach with no competing output, with no resurrection after repeated DB
  initialization;
- repeated detach remaining idempotent;
- one-time binding migration being idempotent and never violating the unique
  output index;
- preservation of unrelated chats and session history;
- inbound consumer creating/using subscriptions only, never legacy bindings;
- CLI attach/detach JSON and human output exposing final attached/default
  state and reporting no legacy binding;
- Slack active, WhatsApp queued, then one reply to each source in order;
- two Slack threads remaining separate;
- source-less output using the default attachment;
- session-relay / HTTP operator send not emitting to leftover lastChannel
  or the default output, while persist/read still has the assistant row;
- inbound WhatsApp/Slack still emitting to the source chat;
- an unattached inbound source failing closed;
- replay adding the surface instruction only once;
- operator CLI-only and HTTP `sessions.send` persisting raw user text
  while the runtime prompt still carries the surface header;
- inbound WhatsApp/Slack still receiving the surface instruction.

## Failure Modes

- Printing the attach/detach/subscriptions payload without returning it, so a gateway turn reads `{}`.
- Mutating `currentSource` when a later message arrives.
- Resolving subscriptions again when a response is emitted.
- Combining messages from different chats before provider delivery.
- Letting a different surface use native steer or host interruption.
- Sending an inbound turn to the default output.
- Implementing the surface instruction in one channel adapter instead of the
  central dispatcher.
- Gluing the surface header into an operator `user.text` row, or omitting
  it from the model-facing runtime prompt.
