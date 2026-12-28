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

- A `slash_commands` envelope with an envelope ID MUST be acknowledged first.
  For a control, help, usage and a word that cannot be a command name are static:
  the ack MUST carry their ephemeral message when Slack accepts a payload in the
  ack (`accepts_response_payload`), and every other control MUST get an empty ack.
  A candidate for a command of the agent MUST always get an empty ack.
- The envelope MUST NOT enter the durable Slack inbox. A control MUST NOT reach
  routing and MUST NOT publish a session prompt; an invocation of a command of
  the agent MAY, only by the path "Invocation of a command of the agent" gives.
  A restart MUST NOT replay a command.
- A repeated `envelope_id` MUST NOT be published twice, and MUST NOT open a second
  turn: a command of the agent is named by its envelope (or, lacking one, its
  `trigger_id`; with neither it does not run), so a repeat after the in-memory
  window or a restart meets the same ingress key as the first. A repeat MUST be
  recognised by that receipt BEFORE anything else of business: before the
  conversation is checked (a Slack that cannot say whether the app is still there, or
  says it left, MUST NOT turn the answer to a command that already opened its turn into
  "it was not sent"), before the agent's registry is read, before anything is traced or
  answered. An accepted repeat is silent. The trace of the command MUST follow the
  durable acceptance (the receipt), not the first publication, and MUST be written once:
  a turn whose publication failed and was retried by the reconciler has its trace, and
  a repeat adds none.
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
  controls (`src/chat-commands/parse.ts`). A slash text is classified from its first 4,000 UTF-16 code units: an oversize text whose first word begins after that cut, or is cut by it, is classified from what was kept (so a word cut by the limit may be read as a shorter word, including a control). A control word, with any case or accent
  the grammar folds, is a control and never an invocation. Any other word that is a
  valid BARE command name (spec `commands`: no `#`, no namespace) is a candidate; one
  that is not (`#status`, `##resumo`, `/resumo`, `ns:resumo`) is no candidate and is
  answered with the help, as an unknown word.
- A candidate MUST get an empty ack at once: before Slack is asked about the
  conversation, before the agent's registry is read and before anything is published.
  It MUST NOT be answered "unknown" before the agent was asked.
- The runner MUST then verify the origin as for a control, and MUST hand the
  command to the intake of a message: a message of the person Slack says typed it,
  in the chat it was typed in, whose text is `#` and what the person typed after the
  command name, character for character. The adapter reads no thread from a slash
  command, so none is named. Route, owner guard, policy, contact and the permission ceiling are
  the message's, and the turn is the person's, never the agent's. The command MUST NOT
  be published for the daemon.
- The runner MUST refuse, before anything else is stored, a conversation the app is
  not in. A slash command is typed in any conversation its person can see, including a
  private channel the bot was never added to and a DM between two other people, and
  none of them is a conversation the operator opened to the bot. Two checks, in order
  and both required: Ravi already knows the conversation (a chat record, which a
  message the bot received would have created; no network), and, after the ack, Slack
  says the app is in it now (`conversations.info`: `is_member` for a channel; for a DM,
  `is_im` and the other party is the person who typed it). Any doubt (no answer, an
  error, a timeout, a client without the call) MUST refuse: closed, never open. A
  confirmed answer MAY be remembered for a minute. The kind of conversation (DM or
  not) MUST be the stored one, not a guess from the shape of its id. An unknown
  conversation or a confirmed absence gets the neutral sentence on the response URL. An
  indeterminate membership gets the unconfirmed-state response on that URL. Neither
  outcome creates a chat record, review request, message, session or receipt of its own.
- The agent that answers is the route's, the way a message resolves it, and a thread
  opened with `create-thread --agent` runs as that agent, not as the route's: the
  command MUST be prepared from the agent that will actually answer, resolved without
  committing the session, and MUST NOT be sent to any other (fail closed: no turn).
  The command MUST be prepared ONCE, after the person is admitted and before the session is
  committed or anything of the conversation is stored (no message, receipt, session,
  subscription or event): a name that is not a command of that agent, a disabled one
  and an ambiguous one MUST open no turn and MUST be said, privately, to the person.
  What was prepared is what the turn carries; it MUST NOT be looked up again.
