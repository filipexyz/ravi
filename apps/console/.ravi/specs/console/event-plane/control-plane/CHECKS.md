---
id: console/event-plane/control-plane
mode: checks
---

# Relay Control Plane Checks

- Ravi Control installation/organization binding, connection enrollment,
  client grant, relay session, and stream checkpoint are separate Ravi-owned
  records.
- Provider/shard ids are provenance, never product identity.
- Enrollment verifies account, installation proof, version, and revocation.
- API key, CLI, browser, relay, and pairing credentials are not interchangeable.
- Relay credentials are scoped, short-lived, rotated, and stored safely.
- Installation and controller upgrade tickets have separate audiences, are
  single-use, expire within 60 seconds in P0, and bind installation, account,
  protocol, policy, and allowed organization context.
- Relay verification uses rotated public material and does not query Postgres
  for every live frame.
- Immediate revocation uses an independently authenticated internal control
  path and closes matching live sessions inside the declared RTO.
- Pairing is explicit, short-lived, single-use, and does not imply org/action
  permission.
- Controller clients can be listed and narrowly revoked.
- One installation may have multiple explicit org grants while each stream has
  exactly one authorized org context.
- Membership/permission changes invalidate affected future streams/actions.
- Presence is not used as durable delivery proof.
- Reconciliation detects revoked, expired, unsupported, absent, and orphaned
  state and repairs idempotently.
- Operator mutations are authorized, reasoned, request-id tagged, and audited.
- Public diagnostics contain no credentials or raw payloads.
