---
id: contacts/identity-graph/unified-model
title: Unified Contacts Model
kind: feature
domain: contacts
capability: identity-graph
feature: unified-model
tags:
  - contacts
  - identity-graph
  - migration
  - cli
applies_to:
  - src/contacts.ts
  - src/cli/commands/contacts.ts
  - src/omni/consumer.ts
  - src/router/sessions.ts
  - src/router/resolver.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Unified Contacts Model

## Intent

Unify Ravi contact identity handling in one coherent model.

The implementation should be allowed to happen in one coordinated migration, as long as existing user-facing `ravi contacts` workflows keep working on the canonical model.

The model MUST make Ravi the semantic owner above Omni. Omni remains the transport source for raw ids and delivery facts; Ravi exposes contacts, platform identities, chats, sessions, actors, and policies.

## Target State

Ravi should expose contacts as the product surface and use an identity graph internally:

```text
contact
  -> platform_identity[] owned by contact
  -> contact_event[] timeline entries
agent
  -> platform_identity[] owned by agent
chat
  -> chat_participant[] -> platform_identity -> contact|agent
session
  -> chat
  -> session_participant[] -> platform_identity -> contact|agent
contact_policy
  -> contact
```

The contact timeline capability extends this model with append-only context and audit events. Current profile, tag, metadata, and policy fields remain query projections; timeline events preserve provenance and confidence for how contact context changed.

Timeline context MUST preserve scope. A contact may be `allowed` operationally, a `lead` in CRM, an `admin` in one chat, and a `stakeholder` in one project without those statuses overwriting each other.

## Data Model

### `contacts`

Canonical person/org record.

Fields:

- `id`
- `kind`: `person` or `org`
- `display_name`
- `primary_phone`
- `primary_email`
- `avatar_url`
- `metadata_json`
- `created_at`
- `updated_at`

### `platform_identities`

Channel-specific identifier.

Fields:

- `id`
- `owner_type`: `contact` or `agent`
- `owner_id`
- `channel`
- `instance_id`
- `platform_user_id`
- `normalized_platform_user_id`
- `platform_display_name`
- `avatar_url`
- `profile_data_json`
- `is_primary`
- `confidence`
- `linked_by`
- `link_reason`
- `first_seen_at`
- `last_seen_at`
- `created_at`
- `updated_at`

Constraints:

- `channel + instance_id + normalized_platform_user_id` MUST be unique.
- `owner_type + owner_id` MUST be present for resolved identities.
- Agent-owned identities MUST NOT be merged into contacts.
- Agent-owned identities MUST NOT be shadowed by a contact primary field. If an identity already belongs to an agent, contact creation and contact lookup by that identity MUST fail closed instead of returning a human contact.

### `contact_policies`

Operational relationship state.

Fields:

- `contact_id`
- `status`: `allowed`, `pending`, `blocked`, `discovered`
- `reply_mode`: `auto` or `mention`
- `allowed_agents_json`
- `opt_out`
- `tags_json`
- `notes_json`
- `source`
- `last_inbound_at`
- `last_outbound_at`
- `interaction_count`
- `created_at`
- `updated_at`

Policy MAY be stored inline during the first implementation if that is simpler, but the code and naming MUST keep policy conceptually separate from identity resolution.

### `session_participants`

Runtime session participation.

Fields:

- `session_key`
- `owner_type`: `contact`, `agent`, or `unknown`
- `owner_id`
- `platform_identity_id`
- `role`: `human`, `agent`, `system`, `observer`, or future role
- `first_seen_at`
- `last_seen_at`
- `message_count`
- `metadata_json`

Constraints:

- A session is an agent runtime bound to a chat. It is not the chat itself.
- One chat MAY have multiple sessions, including multiple agents with separate runtime history over the same chat.
- A session MAY have many participants.
- A participant record MUST NOT imply identity ownership. It only states that an actor participated in that runtime session.
- The canonical membership list belongs to `chat_participants`; `session_participants` is scoped to runtime activity.
- DMs MAY expose a `primary_contact_id` convenience field, but message/event actor metadata remains authoritative for "who said this".

### Message And Event Actor Metadata

Inbound/outbound message metadata and session events SHOULD persist actor fields:

- `actor_type`: `contact`, `agent`, `system`, or `unknown`
- `contact_id`
- `agent_id`
- `platform_identity_id`
- `raw_sender_id`
- `normalized_sender_id`
- `identity_confidence`
- `identity_provenance`

This is required because a group, thread, or shared support session can contain multiple contacts and agents.

The detailed contract for associating messages, session events, sessions, participants, and interaction projections to identities lives in `contacts/identity-graph/message-session-attribution`. Implementations that touch message metadata, session traces, session participants, routing actor context, or contact interaction projections MUST consult that spec.

### `identity_link_events`

Append-only audit trail.

Fields:

- `id`
- `event_type`: `link`, `unlink`, `merge`, `split`, `auto_link`, `candidate`
- `source_owner_type`
- `source_owner_id`
- `target_owner_type`
- `target_owner_id`
- `platform_identity_id`
- `confidence`
- `reason`
- `actor_type`
- `actor_id`
- `metadata_json`
- `created_at`

### `contact_events`

Append-only contact timeline.

The detailed contract lives in `contacts/timeline`, and implementations MUST preserve scope metadata on timeline entries.

Unified contacts implementations SHOULD reserve a first-class place for contact events instead of treating tags, notes, metadata, and policy changes as silent overwrites.

Scope fields are required to prevent context leakage:

- `scope_type`: `global`, `domain`, `project`, `chat`, `session`, `org`, `agent`, `task` (or approved extension)
- `scope_id`: mandatory when `scope_type` is not `global`

Contact timeline entries SHOULD reference canonical `contact_id` plus actor metadata and raw provenance when available.

A contact policy change (status, reply mode, opt-out, allowed agents, tags) MUST name who made it. When the change runs inside a runtime turn, the actor is derived from the runtime's own record of the turn (`actorPrincipal`, or the person behind a relay), never from text or environment values the agent's shell could change: a verified person is recorded as `actor_type=contact` with that contact as `actor_id`, with the executing agent, session and context kept as provenance in `evidence`; an agent turn no person wrote is recorded as `agent`; the operator at the terminal as `user`. Only daemon-internal writers (inbound intake, tag rules) stay `system`. An event whose actor the runtime could verify MUST NOT be recorded as `system`.

## Normalization Rules

- Raw provider identifiers MUST be preserved as provenance even after normalization.
- Feature code SHOULD use normalized Ravi identity/chat/session abstractions instead of raw Omni ids.
- WhatsApp phone JID and bare phone MUST normalize to a stable phone identity.
- WhatsApp technical ids from Omni MUST normalize as WhatsApp platform identities, and MAY auto-link to phone when a trusted provider mapping exists.
- WhatsApp group JID MUST normalize as chat/group identity, not contact identity.
- Telegram user id MUST include channel and instance scope.
- Email and phone MAY be represented as platform identities even when no chat instance exists.
- Legacy channel identities SHOULD be migrated only when the channel remains active. Dead channel integrations SHOULD be removed instead of preserved as first-class target architecture.

## Inbound Resolution

Inbound message handling MUST resolve identities before policy/routing decisions when feasible.

Implementations that create or link contacts from inbound human messages MUST also consult `contacts/identity-graph/inbound-contact-intake`.

This unified model defines the target architecture. Inbound contact intake defines route-independent capture, per-instance configuration, durable message requirements, pending-state separation, and canonical-only runtime behavior.

Expected flow:

```text
raw inbound
  -> persist raw transport provenance
  -> normalize/upsert chat
  -> normalize platform sender/chat ids
  -> upsert platform_identity
  -> upsert chat_participant
  -> link or create contact when evidence is strong enough
  -> persist/update session participant for the resolved actor
  -> apply contact policy
  -> route/session resolution
  -> persist message/session/event metadata with actor contact/platform identity ids
```

For group messages:

- The group itself MUST resolve as a chat, not contact.
- The sender participant SHOULD resolve to a contact or agent platform identity.
- Group participant metadata SHOULD populate chat participants when available.

## Ravi/Omni Boundary

Omni-facing code MAY know about:

- provider message ids
- channel-specific sender ids
- WhatsApp phone/group ids and technical ids from Omni
- Telegram ids
- provider delivery and media payloads

Ravi-facing feature code SHOULD know about:

- `contact`
- `platform_identity`
- `agent`
- `chat`
- `session`
- `session_participant`
- `actor`
- `message`
- `contact_policy`

If a feature needs to branch on a channel capability, it SHOULD ask Omni through the Ravi channel boundary instead of inspecting raw Omni ids directly. A central Ravi capability registry can wait until there is concrete need.

Channel capabilities MAY be deferred for this implementation. Omni should be the source of capability facts when Ravi needs them, but contacts/chat identity work MUST NOT be blocked by building a large capability registry.

Examples:

- Sticker support should check channel capabilities, not assume WhatsApp by JID suffix in product code.
- Calls/outbound should target contact or platform identity, then resolve a channel identity late.
- Routes may match raw ids, but should store resolved semantic metadata when available.

## CLI Contract

`ravi contacts` MUST remain the public command surface.

Required commands:

```bash
ravi contacts list
ravi contacts get <contact-or-identity>
ravi contacts add <identity> [--name <name>] [--kind person|org]
ravi contacts link <contact> --channel <channel> --id <platform-user-id> [--instance <id>] [--reason <text>]
ravi contacts unlink <platform-identity-id> [--reason <text>]
ravi contacts merge <source-contact> <target-contact> [--reason <text>]
ravi contacts duplicates [--json]
```

