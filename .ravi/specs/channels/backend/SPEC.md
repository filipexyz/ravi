---
id: channels/backend
title: "Channel Backend"
kind: capability
domain: channels
capabilities:
  - backend
  - ingress
  - runtime-events
tags:
  - native-channel
  - idempotency
  - durability
applies_to:
  - src/channels/backend.ts
  - src/channels/runtime-events.ts
  - src/channels/native/
  - src/channels/slack/
  - src/router/router-db.ts
owners:
  - dev
status: active
normative: true
---

# Channel Backend

## Intent

Provide one provider-neutral boundary from an admitted external Channel
message to Ravi's canonical Chat, Message, Session, Turn, runtime events, and
outbound correlation. Provider adapters retain transport-specific
normalization and policy, but MUST NOT implement a second prompt-ingress
backend.

## Terms

- `external identity`: provider, connection, conversation, sender, and Message
  references retained as provenance.
- `canonical binding`: Ravi Channel instance, Agent, Chat, Message, Session,
  and Turn references accepted for one ingress.
- `wire ingress`: a scoped native driver request whose local identity can be
  derived by the backend.
- `resolved ingress`: an in-process native adapter request that already has a
  Ravi route, canonical Chat/Message, and Session.
- `ingress receipt`: durable idempotency, binding, publication state, and
  external correlation for one logical inbound Message.

## Admission and Ownership

- A native provider MUST normalize and admit transport input before calling
  the backend.
- Provider admission MAY include signature/envelope checks, deduplication,
  account policy, thread policy, actor resolution, file processing, route
  resolution, and canonical provider Chat/Message persistence.
- Ravi route and local authorization decisions MUST remain outside transport
  delivery code.
- A wire ingress MUST be scoped by the native driver host to its configured
  provider and Channel instance.
- A resolved ingress MUST reference an existing canonical Chat, Message,
  Session, and Agent that all match the accepted route.
- The backend MUST reject missing Agents, mismatched canonical references,
  malformed scope, and idempotency conflicts before publication.

## Durable Acceptance

For one `(channelInstanceId, idempotencyKey)`, the backend MUST atomically
persist or resolve:

- immutable request fingerprint;
- initial request identity and external identity;
- local actor and Agent;
- canonical Chat and Message;
- stable Session and Turn;
- acceptance time;
- publication state and bounded claim.

Equivalent retries MUST return the same binding. Conflicting payload reuse
MUST fail closed. Process restart or concurrent delivery MUST publish at most
one claimed prompt for the accepted receipt. A publication failure MUST leave
the receipt retryable without creating another Message or Turn.

Transport acknowledgement is not backend acceptance. When a provider requires
an acknowledgement before normalization can finish, the adapter MUST first
persist a bounded provider inbox record that can retry the exact envelope and
backend idempotency key. Provider inbox claims and backend publication claims
MUST both recover after expiry or restart.

## Canonical Prompt Path

- Ordinary inbound messages from Slack, loaded native drivers, and future
  native providers MUST converge on the same backend publication function.
- A provider adapter MUST NOT call `publishSessionPrompt` directly for an
  ordinary admitted inbound message.
- The published prompt MUST preserve the provider-normalized human-readable
  prompt, structured source/context, delivery barrier, active actor metadata,
  and a backend correlation envelope.
- The correlation envelope MUST bind the runtime Turn to the accepted ingress
  receipt and external target without making provider IDs canonical.
- Provider-specific system interactions that are not user prompt ingress MAY
  use their own typed event paths.

## Runtime and Output

- Runtime events MUST use the accepted canonical binding and monotonically
  increasing sequence.
- When a failed turn needs a running bootstrap, the bootstrap MUST be recorded
  synchronously without an external sink await before terminal persistence.
  After terminal commit, notifications MUST remain ordered running, failed,
  then eligible safe-error output, using their captured envelopes. A bootstrap
  notification failure MUST NOT prevent later authorized terminal/output
  attempts. Post-commit callbacks retain their own failure semantics; callbacks
  and refused writes MUST NOT be retried as notification failures. Readback
  MAY already be failed when the historical running notification arrives.
