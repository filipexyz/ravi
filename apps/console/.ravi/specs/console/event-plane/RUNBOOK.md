---
id: console/event-plane
mode: runbook
---

# Ravi Relay Runbook

## Connection Triage

1. Resolve organization, installation, connection, controller, and current
   cell assignment using opaque product ids.
2. Verify installation enrollment/key state and controller ticket audience,
   scope, expiry, nonce, and policy version.
3. Verify protocol/method negotiation and safe close reason.
4. Inspect heartbeat age, sequence/cursor, bounded queue depth, backpressure,
   and reconnect attempts.
5. Correlate the Ravi Control operation and local acceptance/outcome. Do not
   infer success from a WebSocket acknowledgement.

## Common Failures

- `enrollment_rejected`: verify one-time grant expiry, organization binding,
  possession proof, replay, and key mismatch.
- `ticket_rejected`: verify actor/resource scope, audience, policy version,
  nonce, and revocation.
- `protocol_incompatible`: stop unsupported methods and show upgrade guidance.
- `backpressure`: reject/admit according to bounded limits; do not buffer
  unbounded frames or amplify retries.
- `cursor_gap`: pause mutations, reconcile durable operation/local state, and
  resume only from accepted cursor evidence.
- `installation_offline`: show last-seen age; queue only explicitly eligible
  TTL-bound Ravi Control operations.

## Revocation

Revoke the controller, installation, or policy binding in Console, reject new
tickets immediately, close affected streams, and require new enrollment after
installation identity compromise. Preserve safe operation/activity evidence.

## Relay Incident

- Disable new admission or the affected method profile.
- Keep Console read paths and local Ravi operation available.
- Drain or restart the cell with bounded reconnect jitter.
- Reconcile Ravi Control operations and canonical local state after recovery.
- Do not route customer traffic through Tailscale, public SDK, NATS, or a raw
  reverse proxy as an emergency shortcut.

## Evidence Safety

Capture source revision, cell/config profile, opaque ids, protocol version,
safe close/failure code, sequence/cursor age, queue metrics, retries, and timing.
Never capture prompts, message bodies, tool payloads, credentials, grants,
private keys, endpoints, or customer files.
