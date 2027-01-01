---
id: console/event-plane
mode: checks
---

# Ravi Relay Checks

- Relay is a provider-neutral transport under `console/ravi-control`, not a
  product authority, durable ledger, or reverse proxy.
- Linked Ravi connects outbound with no public local SDK/daemon/NATS listener,
  firewall exception, VPN, shell, or raw HTTP tunnel.
- One installation and every stream resolve exactly one organization.
- Enrollment, connection identity, controller ticket, and operation grant are
  separate, scoped, short-lived/revocable capabilities.
- Relay cannot mint grants, broaden local authority, execute actions, or store
  canonical chat/content/audit.
- Protocol initialization, typed frames, versions, bounds, sequence, ack,
  cursor, backpressure, heartbeat, cancel, reconnect, and close pass.
- Transport ack is distinct from local acceptance and terminal outcome.
- Durable Ravi Control operations exist before eligible disconnected delivery.
- Agent Inbox, Ravi Mail, agent-to-agent communication, and organization NATS
  are absent from relay prerequisites and fallback behavior.
- Wrong org/installation/controller, enrollment replay, ticket replay/expiry,
  incompatible version, overload, partition, restart, and revoke fail safely.
- Safe telemetry contains no content, credentials, keys, grants, private
  endpoints, tool payloads, or secret-shaped data.
- Relay activation follows `console/ravi-control/readiness` and starts with a
  read-only method profile.