- Commentary, tool activity, deltas, terminal assistant content, failure, and
  interruption MUST remain distinct typed events.
- A registered transport runtime-event sink MUST receive the validated
  external target with each event so it can project commentary into the
  original conversation without deriving provider identity from local IDs.
- Host response policy MUST run before assistant content is projected.
  Interrupted, sentinel, silent-token, heartbeat-only, and no-response
  assistant content MUST NOT reach a transport output.
- Raw text deltas that precede whole-message response policy MUST remain
  internal. They MAY advance a Turn to `running`, but transport sinks MUST
  receive assistant content only after the complete message is classified.
- Only assistant content explicitly classified as commentary MAY be
  externalized before terminal output. Unknown phases MUST remain durable
  without being treated as commentary, except as the next rule classifies them.
- When the provider declares no phase, the host MUST classify assistant
  content that is followed by a tool call in the same turn as commentary, and
  MUST project it when that tool starts, before the tool activity event. A
  long turn must not leave the person without any reply until it ends. The
  content leaves the terminal output only after its commentary event was
  recorded and dispatched; if the sink refuses it (for example while the
  channel runner restarts), it stays in the terminal output instead of being
  dropped. Content after the last tool call remains the terminal answer.
- Commentary MAY be handed off immediately by a provider, but MUST remain
  separate from terminal output, MUST enter the durable outbound delivery
  path before the sink reports success, and MUST use the event ID as its
  delivery idempotency key.
- Commentary provider delivery MUST attach transport metadata to the durable
  runtime event context and MUST NOT create a canonical Chat Message. Runtime
  event readback remains authoritative for commentary.
- A terminal assistant result MUST persist before terminal completion is
  reported.
- Terminal transport delivery MUST correlate to that already-persisted
  canonical assistant Message. Provider delivery identity and timestamps MUST
  attach through provider metadata without mutating or inserting a second
  canonical Message.
- The durable terminal job MUST capture the accepted binding's canonical Chat
  identity. Delivery MUST NOT re-derive it from a session binding that may
  have moved after the Turn was accepted.
- Missing or mismatched canonical terminal state MUST fail closed before
  provider handoff. If the provider send has already succeeded, the receipt
  MUST terminate with the structural error. Before acknowledgement, the
  consumer MUST publish a delivery record that distinguishes provider-sent
  from canonical-rejected. A transient failure while publishing that record
  MAY retry the bookkeeping, but MUST NOT initiate another provider send.
- Suppressed non-commentary outcomes MAY remain in the local conversation
  history for continuity and audit without becoming transport output.
- An intentionally suppressed completed Turn terminates with
  `turn.state_changed{state:"completed"}` and no terminal assistant event.
  Readback consumers MUST treat the terminal state as authoritative and MUST
  NOT wait exclusively for `terminalEvent`.
- Output sinks MUST be selected by provider and connection and MUST remain
  bounded and explicitly registered.
- Runtime status and delivery status MUST remain separate.

## Provider Boundary

The OSS backend MAY know:

- provider/connection/conversation provenance;
- canonical Ravi Chat, Message, Session, Turn, Agent, and actor context;
- neutral content blocks, safe errors, runtime events, and output targets.

It MUST NOT know hosted Organizations, Members, Bots, product Channels, Roles,
commercial policy, private endpoint schemas, or private authorization rules.

## Validation

- Wire ingress accepts once, retries across restart, and rejects conflicting
  reuse.
- Resolved ingress reuses the adapter's canonical Chat, Message, Session, and
  Agent without creating a parallel Chat.
- Concurrent accepted deliveries publish one prompt.
- Publication failure resumes from the durable receipt.
- Slack and a fixture native driver both produce backend receipts before
  prompt publication.
- Slack persists a secret-redacted bounded envelope before Socket Mode ack,
  then resumes normalization and backend acceptance after failure or restart.
