---
id: channels/slack/commands
title: Slack Slash Commands
kind: feature
domain: channels
capability: slack
feature: commands
capabilities:
  - slack
  - permissions
tags:
  - slack
  - slash-commands
  - control
  - authority
applies_to:
  - src/channels/slack/slash-commands.ts
  - src/channels/slack/slash-command-handler.ts
  - src/channels/slack/slash-command-render.ts
  - src/channels/slack/thread-controls.ts
  - src/channels/slack/thread-shortcuts.ts
  - src/channels/slack/private-card.ts
  - src/channels/slack/envelope-dedupe.ts
  - src/channels/slack/thread-card.ts
  - src/chat-commands/engine.ts
  - src/chat-commands/parse.ts
  - src/channels/slack/socket-mode.ts
  - src/channels/slack/interactions.ts
  - src/cli/command-access.ts
  - src/permissions/provider-types.ts
  - src/daemon.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Slack Slash Commands

## Intent

A Slack app MUST offer one slash command (`/ravi` by default) with two classes of
use, told apart by the first word after the command name.

A **control** (`help`, `status`, `threads`, `close`, `stop`, `clone`) controls
Ravi from the chat where it is typed: who answers there, what is running, which
threads are open, and a way to close threads and stop a turn. A control MUST NOT
open an agent turn, MUST NOT spend model tokens and MUST NOT be an agent prompt.

An **invocation of a Ravi Command of the agent** (`/ravi <name> [text]`, where
`<name>` is not a control word) is the person writing `#<name> [text]` as a
message in the same chat, and nothing more (spec `commands`). It opens an agent
turn, as that message would, and only when `<name>` is a command of the agent
that answers in the chat.

Both act with the authority of the person who typed them, never with the
authority of an agent. A control word MUST always be a control: a command of an
agent with the same name MUST NOT be reachable through `/ravi`, and a control
added later takes the name over without notice, so a command that must stay
reachable here is not named like a control.

## Commands

The words are English. Each command is typed after the command name (`/ravi
status`). A word that is neither a control nor a possible command name, an empty
text and `help` all show the help. A word that could be a command name is not
answered "unknown" until the agent that answers in the chat has been asked (see
"Invocation of a command of the agent").

| Command | What it does | The person needs |
|---|---|---|
| `help` | lists the commands, under the name the command was typed with | nothing |
| `status [thread]` | which agent and session answer in this chat, the model, whether a turn is running and for how long, how many threads are open; with a thread (named as `close` names it), that thread's own state: whether it is closed or working, how long since its last activity, what waits on someone | access to the session |
| `threads` | open threads of the session: name, title, time since the last activity, state (the newest 12, under an exact count) | access to the session |
| `close <thread>` | closes one thread, named as `threads` shows it (also by request id or Slack `thread_ts`) | to modify the session and to hold the capability of `sessions close-thread` |
| `close idle [Nh]` | closes the threads with no activity for more than N hours (default 12, 1 to 720), at most 25 per call | the same as `close` |
| `<command> [text]` | runs the Ravi Command `<command>` of the agent that answers in this chat, as the message `#<command> [text]` would | to be admitted in this chat, as for a message |
| `stop [thread]` | interrupts the turn running in the session of this chat or, with a thread (named as `close` names it), in that thread's own session; the queue goes on | to modify the session and to hold the capability of `sessions runtime interrupt` |

`close idle` MUST consider every open thread of the session, with no page
ceiling, and `status` MUST count them all. It MUST decide idleness from the
runtime's own records, read right before each close and not from a listing read
earlier: the latest of the lifecycle update, the child session's update, its
turn attempts (start, heartbeat, completion) and the health sample MUST be older
than the cutoff, and no turn MUST be running and no prompt queued for it. The
health label is a sample taken every so often, and the lifecycle date does not
move when a parent sends new instructions, so neither alone decides. It MUST
skip a thread with an open question, an undelivered answer or a return still
pending to the channel session, MUST say how many it skipped for recent activity
or work in progress, and MUST tell how many remain when it stopped at the
limit. `close` MUST show why a
thread did not close: the active triggers that hold it (`THREAD_TRIGGERS_PENDING`,
with their ids and the `ravi triggers set <id> replySession <channel-session>`
way out), an open question (`THREAD_DECISIONS_PENDING`), a pending return
(`THREAD_PARENT_RETURN_PENDING`), or the code of any other refusal.