Existing read-only aliases such as `info` and `check` MAY remain, but identity mutation aliases without explicit channel instance support MUST NOT remain.

JSON output MUST expose `contact`, `platformIdentities`, `policy`, and `duplicateCandidates` as typed objects instead of formatting-only strings.

## Duplicate Handling

`duplicates` MUST find likely duplicate contacts without merging them.

Signals:

- Same primary phone or email.
- WhatsApp identity and phone mapping points to different contacts.
- Same platform identity present in two records, which should be impossible after constraints.
- Same normalized phone across identities.

Weak signals such as display name similarity MAY be shown as low-confidence suggestions only.

## Import Requirements

Existing contact-like data from older stores MAY be imported into the canonical model through an explicit one-time process. Runtime contact reads and writes MUST NOT depend on those stores.

Import MUST preserve:

- contact id where possible
- name/email
- status/reply_mode
- allowed agents
- opt-out
- tags/notes/source
- interaction counters
- all existing identities

Import SHOULD map current active platforms:

- `phone` -> `platform_identities(channel='phone')`
- WhatsApp technical ids from Omni -> `platform_identities(channel='whatsapp')`
- WhatsApp group ids -> chat/group import path, not person contact
- `telegram` -> `platform_identities(channel='telegram')`

Legacy Matrix-specific fields and identities SHOULD be removed or archived during the migration unless an active Matrix channel is reintroduced.

If older data represents a WhatsApp group, it MUST move into chat metadata or participant annotations. New group contacts MUST NOT be created.

Old surfaces that MUST be accounted for during import only:

- old inline agent, reply mode, allowed agents, opt-out, tags, notes, and interaction counters map to contact policy/profile data.
- old platform/id pairs map to `platform_identities`.
- old group-scoped contact notes SHOULD move to `chat_participants.metadata_json` or a future participant annotation table, because group-specific labels belong to the relationship between actor and chat.
- `account_pending` SHOULD split pending humans from pending chats/groups instead of creating group contacts.
- `omni_group_metadata.participants_json` SHOULD seed `chat_participants`.
- `message_metadata` and `session_events` SHOULD gain actor metadata rather than storing only raw `chat_id`/source ids.
- `agents.matrix_account`, `matrix_accounts`, and other dead channel-specific fields SHOULD be removed or archived unless the channel is reactivated.

## Removed Runtime Surfaces

These surfaces are not target architecture. Runtime contact code MUST NOT read or write them.

| Removed surface | Target replacement | Runtime rule |
| --- | --- | --- |
| old contact table/name | `contacts` canonical table/model | no contact service read/write path |
| old contact identity table/name | `platform_identities` | link/unlink/merge use platform identities |
| `Contact.phone` as identity truth | primary platform identity lookup or explicit contact ref | callers must not assume every contact has a phone-shaped id |
| inline agent/policy fields in older contact rows | `contact_policies` / routing policy / allowed agents | policy reader uses canonical policy |
| group labels inside contact notes | `chat_participants.metadata_json` or participant annotation table | group labels are chat-scoped |
| group contact identities | `chats` and `chat_participants` | no code creates or requires group contacts |
| `account_pending` group semantics | pending chat/route review backed by `chats` | pending humans and pending chats are separated; chat approval creates/removes route review state without creating contacts |
| `agents.matrix_account` | active channel platform identity or removal | no active Matrix channel or replacement identity exists |
| `matrix_accounts` table | active channel account model or removal/archive | Matrix integration removed or reintroduced through channel abstraction |

Raw transport caches such as `omni_group_metadata` MAY remain after migration, but only as provider/cache provenance. They MUST NOT be the canonical participant model.

## Acceptance Criteria

- A single person with phone, WhatsApp, Telegram, email, and other active channel identities resolves to one contact.
- A Ravi agent with a WhatsApp, Telegram, or other active channel identity resolves as an agent-owned platform identity, not a human contact.
- An agent-owned platform identity registered by an instance that was later deleted (for example an `omni_instance_connected` row) MUST NOT make that number agent-origin anywhere: once every instance row carrying its `instance_id` is soft-deleted, sender resolution and inbound intake ignore it, and the number resolves as a person again. An `instance_id` no instance row knows is not proof of retirement and keeps counting. Restoring the instance makes the identity count again.
- A WhatsApp group does not appear as a human contact.
- A group or shared session can have multiple contact participants without overwriting session identity.
- Messages/events in multi-contact sessions preserve the actor that produced each message.
- A reply/inbound event persists resolved contact/platform identity metadata when available.
- Product/agent-facing code can operate without knowing raw Omni ids, while diagnostics can still recover the raw provider provenance.
- `ravi contacts get <any-known-id>` returns the same canonical contact for linked identities.
- `ravi contacts merge` moves identities, preserves policy data, and writes audit events.
- `ravi contacts duplicates` reports candidates without destructive changes.
- Contact tags, metadata, notes, policy changes, and agent-generated context can be explained through contact timeline events.
