---
id: channels/owner-dm-guard
title: Owner DM Guard
kind: capability
domain: channels
capability: owner-dm-guard
tags:
  - channels
  - slack
  - whatsapp
  - security
  - sessions
applies_to:
  - src/channels/owner-dm-guard.ts
  - src/channels/pending-review-event.ts
  - src/channels/slack/socket-mode.ts
  - src/omni/consumer.ts
  - src/router/resolver.ts
owners:
  - dev
status: active
normative: true
---

# Owner DM Guard

## Intent

A direct message from someone who is not the installation owner never resolves
into the owner's shared session. The owner's shared session is an agent's
`dmScope: "main"` session, `agent:<id>:main`: every DM of that agent collapses
into it, and it carries the owner's history and, in an ungoverned chat, the
agent's whole ceiling (`permissions/agent-identity`).

The guard keeps the routing only. Whether a turn is the operator's does not
depend on it: the owner's own verified message counts as the operator's turn
wherever it runs, shared session or not, a group included (spec
`cli/connectors`, "The owner's own turn").

## Contract

- The owner is any contact tagged `permission-owner` (the same tag Knowledge
  uses for the operator).
- An inbound DM is guarded when it would land in a session whose key parses as
  `dmScope: "main"`, including a thread forked from it. The key is the one the
  commit will produce (`previewCommittedSessionKey`), after route matching and
  any subscription reroute: a route that forces an existing session redirects
  there, and a thread under a forced session forks from it, so
  `matched.sessionKey` alone is not where the message lands.
- A guarded DM is admitted only when the sender's resolved contact is an owner.
  An unresolved sender is never the owner, and neither is another app's bot:
  its DM would receive the session's answers, so it is held too.
- No route or attached chat admits anyone else into the shared session: a
  literal or glob route, with or without a forced session, and a chat attached
  by routing, a person or an agent all leave a non-owner's DM held.
- To let a person talk to an agent, the owner gives them a session of their
  own: a route whose pattern is their literal id with `--dm-scope per-peer`
  (`--session <name>` can name that session), or an agent whose `dmScope` is
  not `main`. A forced session name alone does not isolate a person on an
  agent whose DMs share one session: until that session exists, the commit
  lands in the shared key and names it after the route, so the DM stays held.
  Approving the held contact (`ravi instances pending approve`) allows the
  contact but creates no route, so the DM stays held until a route gives the
  person a session of their own.
- A blocked DM is held for owner review, the same path a `pairing` DM takes: no
  session row is committed, no runtime turn runs, the sender is recorded as an
  account-pending contact and, the first time, `ravi.contacts.pending` fires on
  both paths (omni and Slack). It holds whatever the instance `dmPolicy` is,
  `open` included.
- A reply a cloud run is waiting for (`aprovar <código>`, a message in a thread
  bound to the run) reaches the run before routing, policy and this guard, on
  both paths. A held sender can still answer the run that asked them.
- Decision (19/11/2026): hold for review, not a per-contact session. A session
  of the same agent would still run with that agent's instructions and, in an
  ungoverned chat, its ceiling; holding keeps a stranger out of both.
- Decision (26/11/2026): the shared session admits owners only. The 19/11
  exception for a route naming the person, or a chat attached by a person or
  an agent, is gone: the owner's DM stays in the shared session and every other
  person's DM gets a session of their own or is held.
- Decision (26/11/2026, 15:11Z, owner): "se eu escrevo eu quero que esse dado
  venha, independente de onde estar". The owner's turn no longer depends on
  the session being theirs alone; this guard is not a privacy check.
- No owner tagged: the guard does not block (a fresh installation has nobody
  to protect the session for and nobody to review a held message). This is
  fail-open, reported at boot and in `ravi doctor` (spec permissions/owner-claim) with
  a grace period; once the grace period is over, with no switch, the guard closes the DM instead (reason
  `no_owner_dm_closed`, code `NO_OWNER`). The owner claim is read at the channel before this
  guard.