The commands act on the session of the DM or channel they are typed in, and name
a thread by
argument (`status <thread>`, `close <thread>`, `stop <thread>`). Closing and
stopping a thread are these typed commands and nothing else: the card of a thread
carries no Fechar or Parar button, and the "..." menu of a message carries no close
or stop shortcut. They were taken out because nobody used them, and each was a
second way to the same command.

The "..." menu of any message in a thread carries one **message shortcut**, when the
operator creates it in the app (`ravi_status_thread`): the status of the thread,
answered at once and privately.

## Invariants

### Runner (Socket Mode)

- A `slash_commands` envelope MUST be acked first, inside Slack's 3 seconds.
  Help, usage and an unknown word are static: the ack MUST carry their ephemeral
  message when Slack accepts a payload in the ack (`accepts_response_payload`),
  and every other command MUST get an empty ack.
- The envelope MUST NOT enter the durable Slack inbox. A control MUST NOT reach
  routing and MUST NOT publish a session prompt; an invocation of a command of
  the agent MAY, only by the path "Invocation of a command of the agent" gives. A restart MUST NOT replay a command.
- A repeated `envelope_id` MUST NOT be published twice, and MUST NOT open a second
  turn: a command is named by its envelope (or, lacking one, its `trigger_id`; with
  neither it does not run), so a repeat after the in-memory window or a restart
  meets the same ingress key as the first.
- Socket Mode has no request signature: the event arrives on a WebSocket
  authenticated by the app token. The runner MUST instead verify, after the ack,
  that the command's `team_id` is the workspace of this instance's own bot
  (`auth.test`), failing closed when that cannot be read; that its `api_app_id`
  is the app this connection first named; and it MUST take the instance from the
  runner, never from the payload. A command that fails is dropped with a log
  line and nothing is published.
- Only the fields in `SlackCommandPayload` are read. `token`, `user_name`,
  `team_domain` and the rest MUST NOT be read, published or logged.
- The `response_url` MUST be stored behind an id and only that id published. A
  command with no usable `response_url` and no static answer MUST NOT run:
  nobody could be told what happened.
- A shortcut (`message_action`, `shortcut`) whose response handle is of a shape
  Ravi does not trust MUST be published without the handle, with a log line naming
  only the host and the first path segment, and saying whether the shape is one
  Slack does not issue or the handle could not be stored: a shortcut answers with a private
  card and does not need it. Any other interaction whose handle is not trusted MUST
  still be refused.
- The event is `ravi.inbound.command` with `provider`, `source`, `accountId`,
  `routeAccountId`, `instanceId`, `envelopeId`, `apiAppId`, `teamId`,
  `enterpriseId`, `channelId`, `userId`, `command`, `text`, `triggerId`,
  `responseUrlId`, `ackedWithHelp` and `receivedAt`. It MUST NOT carry the token
  or the `response_url`.

### Invocation of a command of the agent

- The first word after the command name decides the class, using the grammar of the
  controls (`src/chat-commands/parse.ts`). A control word, with any case or accent
  the grammar folds, is a control and never an invocation. Any other word that is a
  valid command name (spec `commands`) is a candidate; one that is not is "unknown"
  as before.
- A candidate MUST get an empty ack, inside the 3 seconds, before the registry is
  read. It MUST NOT be answered "unknown" before the agent was asked.
