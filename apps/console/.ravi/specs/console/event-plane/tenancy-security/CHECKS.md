---
id: console/event-plane/tenancy-security
mode: checks
---

# Remote Control Security Checks

- Every stream resolves exactly one server-authorized organization.
- Payload, local project name, cached UI selection, or subject prefix never
  determines authorization.
- Multi-org installation grants remain independent.
- Controller pairing, organization permission, relay method permission, and
  local execution permission are separate checks.
- CLI, installation, relay, pairing, controller, and local provider credentials
  cannot be substituted for one another.
- Pairing expires, is single-use, respects workspace policy, and can be revoked.
- Revocation is tested at stream, client, org-grant, enrollment, installation,
  and membership levels, including active and reconnecting streams.
- Sensitive methods are typed; no unaudited raw shell/network tunnel exists.
- Payload and resource limits contain one noisy client/installation.
- TLS is required and no application E2E claim is made without evidence.
- Logs, Sentry, audit, tasks, and diagnostics contain no credentials or raw
  customer payloads.
- Managed and local runtimes follow identical tenant authorization rules.
