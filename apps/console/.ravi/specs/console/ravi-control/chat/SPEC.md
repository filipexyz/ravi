---
id: console/ravi-control/chat
title: "Ravi Control Canonical Chat"
kind: feature
domain: console
capability: ravi-control
feature: chat
tags:
  - ravi-control
  - chat
  - sdk
  - streaming
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Canonical Chat

## Intent

Ravi Control chat is a real Ravi channel surface. A Console user message MUST
be persisted as a canonical Ravi chat message, attributed to a canonical remote
actor, bound to a target agent session, and observed through canonical chat and
runtime streams.

`sessions.send` is a session-to-session control primitive and MUST NOT power
human chat. No user chat message may be wrapped as `[System] Inform`.

## OSS Contract

The provider-neutral Ravi SDK contract MUST support the semantics below. Exact
generated method names follow the SDK registry conventions:

```text
chats.ensure(...)
  -> canonical chat, remote actor, target agent, and session binding

chats.messages.create(...)
  -> persist one actor-authored message and dispatch one agent turn

chats.read(...)
  -> bounded canonical message history and binding metadata

stream.chat(chatId, cursor?)
  -> canonical message, reaction, presence, unread, and binding events

stream.session(sessionName, cursor?)
  -> turn, item, tool, approval, status, and runtime detail

sessions.runtime.interrupt(...)
  -> explicit turn control, never encoded as message text
```

The contract MUST remain provider-neutral and generic OSS plumbing. Console
roles, organization policy, retention, billing, and approval policy remain in
this proprietary repo.

## Identity

Chat identity MUST keep these ids distinct:

- Console organization and user/service actor;
- Ravi installation;
- local platform identity/contact representing the remote actor;
- canonical chat;
- target agent;
- bound Ravi session;
- message;
- provider-neutral turn;
- Console operation and delivery mirror;
- provider-native thread, when one exists only as provenance.

An actor binding is installation-scoped. It MUST be revoked when the Console
actor loses access or the installation changes organization. The durable
Console user ↔ local contact record is `ravi_actor_bindings`, specified by
`console/ravi-link`. Chat bindings MUST NOT store connector tokens.

## Message Submission

Each submission MUST include:

- organization, installation, chat, actor, and target agent context;
- bounded plaintext content delivered only through encrypted/internal paths;
- `clientMessageId` unique inside the actor/chat scope;
- expected binding or policy version where relevant;
- operation-scoped capabilities and expiry;
- optional reply/artifact references using canonical ids.

`clientMessageId` MUST make retries idempotent. A duplicate request returns the
original message/operation state and MUST NOT create a second chat message or
agent turn.

Local Ravi MUST persist the canonical user message before dispatching the turn.
The acknowledgement MUST return the local canonical message id. Console MUST
not render an unacknowledged mirror as canonical local history.

## Authorization

Before accepting a message, Console MUST authorize `chat` for the actor,
installation, agent, and chat scope. It then issues a short-lived operation
grant containing only the capabilities needed to create the message and run
the target turn.

Local Ravi MUST verify installation/actor provenance, grant signature, nonce,
expiry, policy version, agent identity ceiling, turn capabilities, and current
approval constraints. Either denial fails closed with a safe explanation.

`chats.ensure` is the authority for both the opaque `sessionKey` and the
human-readable `sessionName`. An operation context MUST be bound to both exact
values. History and runtime mutations address `sessionKey`; the session event
stream addresses `sessionName`, matching the canonical local event subject.
Console MUST NOT derive one identifier from the other or grant wildcard access
when either binding is unavailable.

Chat read, chat create, message create, interrupt, approval decision, artifact
attachment, and history export are distinct actions.

## Streaming And History

- Console MUST subscribe before or atomically with message submission so fast
  events are not missed.
- Reconnect MUST resume from monotonic chat/session cursors.
- Transport acknowledgement is not message persistence or turn completion.
- Browser reload MUST reconstruct history from canonical Ravi messages plus
  structured runtime events; it MUST NOT replay the prompt.
- Text deltas MAY be ephemeral, but terminal assistant messages and structured
  tool/approval outcomes MUST reconcile to canonical state.
- Polling MAY be a bounded fallback and MUST use the same cursors and
  authorization.

## Console Mirror

Console MAY keep an encrypted delivery mirror for offline UX, operation
recovery, and retention policy. The mirror is not the canonical chat store.
Each mirrored item MUST carry its local canonical message id after acceptance.

Encrypted content MUST be bound to organization, installation, chat/session,
actor, and record identity. Safe columns MAY store state, timestamps, event
kind, cursor, risk, and coarse failure code. They MUST NOT store plaintext
message content, prompts, tool arguments, or model output.

## Timeline

The Chat area presents one coherent timeline:

- canonical human and assistant messages;
- turn status and interruptions;
- tool/action summaries without secret-bearing arguments;
- approval requests and decisions;
- safe failures and retry state;
- artifact references authorized separately.

Runtime noise, raw event JSON, count-based test prompts, host diagnostics, and
provider payloads MUST NOT pollute the normal conversation.

## Failure Semantics

- Offline installations MAY queue only explicitly eligible, TTL-bound message
  operations. The UI MUST show queued, not sent.
- An expired unaccepted message MUST NOT be silently replayed.
- An accepted message with unknown turn outcome MUST reconcile by canonical ids
  before any retry.
- Revoked actors or chats reject new messages and close their stream promptly.
- Version/capability mismatch produces an actionable upgrade state, not a
  generic send failure.

## Migration

Existing Managed Ravi `prompt_send` records MAY be retained as historical
operations. New product chat MUST use canonical actor/chat/message bindings.
No compatibility fallback may call `sessions.send` for human chat.