- The runner MUST then verify the origin as for a control, and MUST hand the
  command to the intake of a message: a message of the person Slack says typed it,
  in the chat it was typed in, whose text is `#<name> [text]`, with no thread
  (Slack gives a slash command none). Route, owner guard, policy, contact and the
  permission ceiling are the message's, and the turn is the person's, never the
  agent's. The command MUST NOT be published for the daemon.
- The agent that answers is the route's, the way a message resolves it. Whether
  `<name>` is a command of that agent MUST be read before the session is committed
  and before anything is stored: a name that is not one, a disabled one and an
  ambiguous one MUST open no turn and MUST be said, privately, to the person.
- Anything that does not become a turn MUST be said only to the person who typed
  it, on the response URL, and MUST NOT reach the chat, the agent or its session.
  A chat the person is not admitted in MUST get one neutral sentence that names
  nothing of the route, the agent or its commands; a command's name and what it
  does MUST be said only to a person the route admitted.
- What follows the name MUST NOT be cut. Up to 500 characters (`SLACK_COMMAND_MAX_TEXT_LENGTH`)
  it is the command's argument as typed; past that nothing runs and the person is
  told, in the ack when Slack takes one and on the response URL otherwise.
- The turn carries the command's metadata (`commands`) and the trace event
  `command.invoked`, as the message would. It has no `sourceMessageId`: no Slack
  message exists to react to or anchor a status on.
- A message typed with `#<name>` is expanded by the same shared step
  (`src/commands/inbound.ts`) after the route and the sender are resolved and before
  the channel adds its header. A message of a bot or of an agent is never an
  invocation. A command that fails to render (disabled, ambiguous, a bad name) is
  said in the chat, as on WhatsApp.

### Daemon: the engine and this adapter

The commands are the channel-free engine's (spec `permissions/chat-commands`,
`src/chat-commands/`): the grammar, the freshness window, the authority, the
operations and the audit are the same for every channel and MUST NOT be written
again here. This adapter (`slash-command-handler.ts`) provides only what is
Slack's: it reads the `ravi.inbound.command` event, says which contact the Slack
user is, resolves the chat to a session, owns the Slack threads (lifecycle
store, closing), and says each result in Slack's words and mrkdwn
(`slash-command-render.ts`) through the stored `response_url`. The engine hands
it facts (`ChatCommandResult`), never Slack text; the adapter hands the engine
values, never code.

- One consumer per daemon MUST read `ravi.inbound.command` in its own queue group
  (`ravi-slack-commands`), so one daemon answers each command.
- A command MUST run only while fresh: older than 60 seconds, or stamped more
  than 60 seconds in the future, it MUST NOT run, and the person MUST be told it
  was not run.