- Owner set unreadable: fail closed, the DM is held.
- The omni path records the rejection as `route.rejected` with reason
  `dm_owner_session_non_owner`, or `dm_no_owner_closed` (code `NO_OWNER`) when the DM of an installation with no owner
  is closed. The Slack log carries the same reason and code.
- "Owner" is the permission source's `ownerPresence` (tag, not blocked): one definition, read once per message. Every
  owner contact blocked: the DM is held (`non_owner_dm_to_owner_session`) whatever the grace period says. The guard
  never writes the grace clock.

## A conversation of unknown type

- The guard needs to know a conversation is a DM. The adapter routes on the type an event names only when it is one it
  knows: `im` (a DM) or `mpim`, `channel`, `group` (the group kinds). A type that is absent, empty, blank or any other
  string (`app_home`, a value Slack adds later) is present but not recognized: it is treated like an absent one. The
  adapter asks Slack for the conversation (`conversations.info`) and Slack's answer decides: a DM goes through the
  guard above, a channel, private channel or group DM goes through the group path. An answer counts only when it
  names the conversation that was asked and does not contradict itself; a positive answer is reused for a few minutes
  and concurrent asks share one call; a failure is never remembered.
- When Slack does not answer (no method, an error, a timeout) or the answer does not say what the conversation is,
  the message is held: it is never delivered by itself, not routed, not stored as a chat of either kind, no agent
  answers it, whoever sends it (the owner included), and the sender is not opened as a contact review: the sender did
  nothing to be reviewed. A held message is held, never delivered by itself. A live envelope that is held is settled
  in the inbox (state `processed`, disposition `ignored`: `handleEnvelope` returns `ignored`), so it is not retried
  every tick; its recovery is the replay, whose envelope id is its own.
- The recovery is the replay, used once, when Slack answers again: it classifies the message again and delivers it.
  What the contract says about it, and no more:
  - A replay that is held again (Slack still not answering) is not spent while the stored message is unchanged: its
    claim is released and the same replay delivers once Slack answers; after it delivers, the same replay is a
    `duplicate`.
  - If the message changed in the history since the replay was first tried (a reaction, an edit, a reply in the
    thread), the replay is a different envelope and answers `duplicate` without delivering: that is declared
    behaviour, not a fault. The same happens when the replay was already used. The recovery then is to ask the sender
    to send the message again: the new message is classified anew.
  - No process delivers a held replay by itself: the pending list of the inbox never offers a replay envelope (its id
    starts with `replay:`), so the daemon's reconcile loop, in any instance, leaves it alone. Only the operator's next
    replay moves it. A replay that was cut short by a crash is likewise run again by the operator.
- The operator is told by the log (`code: slack_conversation_type_unknown`, `delivered: false`) and by the event
  `ravi.inbound.held`, which carries the code, the conversation, the message `ts`, the sender and `recovery`: the one
  command that classifies and delivers the message again once Slack answers, `ravi slack messages-replay <conversation>
  <ts> --force --execute`, used once (see above). The replay does not name a type either, so it asks Slack and the
  guard applies.
- An event that names a recognized type is never checked against Slack.
- Not part of this contract: automatic redelivery of a held message, a per-conversation pending list, a lookup that
  survives a restart, a test of the 5 s lookup timeout, and whether `--force` replay of a message that a typed
  event of the same message already delivered (an `app_mention` held while its `message.channels` event arrived typed)
  delivers it twice: not verified. An `app_mention` event may carry no type at all (Slack's documentation; not
  captured live), so each one makes one lookup, reused afterwards.

## The owner's turn

- The owner's verified message counts as the operator's turn in the shared
  session, in a per-person session and in a group alike (`cli/connectors`,
  "The owner's own turn"). This guard adds nothing to that rule and reads
  no privacy from routes or attached chats.
- The rule is channel-free: it reads contacts and session keys, never a
  channel name.

## Out of scope

- The authority of a contact in a per-peer session of a high-ceiling agent
  (ungoverned chat inherits the agent identity). That is
  `permissions/agent-identity`; routing a colleague to a dedicated low-ceiling
  agent is the supported way to let them in.
