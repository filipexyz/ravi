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

## A held DM says why (Slack)

- A new Slack instance never GAINS an owner by inference: nothing in this path writes an owner link; the operator
  links the owner's Slack user id to the owner contact on that instance. Not part of this contract: a legacy owner
  link stored in the empty instance scope keeps resolving on any instance with no local link (the identity resolver's
  legacy fallback); requiring a current link per instance is a separate change with a migration.
- When the guard holds a person's (never a bot's) DM with `non_owner_dm_to_owner_session`, the identity is read AFTER
  contact intake (`discovered` and `pending` give the id to a contact first), and a reason is given:
  - `sender_unlinked`: the id resolves to no contact on this instance.
  - `identity_taken`: the id resolves to another contact on this instance, so linking again does not move it.
  - `owner_already_linked`: the id already resolves to an active owner contact (linked after the guard held this DM).
- The review event (`ravi.contacts.pending`) carries only the typed reason and references: `ownerHold`,
  `heldContactId` (for `identity_taken`) and `ownerHoldRunbook`. It never carries a command: the event is a trigger
  topic and its payload reaches a woken agent's prompt (`src/triggers/prompt.ts`, `compactEventLines`). It goes out for
  a new pending entry and again when the reason differs from the last one this process published for that person
  (after a restart, the next held DM announces once more; a failed publish is retried on the next held DM).
- The operator's log line (`Slack DM held by the owner guard: operator recovery`) carries the action: for
  `sender_unlinked`, `operatorCommand` = `ravi contacts link <owner> --channel slack --id <U…> --instance <instance>`
  (`<owner>` filled in when exactly one owner contact exists), always with `operatorCommandCondition` ("only if this
  sender is the verified owner: the command gives them the owner's access to the shared session"); for
  `identity_taken`, a read (`operatorInspect`: `ravi contacts show <that-contact>`) and `operatorAction` (merging with
  the owner is the operator's decision after looking at the current state), never a ready merge; for
  `owner_already_linked`, no command (never a merge of a contact into itself). Nothing runs any of these; the DM stays
  held.
- The person who wrote is sent, the first time their DM is held (a new pending entry), one notice in that DM: the
  message was not delivered, this app does not recognize them yet, whoever administers this Ravi must release them,
  and to send it again afterwards. For `owner_already_linked` the notice says instead that access is released and to
  send it again. Each is one post attempt (a Slack failure is logged, not retried). It names no identifier, rule or
  command; never in a group, never to a bot, never for a slash command (answered on its own). It is attempted after
  the review event, and a notice that fails changes nothing else.
- Not covered: a held message in a shared channel gets no notice; a person whose pending entry was rejected (the entry
  is removed) is told again on their next DM.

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