- The Slack user MUST resolve to a contact exactly as an approval click does
  (the instance's aliases, then the empty legacy scope). A user with no contact
  MUST get a private refusal and MUST NOT run anything. Static answers
  (`help`, usage) need no contact.
- The chat MUST resolve to the session an agent answers in the way an inbound
  message there would, without creating anything: the route for the chat (a DM
  by the user's id, a channel by `group:<id>`), then a subscription that
  attaches the chat to another session unless the route forces its own. No route
  MUST say "No agent answers in this chat"; a route whose session does not exist
  yet MUST say which agent would answer and that nobody has spoken there.
- Authority MUST be the contact's own and MUST come from the same permission
  providers the CLI uses: the capabilities the contact's tags and grants
  materialize to. Every check MUST name the contact as subject as well as carry
  its capabilities, so a configured external authority is consulted and can
  refuse what the local grants would allow. Reading (`status`, `threads`) MUST
  require `access` on the session. Changing (`close`, `close idle`, `stop`) MUST require `modify` on the
  session AND the capability the CLI asks for the operation it calls
  (`sessions close-thread`, `sessions runtime interrupt`), read from the access
  metadata the CLI declares for that operation so it cannot drift. When that
  metadata cannot be read the command MUST be refused.
- The command-level check MUST run as `source: "channel-command"` with the contact
  as subject: no ambient runtime context, no agent ceiling and no local
  operator authority may stand in for it. Without a contact it MUST be denied.
  The source names no channel: the command authority and the permission provider
  contract (`command-access.ts`, `provider-types.ts`) MUST NOT mention any
  channel, and a Slack-specific rule lives in this adapter, never in the core.
- `stop` MUST ask the runtime on `ravi.session.runtime.control` with
  `turn.interrupt`, the request `ravi sessions runtime interrupt` makes. It MUST
  say "nothing running" when there is no active turn, and MUST NOT claim a stop
  it could not confirm (a timeout or an unreachable runtime is said as such).

### Answers

- Every answer MUST be ephemeral, posted through the stored `response_url`.
  A `response_url` handle MUST be posted to at most five times (Slack's limit),
  the sixth refused before any request. The use MUST be taken in one statement
  that also checks the limit, before the request, so two callers cannot take the
  last one. It MUST be given back when Slack answers and refuses, and MUST stay
  spent when the request fails without an answer. A handle MUST be accepted only
  over https with no port and no credentials, and only in these two shapes:
  `hooks.slack.com` under `/actions/`, `/app-actions/` (a message shortcut's, the
  shape Slack's shortcut payload reference shows) or `/commands/`, or one
  `<workspace>.slack.com` label under `/commands/` alone. Slack's Socket Mode
  example for a slash command shows `https://<workspace>.slack.com/commands/...`
  and its HTTP example `https://hooks.slack.com/commands/...`; nothing shows an
  interaction handle on the workspace host, so it MUST NOT be accepted there. A
  post MUST have a deadline.
- An unexpected failure MUST be answered with a retry message and MUST NOT
  expose the error text.

### Retired thread controls

- The card of a thread MUST NOT carry a Fechar or a Parar button, in any state, and
  the card builder MUST NOT take a `controls` option. Closing and stopping MUST be
  reachable only as the typed commands `close <thread>` and `stop <thread>`; the
  message shortcuts `ravi_close_thread` and `ravi_stop_thread` and the confirmation
  cards they sent MUST NOT exist.
- Slack keeps what it already posted: a card that still shows a button, a shortcut
  still registered in the Slack app and a confirmation card left on screen can be
  tapped. A consumer in its own queue group (`ravi-slack-thread-controls`) MUST answer
  a tap on one of the retired ids (`ravi_thread_close`, `ravi_thread_stop`,
  `ravi_confirm_close_thread`, `ravi_confirm_stop_thread`, `ravi_cancel_thread_action`,
  and the callbacks `ravi_close_thread` and `ravi_stop_thread`) with ONE private
  answer that names the typed command and says nothing was done, through the tap's
  `response_url` with `replace_original: false` (on a button's `response_url` Slack
  replaces the message the button is on when the field is missing); a retired shortcut
  is answered first by a private card in the thread. It MUST NOT run
  any command, close or interrupt anything, or read the thread. A tap with no
  `response_url` handle MUST be dropped, except a retired shortcut, which is still answered by
  its private card in the thread (the response handle posts at channel level, where a person looking
  at a thread does not see it, so it is only the way out when the card could not be sent); with
  neither, nothing is sent. A tap Slack delivers twice (same envelope
  id) MUST be answered once. No other interaction MUST be touched. This consumer
  only guides: it can be deleted once no card of the old kind remains in a chat.

### Message shortcuts

- The shortcut is a `message_action` interaction the runner publishes on
  `ravi.inbound.interaction`, carrying the `callback_id` the app declares for it
  (`callbackId`) and nothing of the message's own text. A consumer in its own queue
  group (`ravi-slack-thread-shortcuts`) MUST read only `ravi_status_thread`; no other
  interaction MUST be touched. A tap with no arrival time, or whose thread is not a
  Slack timestamp, MUST NOT run.
- The thread MUST be the root of the thread the message is in (`thread_ts`, or
  the message's own `ts` when it starts one), looked up among the threads of the
  session the chat resolves to and opened in the chat it was used in: a shortcut
  MUST NOT name a thread of another chat's session, nor another channel's thread
  of the same session with the same root `ts`. The person MUST be the Slack user id of the payload, resolved
  to a contact; nothing typed or written in the message is read.
- `status` MUST run the engine command `status <ts>`, with the same authority, freshness
  window and audit as a typed command.
- Every answer MUST be private to the person and in the thread: an ephemeral
  card where they are (`ravi.outbound.deliver` with `privateTo` and `threadId`,
  the path approval cards use), or their DM with the app when Slack refuses that.
  A shortcut's own `response_url` posts at channel level, where a person looking
  at a thread does not see it, so it MUST be used only when the card could not be
  sent.
- The audit row MUST record `surface: "shortcut"`. A tap Slack delivers twice
  (same envelope id) MUST be answered once.

### Audit

- Every command that reaches the daemon, including the refused and the static,
  MUST publish `ravi.audit.chat_command` (the engine's, one topic for every
  channel) with `channel: "slack"`, the contact, the Slack user as `actorId`, the
  chat as `chatId`, the envelope id as `requestId`, `surface` (`command` or
  `shortcut`), the session, the subcommand,
  the decision (`allowed`, `denied`, `info`, `error`) and a result code. It MUST
  NOT carry the text typed, a thread name, the `response_url` or any token. A
  failed audit publish MUST NOT fail the command. What the runner refuses
  before it publishes (another workspace, an unverified origin, an unreadable
  payload, no response URL with no static answer) is visible only in the runner's
  log.

## Known limits

Recorded limits, the first ones security debt that is not a defect of this
feature alone, with no change planned here:

- The daemon takes `ravi.inbound.command` as published by the runner. The local
  NATS bus has no authentication, so a process on the machine that can publish
  could forge a command with another person's Slack user id. The same limit holds
  for `ravi.inbound.interaction`. It belongs to the bus authentication debt, not
  to this feature.
- The app is pinned by the first command a connection sees (`api_app_id`, trust
  on first use). A Socket Mode connection only receives its own app's envelopes,
  so this is an extra consistency check and `team_id` is the check that counts.
  Comparing with the app id `auth.test` returns, when it does, would close it.
- A click or tap is deduplicated by its envelope id in the memory of the daemon
  process (`envelope-dedupe.ts`, 1000 per consumer). A restart empties it, so a
  tap Slack redelivers across a restart is answered again. What a tap does absorbs
  that (`close` on a closed thread says it was already closed, `stop` with nothing
  running says so), and the freshness window refuses a tap that is too old to run.
- Slack shows an ephemeral message in a thread only when the thread already has
  replies (`chat.postEphemeral` with `thread_ts`). A shortcut picked on the first
  message of a thread nobody has answered yet may get no visible card; the
  `/ravi` command works there.
- `/ravi status <word>` used to ignore the word. It now names a thread.
- A typed command names a thread by any of its names (name, request id, root
  `ts`) among every thread of the session of the chat, so a root `ts` copied from
  another channel of the same session names that channel's thread. Shortcuts and
  the shortcut is tighter: it names the thread by the chat it was used in.
- The chat scope that the shortcut uses (a thread by the channel it was used in and its
  root `ts`) only fits a root-`ts` ref. `close idle` closes by request id, which that
  scope would not find, so it stays unscoped. Today no shortcut runs it (it builds
  `status <ts>`), but the rule that the scope comes from the surface would break
  silently if one ever did.

## Out of scope for this feature

A confirmation modal for the shortcuts, shortcuts that are not on a message of a
thread (global shortcuts), the move to `agent_view`, a read-only mode for guests,
per-person rate limits, and commands that change routes, agents, permissions,
secrets, the daemon or the release.