- Processed provider inbox records are retained only for a bounded
  deduplication window and are pruned without removing pending work.
- Slack preserves thread, actor, file, route, subscription, and delivery
  behavior after convergence.
- Runtime readback and output correlation resolve from the accepted binding.
- Terminal delivery preserves one canonical assistant Message while recording
  the provider delivery identity needed for later channel actions.
- Sanitized, provider-classified commentary reaches the original provider
  conversation through the durable outbound ledger, survives transient
  transport failure, is not duplicated across retries, and never becomes
  part of terminal assistant output.
- Interrupted, sentinel, silent-token, heartbeat-only, no-response, and
  unknown-phase assistant content does not enter commentary delivery.

## Known Failure Modes

- Treating provider envelope acknowledgement as backend acceptance.
- Letting Slack or another adapter publish a parallel prompt directly.
- Creating a second canonical Chat for a resolved provider message.
- Deriving Session ownership from provider identity alone.
- Allowing a driver to escape its provider or Channel-instance scope.
- Retrying publication by creating another Message or Turn.
- Putting hosted product policy or entities in the public ABI.


### Bounded terminal projection and text handoff

The host MUST capture terminal event, response, time, full accepted binding and
destination before asynchronous projection work. Additional recovery MUST use
the same slot, handle, terminal latch, trace and coordinator ownership; it MUST
NOT acquire authority from a successor. Initial explicit-cancellation cleanup
retains its existing semantics. Receipt/runtime/assistant/manifest readback MUST
be consistent, and positive settlement MUST match the post-bootstrap sequence
plus one, delta/generation, terminal time/error and complete authored content.
Post-commit callbacks or notification failures MUST NOT repeat persistence.

Terminal text handoff MUST be tracked separately from notification and physical
accounting. The initial sink call MAY remain unclassified. Only the known durable
adapter's completed, typed pre-save absence with immutable output identity, key,
request fingerprint and a closed transient code permits at most two extra inline
attempts, delayed 100 then 400 ms. The first request fingerprint MUST never be
replaced; each retry MUST validate it before saving. A job-less `not_started`,
conflict, untyped exception, timeout or unknown outcome MUST NOT cause resending.
After a confirmed save, the existing outbox reconciler owns pending work.

A request-fingerprint mismatch MUST block replay without asserting that an
operation finished. Validated `unknown` evidence with `operationFinished: false`
MUST retain its full identity, actual fingerprint and uncertainty through runtime,
SDK and egress normalization, including under a different immutable caller pin.
Evidence for a completed conflicting operation MUST remain non-retryable.

Internal egress version 2 applies to both `runtime_event` and `output`.
Unsupported request versions and unknown restrictive capabilities MUST be
rejected before sink invocation. Requesters MUST reject unsupported response
versions without fallback or downgrade. A generic
`ok: true` or resolved `Promise<void>` MUST NOT mean durable save or delivery.
Only a validated known-adapter confirmation matching output/binding/target,
key and pinned request fingerprint establishes durable handoff. Published,
deferred and policy-suppressed dispositions MUST remain distinct from Slack ACK.
No executable owner predicate may cross this transport boundary.

The daemon and channel runner MUST use the same runtime bundle for normal
traffic, following the coordinated update contract in `permissions/provider-runtime`.
Stopping intake does not establish that accepted turns or egress calls have
settled. Process-online status does not establish adapter or egress readiness.
This contract does not guarantee lossless updates of work already in flight.

The TypeScript SDK MUST support output identity preparation on Node 18 without
requiring the global-WebCrypto flag, and MUST keep its common entrypoints free
of Node-only imports. Browser/edge consumers MUST provide WebCrypto through a
package resolver that selects the portable helper. The registry MUST prepare
identity before invoking a present sink, reuse that identity for handoff evidence
and confirmation, and recheck the current sink registration after asynchronous
preparation. Digest failure MUST prevent invocation, including void sinks;
`tryEmit` with no registered sink MUST remain false without requiring a digest.
