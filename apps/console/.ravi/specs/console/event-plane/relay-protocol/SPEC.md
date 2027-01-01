---
id: console/event-plane/relay-protocol
title: "Remote Control Relay Protocol"
kind: feature
domain: console
capability: event-plane
feature: relay-protocol
tags:
  - websocket
  - json-rpc
  - multiplexing
  - reconnect
  - remote-control
owners:
  - ravi-console
status: draft
normative: true
---

# Remote Control Relay Protocol

## Intent

The relay protocol gives authorized clients a typed, resumable path to a Ravi
installation while keeping the installation behind an outbound connection.
The first implementation SHOULD use TLS WebSocket. The application contract
MUST remain independent from WebSocket and any internal message broker.

## Roles

- `installation`: local Ravi process that owns execution and opens the outbound
  relay connection;
- `controller`: authorized Console, web, mobile, CLI, or service client;
- `relay`: Console boundary that authenticates, routes, multiplexes, buffers,
  meters, and audits transport activity;
- `local dispatcher`: the normal typed Ravi request/event surface receiving a
  connection origin of `remote_control`.

The relay MUST NOT execute local tools or impersonate the local dispatcher.

## Connection Flow

1. local Ravi obtains or refreshes an enrollment-scoped relay credential;
2. local Ravi opens an outbound TLS WebSocket and proves installation identity;
3. relay authenticates account, installation, enrollment, protocol version,
   and current revocation state;
4. controller authenticates through Console and obtains a short-lived,
   audience-bound relay ticket;
5. controller opens its own TLS WebSocket to the relay, which authorizes the
   controller grant and target organization/installation;
6. controller sends `initialize` for a new stream;
7. relay creates one isolated logical connection for that
   `(clientId, streamId)` and forwards messages to the local dispatcher;
8. either endpoint may close the stream without closing unrelated streams.

## Envelope

Every application message MUST carry or resolve these fields:

```text
protocolVersion
installationId
clientId
streamId
messageId
sequence
kind
organizationId
sentAt
payload
```

The relay MAY omit fields already bound cryptographically or by the active
connection from the physical frame, but its internal normalized envelope and
audit context MUST resolve them.

`kind` MUST distinguish at least:

```text
initialize
request
response
notification
error
cancel
ack
ping
pong
close
chunk
```

Application methods and payloads MUST be schema-versioned. Unknown mandatory
versions MUST fail closed with a safe compatibility error.

## Stream Isolation

- `clientId + streamId` is the logical connection key.
- A stream MUST bind exactly one installation, controller grant, organization,
  protocol version, and local connection origin.
- Only `initialize` MAY create or replace a stream.
- Messages for unknown, closed, idle, or unauthorized streams MUST be dropped
  or rejected without opening an implicit connection.
- Reinitializing the same stream MUST close the previous local logical
  connection before opening the replacement.
- Multiple streams and controllers MAY coexist on one installation connection.

## Sequence, Acknowledgement, And Cursor

- Each direction MUST use a monotonic sequence inside a stream or another
  ordering rule with equivalent deterministic dedupe.
- Receivers MUST acknowledge the highest safely accepted transport sequence.
- A sender MUST retain unacknowledged messages only inside a declared bounded
  replay window.
- Duplicate sequence/message ids MUST not be delivered twice to the local
  dispatcher.
- A reconnect MAY present a relay cursor to request replay after the last
  accepted relay frame.
- Cursor and transport ack confirm relay transport state only. They do not
  confirm Ravi Control operation persistence, canonical message acceptance,
  local action completion, approval, or terminal outcome.
- Durable work outside the replay window MUST recover from its canonical
  ledger, not from an unbounded relay buffer.

## Backpressure And Limits

The protocol MUST define and enforce:

- maximum frame and normalized message size;
- maximum chunk count and reassembled payload size;
- bounded ingress, dispatcher, and outbound queues;
- maximum concurrent streams per installation and client;
- idle timeout and heartbeat interval;
- write, initialization, and application request timeouts;
- fair-use and organization/installation/client rate limits.

When a queue is saturated, the relay or installation MUST return a typed
retryable overload result or close the affected stream. It MUST NOT grow an
unbounded buffer.

Large messages MAY be chunked. Binary attachments SHOULD use Ravi Artifacts or
another authorized blob contract and send only safe references through the
relay.

## Reconnect

- Installation reconnect uses bounded exponential backoff with jitter.
- Authentication, revocation, and protocol compatibility are checked on every
  new physical connection.
- Active logical streams MAY resume only when both endpoints and the relay
  support the cursor window and the grants remain valid.
- Reconnect MUST NOT resurrect revoked clients, installation organization
  bindings, resource grants, or expired approvals.
- A connection loss MUST update presence but MUST NOT delete durable state.

## Requests And Approvals

Remote requests MUST use Ravi-owned typed methods. A generic method that accepts
arbitrary shell text without action classification and local policy is
forbidden.

Sensitive methods MUST carry action/provenance ids and MAY trigger a local or
remote approval request. An approval response MUST bind to the exact action,
installation, organization, stream, actor, policy version, and expiry.

## Dedicated Relay Preview Method Profile

The first end-to-end delivery MUST expose only:

```text
runtime.describe
session.list
```

These methods are read-only and MUST dispatch through the canonical Ravi
runtime/session control surface. The preview MUST reject unknown methods and all shell,
tool, file, prompt, provider, approval, channel, artifact, task, and mutating
operations with a typed `method_not_allowed` or equivalent safe error.

P0 still MUST prove initialize, request, response, error, ack, heartbeat, close,
reconnect, and bounded replay semantics. It MAY defer long-running cancellation,
chunking, and sensitive approval flows until a later versioned method profile.

## Observability

Safe telemetry MAY contain:

- installation, client, stream, organization, protocol, method class, and
  request ids;
- connection transitions, queue depth, sequence/ack lag, cursor age, retries,
  timeouts, close reason, byte count, and latency;
- authorization and policy result codes.

Telemetry MUST NOT contain raw credentials, arbitrary prompts, customer
payloads, command output, file content, or unredacted tool arguments by
default.

## Compatibility

- Protocol version negotiation MUST be explicit.
- The relay SHOULD support a bounded rolling compatibility window.
- Unsupported installations MUST receive an actionable upgrade result rather
  than an opaque disconnect loop.
- Removing a method, field, or semantic requires a versioned migration and
  measured installed-base readiness.
