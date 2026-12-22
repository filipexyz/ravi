# Message And Session Identity Attribution Checks

## Static Checks

- Inbound code resolves sender identity before policy/routing when feasible.
- Group/chat ids are stored as chat targets, not contact actors.
- Message/event records carry actor fields when identity is available.
- Session code does not assume one contact per session.
- Outbound code stores the sending agent/system actor separately from the target chat/contact.
- Contact interaction projections are only updated for resolved contact actors or explicit contact targets.
- Unknown actors preserve raw provenance without creating fake contacts.
- No new code infers identity from display name alone.

Suggested scans:

```bash
rg -n "actor_type|contact_id|agent_id|platform_identity_id|raw_sender_id|normalized_sender_id|identity_confidence|identity_provenance" src/omni src/router src/gateway.ts src/session-trace
rg -n "group_id|last_to|source_chat_id|chatJid|senderPhone|resolvedSenderPhone|displayName.*contact|name.*identity" src
```

## Required Tests

### Inbound DM Known Contact

Given:

- a DM message arrives from a platform identity linked to a contact

Expected:

- message metadata stores `actor_type='contact'`
- message metadata stores `contact_id` and `platform_identity_id`
- session participant is updated for that contact
- contact `last_inbound_at` and interaction count update

### Inbound Group Known Sender

Given:

- a group message arrives from a sender linked to a contact

Expected:

- chat target is the group chat
- sender actor is the contact
- no group-as-contact record is created
- only the sender contact interaction projection is updated

### Inbound Group Unknown Sender

Given:

- a group message arrives from an unresolved sender

Expected:

- actor is stored as `unknown`
- raw sender/chat/message ids are preserved
- no fake contact is created
- chat participant may be unresolved until identity evidence improves

### Outbound Agent Message

Given:

- a Ravi agent sends a message

Expected:

- message metadata stores `actor_type='agent'`
- `agent_id` is present
- agent-owned `platform_identity_id` is present when known
- receiving chat/contact target is stored separately from sender actor

### Multi-Contact Session

Given:

- two contacts speak in the same chat/session

Expected:

- session participants include both contacts
- each message stores its own actor
- `primary_contact_id`, if present, does not overwrite per-message actor identity

### Permission Context

Given:

- a personal/contact-scoped tool is invoked from a session

Expected:

- permission checks use structured active actor context
- prompt text or display name is not used as identity proof
- ambiguous multi-contact contexts require an explicit target

### Instance Alias Resolution

Given:

- a platform identity stored under one configured instance reference (slug, UUID, or exact empty legacy scope)

Expected:

- the actor resolves when the same instance is addressed by either configured alias
- the same platform user id in another instance/workspace is never selected
- the exact empty legacy scope is consulted only after scoped aliases miss and is not a wildcard
- equivalent aliases resolving to different owners fail closed with `ambiguous_instance_alias`, no actor, and zero capabilities
- resolution provenance preserves the received alias, canonical instance reference, matched scope, and reason code, keeping `identity_not_found` distinct from `missing_contact`
- new writes use the canonical instance reference and stay duplicate-free across retries
- an alias owner conflict introduced after a participant was cached still fails closed; the participant fast path does not mask a later conflict
- a resolved actor keeps the same owner and non-zero agent-identity/effective capabilities across consecutive turns and turn-context rotations, while an unknown or ambiguous actor stays `missing_contact` with zero capabilities across the same rotations

## Smoke Commands

- `src/channels/slack/thread-lifecycle.test.ts` reproduces human channel turn
  -> persisted initiating context -> delivered thread root -> bootstrap ->
  verified contact actor, retaining agent producer provenance and Bases attribution.
- `src/runtime/runtime-request-context.test.ts` covers queued and chained
  handoffs, speaker changes, spoofed/derived callers, revocations, authority
  ceilings and notification exclusion; personal/shared connectors remain denied.
- `src/runtime/delegated-requester.test.ts` covers delegated work: a parent
  handoff started by the thread's own `inform`, `answer` or `session.return`
  acts for the thread's first requester; refused: a thread nobody asked into,
  a non-thread session, a closed thread, a parent turn caused by the parent's
  own session, another session's Ask/Inform, another thread's return or a
  trigger, an unidentified person in the parent, a different parent session or
  agent, a blocked first requester (no fallthrough), a forged `turnOrigin` on a
  CLI child and a requester older than 72 hours. A handoff from a parent cron
  run acts for an operator-owned cron as the operator and a contact-owned cron
  as that contact (not the thread's earlier requester); a cron with no human
  owner, a blocked contact owner, a withdrawn or 72-hour-old run and a cron
  principal on a non-turn context are refused; so are a cron run of another
  session, a parent-session turn recorded for another agent and a snapshot
  naming another job, and a snapshot that says operator without the current
  binding acts as that contact, not as the operator. A thread or task turn
  that acts for a requester owns any cron it creates as its own actor
  principal, never `operator`. A task created from a verified
  request (directly or from an inheriting thread turn) acts for that person in
  its dispatch turn; no request, a turn no person started, a finished task, a
  requester older than 72 hours, a foreign agent and a forged task scope on a
  CLI child stay refused.
- `src/router/router-db.contexts.test.ts` covers
  `dbGetOpenThreadHumanRequestTurns`: open thread only, turn-runtime contexts
  of the child session carrying `humanRequest`, oldest first.
- `src/runtime/runtime-request-context.test.ts` covers the lease: a successor
  abort records `turn_context_superseded` and keeps the handoff; any other
  abort records `turn_context_aborted` and invalidates it.
- The same suite MUST reject an already admitted child after ancestor
  revocation or contact block, preserve explicit revocation across real lease
  shutdown, and preserve connector restrictions through actor projection.

```bash
bun test src/omni/consumer-context.test.ts src/gateway-session-trace.test.ts
bun test src/channels/slack/instance-alias.test.ts src/channels/slack/socket-mode.test.ts
bun test src/runtime/runtime-request-context.test.ts
bun run build
```

Add narrower tests near the implementation files when storage or routing code changes.

## Acceptance Gate

Implementation is not complete until:

- inbound DM, inbound group, outbound agent, unknown sender, and multi-contact session scenarios are covered by tests
- message/session traces can explain resolved actor and raw provenance
- contact timelines can link back to message/session/chat provenance for meaningful events
- no identity-sensitive code depends on raw provider ids when structured actor metadata is available
- Trace of a handed-over turn: `src/runtime/turn-acting-for.test.ts` and the
  `verified human work handoffs` block of
  `src/runtime/runtime-request-context.test.ts` prove the `acting_for`
  description (person through `ask`, three hops, an `inform` that acts for
  the relaying agent, a blocked requester that is never named), and
  `src/session-trace/session-trace.test.ts` proves it reaches the stored
  `adapter.request` payload.
