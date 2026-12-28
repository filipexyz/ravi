---
id: console/managed-runtime
title: "Console Managed Runtime Checks"
kind: checks
domain: console
capability: managed-runtime
owners:
  - ravi-console
status: draft
normative: false
---

# Checks

## Contract Checks

- Cloud placement does not create a new runtime provider id.
- Managed Ravi P0 is Codex-only.
- One managed instance maps to one persistent Ravi installation in one
  Firecracker microVM.
- Managed instance desired state, observed state, operation, Deck VM
  provenance, Ravi installation, agent, and session identity remain distinct.
- Managed runtime events use the canonical Ravi runtime event vocabulary.
- Runtime-control/hostd consumes the existing generated Ravi Deck SDK and keeps
  Console instance, operation, capacity, policy, audit, and cleanup authority.
- Runtime-control consumes generated `@ravi-os/sdk` canonical
  chat/session/stream/interrupt methods and does not shell out to Ravi or read
  guest state directly.
- Human chat uses canonical actor/chat/message ingress and never
  `sessions.send` or `[System] Inform`.
- Product code uses the Ravi-owned connection abstraction with
  `private_ravi_sdk` for P0 and `remote_relay` later.
- Managed Runtime is the provisioning substrate for `managed` installations in
  `console/ravi-control`; it is not a separate team-governance product.
- Agent Inbox, agent-to-agent communication, centralized NATS/JetStream, and the
  relay are not P0 dependencies.
- The dedicated relay remains independent from hostd, Deck, and Firecracker.
- Lease tokens are stored only as hashes after issuance.
- Browser responses never include host admin URLs, private guest addresses,
  host credentials, lease/bootstrap tokens, `dctx_*`, `rctx_*`, provider keys,
  raw SDK responses, or raw guest logs.
- Runtime-control cannot create a VM without one authorized idempotent Console
  operation and desired state.
- Project-scoped Console endpoints list, create, inspect, and mutate only
  authorized managed instances and return asynchronous safe projections.
- The create endpoint persists one instance and one `create` operation
  atomically, returns `202`, and replays the original result for the same key.
- Runtime-control claim/report endpoints require the protected control bearer,
  use bounded claim leases, reject stale claim owners, and never return a raw
  credential or endpoint reference.
- Runtime-control placement binds an active Console host and Codex-compatible
  immutable image atomically with the operation claim and rejects later drift.
- Placement-aware claiming skips operations owned by another host, permits the
  owning host to clean up and maintain instances across image revisions without
  rewriting their image binding, and prevents an incompatible oldest operation
  from starving compatible work. Provisioning still requires an exact image.
- `POST /api/internal/runtime/bootstrap/issue` accepts only the current
  unexpired placed `create`/`retry` claim, derives all policy-bearing fields
  from Console state, and signs exact bytes with the configured Ed25519 key.
- Bootstrap issuance returns no private signing key, Ravi/Deck context,
  provider credential, browser cookie, private endpoint, or customer payload;
  audit stores only safe ids, expiry, key id, and digests.
- Bootstrap issuance returns a separate one-time controller claim token only to
  runtime-control, while signed guest bytes contain only its hash. Wrong,
  expired, and replayed claims fail closed; a successful private claim erases
  guest credential material and host token custody before readiness is reported.
- The WorkOS browser-auth proxy allows `/api/internal/runtime/**` to reach the
  runtime-control bearer boundary instead of redirecting service requests to
  interactive login.
- Instance desired state and observed state are persisted independently, and
  every lifecycle mutation creates or reuses one durable operation.
- Revoked instance/controller authority stops new control and quarantines or
  stops the guest according to policy.
- `POST /api/internal/runtime/leases/request` is the only P0 endpoint that
  returns a plaintext lease token for the legacy lease smoke path.
- `POST /api/internal/runtime/leases/validate` authenticates by hashing the
  presented lease token and never returns it.
- `POST /api/internal/runtime/events` records bounded safe payloads and uses
  source event ids for idempotency when available.
- Managed runtime provenance can be attached to runtime traces through
  `managed_runtime_instance_id`, `runtime_lease_id`, and `sandbox_id`.
- `bun run runtime-hostd smoke` completes one outbound-only process smoke
  without printing the plaintext lease token.
- `process-smoke` is accepted only as a control-plane smoke driver and never as
  managed-instance, Deck, SDK, persistence, cleanup, or customer isolation
  evidence.
- Hostd smoke MAY send `x-vercel-protection-bypass` when
  `VERCEL_AUTOMATION_BYPASS_SECRET` is present, but MUST NOT print or persist
  that bypass secret.

## Security Checks

- Host admin/control API is not publicly reachable without a protected boundary.
- Console internal runtime control endpoints require
  `RAVI_RUNTIME_CONTROL_TOKEN` or a stronger private service boundary.
- `/dev/kvm` exists and is not world-readable.
- Hostd does not run with more privileges than needed.
- Firecracker uses jailer, unique uid/gid, cgroup v2, netns, firewall, and
  explicit CPU, memory, disk, pids, network, log, and restart limits.
- Deck stays loopback/private and is accessed with a narrow generated-SDK
  context.
- Guest Ravi gateway stays on the private host/guest control boundary and is
  accessed with a narrow per-instance/session child context.
- Immutable images and snapshots contain no reusable machine, Ravi, Deck,
  Console, SSH, or Codex identity/credential.
- First-boot grants are single-use, instance/VM/image/host bound, and expire
  within 10 minutes.
- Provider credentials are short-lived or brokered.
- Logs and Sentry events contain no raw provider keys, Omni keys, WorkOS tokens,
  WhatsApp auth state, lease/bootstrap tokens, Deck/Ravi context keys, or
  customer secrets.
- Cross-org/project lifecycle, SDK, stream, backup/restore, and delete checks
  fail without metadata leakage.

## Managed Ravi P0 Validation

Before customer traffic:

```bash
bun run typecheck
bun run lint
bun run build
```

Runtime host validation should additionally prove:

```bash
bun test scripts/runtime-hostd.test.ts
ssh ravi-runtime-ovh-1 'python3 - inventory --hostname ravi-runtime-ovh-1' < scripts/runtime-hostd-smoke.py
ls -l /dev/kvm
egrep -c '(vmx|svm)' /proc/cpuinfo
```

The existing control-plane and process smokes remain supporting evidence.
Managed Ravi P0 is not complete until every gate in
`console/managed-runtime/readiness` passes against a production-shaped remote
host, including one-click create, generated Deck SDK lifecycle, private Ravi SDK
chat/stream/interrupt, persistence, backup/restore, reconciliation, cross-tenant
negative tests, 100-cycle cleanup, 24-hour canary, and rollback.
