---
id: console/ravi-control/connections
mode: checks
---

# Ravi Control Connections Checks

- Managed browser traffic reaches a guest only through Console durable work,
  runtime-control, and a private SDK context.
- Linked Ravi opens an outbound WSS connection with no public local listener.
- Enrollment is one-time, short-lived, organization-bound, possession-proven,
  and replay-safe; the installation private key never leaves the device.
- Controller and operation tickets are short-lived, audience-bound, scoped,
  nonce-protected, and revocable.
- Relay cannot mint grants, broaden authority, or become canonical chat/audit
  storage.
- Protocol negotiation, bounded frames/queues, heartbeat, ack, cursor,
  reconnect, backpressure, cancel, and close have regression tests.
- Transport ack is distinct from local acceptance and terminal outcome.
- Wrong org/installation/client, replay, expiry, overload, incompatible
  version, relay restart, installation restart, partition, and revocation fail
  safely.
- Private SDK and relay adapters emit the same product operation/activity
  semantics.
- Tailscale is absent from customer/browser authorization requirements.
- No Deck, hostd, SDK, daemon, NATS, private IP, or context key is public.
