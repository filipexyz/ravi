---
id: console/event-plane/relay-protocol
mode: checks
---

# Relay Protocol Checks

- Installation uses an outbound authenticated TLS connection.
- Controller and installation never need a direct network path.
- Only `initialize` opens a `(clientId, streamId)` logical connection.
- Every stream binds one installation, client grant, organization, and protocol
  version.
- Multiple clients and streams remain isolated on one physical connection.
- Per-stream sequence and message-id dedupe prevent duplicate dispatcher input.
- Ack and cursor recovery resend only bounded unacknowledged transport data.
- Transport ack is distinct from durable acceptance and action completion.
- Queue, frame, message, chunk, stream, timeout, and rate limits are enforced.
- Saturation returns typed overload or closes the affected stream without
  unbounded memory growth.
- Ping/pong, idle cleanup, reconnect backoff, cursor expiry, and revocation on
  reconnect have focused tests.
- Unknown versions and mandatory fields fail closed with actionable errors.
- Remote connection origin is visible to local policy.
- Sensitive actions require typed methods, provenance, authorization, and local
  policy/approval.
- Safe telemetry contains no raw credentials or customer payloads.
- Dedicated Relay Preview permits only `runtime.describe` and `session.list`.
- P0 rejects every unknown, mutating, shell, tool, file, prompt, provider,
  approval, channel, artifact, and task method with a typed safe error.
- P0 proves initialize, request, response, error, ack, heartbeat, close,
  reconnect, and bounded replay without claiming deferred
  chunk/cancel/approval behavior.