- The only records a refusal may leave are technical ones: the response handle of the
  command and the chat record the route is matched against (which a message of that
  chat would create as well), plus, for a person the route holds for review, the held
  review a typed message of theirs would open. Never a message, receipt, session,
  subscription, trace or event of the conversation for a REFUSAL (a decision made before
  the sequence starts).
- A write of the infrastructure that fails in the middle of the sequence that materializes
  the conversation (session, subscription, canonical message, participants, receipt) is not a
  refusal. What the attempt had already written MAY stay without a turn, and only this:
  (1) the session binding, the subscription of the chat, the canonical message and the
  participants; (2) with the contacts intake on, the contact the person is, its platform
  identity, its policy and the events of both (contacts database); (3) for a typed message in a
  thread, the lifecycle row of the thread (source `inbound`, open) and the chat record of the
  thread; (4) the notifications `ravi.inbound.session.created` and `ravi.inbound.thread.created`
  published before the receipt; (5) the response handle of a slash command, or the inbox row of a
  typed envelope. Nothing of the turn stays: zero prompt, zero receipt, zero trace of a command.
  The redelivery of the SAME event, and a new invocation, do not double what is shared: the
  session, the subscription, the participants, the contact, the lifecycle row of the thread and
  the creation notifications already emitted. Each NEW slash invocation has its own response
  handle and its own canonical message, and may leave them next to the residue of the previous
  one; the redelivery of the same typed event keeps one message and one inbox row. The person is told the state could not be confirmed
  and not to send it again now (privately for a slash command; a typed message is kept by the
  inbox and delivered when it is redelivered). Whether that sequence is one atomic transaction
  is a separate decision of the core, not of this adapter.
- Command intake must successfully synchronize the chat subscription before proceeding. If that write fails, the command is not accepted. An operator can detach the chat between that synchronization and receipt acceptance; intake does not check the subscription again. The failure is answered as above and the
  redelivery of a typed message retries the write. An ordinary message keeps that bookkeeping best
  effort. (Checking the active subscription in the transaction that accepts the receipt is a
  follow-up of the core, not of this adapter.)
- Anything that does not become a turn MUST be said only to the person who typed
  it, on the response URL, and MUST NOT reach the chat, the agent or its session.
  A chat the person is not admitted in MUST get one neutral sentence that names
  nothing of the route, the agent or its commands; a command's name and what it
  does MUST be said only to a person the route admitted. A failure MUST NOT carry a
  path of the agent's workspace.
- What follows the name MUST NOT be cut. The argument is what follows the name and
  the whitespace after it, measured in Unicode characters (code points: an emoji is
  one), without the name or the separator: up to 500 (`SLACK_COMMAND_MAX_TEXT_LENGTH`)
  it is the command's argument as typed; past that nothing runs and the person is told
  on the response URL, whether or not Slack takes a payload in the ack. The text is
  read whole up to `SLACK_COMMAND_RAW_TEXT_CAP`, which is 4,000 UTF-16 code units of the original Slack text, including leading and trailing whitespace (inclusive); past it nothing
  runs and the person is told, privately, that the WHOLE text is too long (a sentence of
  its own: the argument may be one letter), even when the argument is also past 500; a
  control is published for the daemon cut to 500. A slash text is classified from its first
  4,000 UTF-16 code units. An oversize text whose first word begins after that cut, or is
  cut by it, is classified from what was kept (so a word cut by the limit may be read as a
  shorter word, including a control).
- What the person typed MUST reach the renderer, the command's metadata and the trace
  as typed (spaces, line breaks, mentions as `<@U…>`); only text meant for a reader,
  never the command's, has mentions rewritten to names.
- The agent the command is prepared from MUST be the one the commit of the route chooses,
  checked by the commit itself (`commitMatchedRoute(..., { expectedAgentId })`) before it
  creates or touches any session: when the two differ nothing is created, stored or sent,
  and the person is told (privately for a slash command, in the chat for a typed message).
- The trace of a command is written by the core from the durable receipt of its turn
  (`traceAcceptedRaviCommand`, on every publication attempt, the reconciler's included),
  once per message of a chat of a session (session, event, message id, chat and account),
  inside one write transaction. A turn accepted by a runner that died before anything else
  is traced when the reconciler publishes it. A trace that cannot be written FAILS that
  publication attempt before the receipt is claimed: the receipt stays pending, nothing is
  published, and the next attempt (the reconciler's included) writes the trace and then
  publishes. A command is never published without its trace.
- Anything that throws after the response handle is stored and before the intake has the
  command (the configuration, the receipt or chat lookup, the membership check, the
  route) MUST be answered to the person once, privately, saying that the state could not
  be confirmed and not to send it again now. The ack is empty. The membership check has
  three outcomes: the app is in the conversation; Slack says it is not (or cannot see
  the conversation: `channel_not_found`), which gets the neutral sentence; Slack could not
  say (no answer, an error, a timeout, an answer that is not one), which gets the
  "could not confirm" sentence, never the neutral one, because it claims nothing.
- When the delivery to the agent fails after the ack, the person is never invited to send
  the command again: a command whose ingress receipt exists is going to run (its
  publication is retried by the reconciler) and the person is told it is queued and not to
  send it again; with no receipt the state is the unconfirmed one above.
- A typed command that cannot render is said once per message of a chat of a session: a repeat
  of the event (a redelivery, a second runner, another envelope for the same Slack event) finds
  the `command.failed` trace of that message and says nothing; if the runner dies between the
  trace and the warning, the warning is lost, never repeated. If two runners decide the same
  message at the very same instant, one trace is written; that only one of them warns is not
  part of this contract.
  One decision per message, WITHIN the same route and the same admission: while the session the
  route chooses and the admission of the person are the ones of the first delivery, (a) the
  redelivery of a typed command whose turn was accepted (its ingress receipt carries the
  command) is concluded without routing again, with no new turn, receipt, trace or warning, even
  if the definition was altered, removed or disabled in between, and a publication still pending
  is the reconciler's; (b) the redelivery of a typed command whose refusal was already said (its
  `command.failed` trace of that message exists) is not decided again: it does not run if the
  definition was enabled in between and is not announced twice. A NEW message (another id) reads
  the registry as it is.
  NOT part of this contract: if an operator changes the route or the admission policy between two
  deliveries of the same event, the second delivery is decided by the admission in force (a
  sender it now holds for review opens the review and its pending notifications, as a new
  message would), and, once admitted, by the receipts that already exist: a command accepted under
  one route is concluded by its receipt even if the route now chosen is another, while a refusal
  said under one route may run under another. A conversation that is no longer admitted is not
  processed, not even to conclude a duplicate.
- The turn carries the command's metadata (`commands`) and the trace event
  `command.invoked`, as the message would. It has no `sourceMessageId`: no Slack
  message exists to react to or anchor a status on.
- A message typed with `#<name>` is expanded by the same shared step
  (`src/commands/inbound.ts`) after the route and the sender are resolved and before
  the channel adds its header, from the text the person wrote. On Slack, the start is the start of the body after any recognized delivery prefix. Thus `>> #resumo a` invokes the command; `olha isso #resumo a` and a quoted line do not. The `!!` (skip-turn) prefix is recognised the same way: the command is prepared and its prompt carries the skip-turn mark, so the message is recorded as the person's without a turn of its own, and the trace says invoked. A message of a bot or
  of an agent is never an invocation. A command that fails to render (disabled,
  ambiguous) is said in the chat, as on WhatsApp. In Slack a `#word` that cannot be
  a command name (`#urgente!`, `#é-isso`) is ordinary text, as it was before: only
  WhatsApp refuses it.
- A run of a cloud agent bound to a Slack thread answers to its person's messages in
  that thread. The adapter reads no thread from a slash command, so none of its text
  reaches a run; were it to read one, that interception is the place to review.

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
