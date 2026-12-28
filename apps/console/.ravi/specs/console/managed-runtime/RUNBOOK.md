---
id: console/managed-runtime
title: "Console Managed Runtime Runbook"
kind: runbook
domain: console
capability: managed-runtime
owners:
  - ravi-console
status: draft
normative: false
---

# Runbook

## Current Delivery

The current delivery is Codex-only Managed Ravi P0. Its canonical acceptance,
remote E2E, canary, evidence, and rollback procedures live in
`console/managed-runtime/readiness`.

The control-plane lease and `process-smoke` procedures later in this runbook are
useful foundation diagnostics. They do not prove one-click provisioning,
persistent Firecracker isolation, generated Deck SDK lifecycle, private Ravi SDK
chat, persistence, cleanup, tenant isolation, or P0 completion.

The operational path is:

```text
Console desired state/operation
  -> runtime-control/hostd claim and reconcile
  -> generated Ravi Deck SDK over loopback
  -> persistent Firecracker Ravi appliance
  -> private @ravi-os/sdk health/chat/stream/control
  -> observed state, audit, and evidence back to Console
```

## Bootstrap Host Checklist

For a new dedicated runtime host:

1. Install a supported Linux server OS with SSH key auth only.
2. Confirm the login user is non-root and sudo-capable.
3. Confirm KVM support:

```bash
ls -l /dev/kvm
egrep -c '(vmx|svm)' /proc/cpuinfo
lscpu | grep -E 'Model name|CPU\\(s\\)|Virtualization'
```

4. Confirm disk and RAID layout:

```bash
lsblk -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE
cat /proc/mdstat || true
```

5. Install host observability before running customer workloads.
6. Register the host in Console only after the host can report health and
   capacity without receiving organization-wide authority.

## Host Health

Host health SHOULD include:

- hostd version;
- kernel version;
- KVM availability;
- Firecracker/jailer version;
- CPU threads and available CPU quota;
- memory total/free/committed;
- disk total/free;
- running sandbox count;
- failed sandbox count by reason;
- last lease accepted/rejected;
- clock skew;
- network control-channel state.

## Lease Failure Triage

When a lease fails before sandbox boot:

1. Check Console audit for authorization, entitlement, quota, and placement
   denial.
2. Check host heartbeat and capacity.
3. Check whether the image is active and compatible with provider/architecture.
4. Check hostd logs for jailer, cgroup, tap, disk, or kernel errors.
5. Mark the lease failed with a safe operator message.

When a lease fails after sandbox boot:

1. Check sandbox boot logs.
2. Check runtime-agent registration.
3. Check provider process start result.
4. Check canonical terminal event: `turn.failed`, `turn.interrupted`, or
   missing terminal event.
5. Quarantine image or host if failures cluster by host/image version.

## Immediate Stop

For a security or runaway execution event:

1. Revoke the runtime lease in Console.
2. Hostd MUST stop the sandbox.
3. Hostd MUST report final cleanup state.
4. Console MUST prevent automatic retry unless an operator explicitly clears the
   incident.
5. Preserve safe forensic metadata. Do not preserve raw secrets or unredacted
   customer payloads in product logs.

## P0 Smoke

P0 smoke has two levels:

1. `process-smoke` proves the Console/API/hostd/event contract without creating
   a customer isolation boundary.
2. Firecracker smoke proves the VM sandbox boundary and is required before any
   customer workload, provider credential, shell execution, or workspace
   mutation.

`process-smoke` should prove:

- host can receive one lease;
- hostd can register host health and runtime image metadata;
- hostd can claim and validate the lease;
- hostd can emit canonical runtime events;
- terminal state completes the lease/session;
- Console receives health, lease state, safe events, and billing-ready usage
  facts.

Firecracker smoke should additionally prove:

- hostd can boot one microVM;
- runtime-agent inside the microVM can validate its lease;
- terminal state destroys the microVM and scratch state;
- Console receives health, lease state, logs, and billing-ready usage facts.

## P0 Hostd Outbound Smoke

Use this path when Console runs on Vercel. The host initiates all network
connections to Console over HTTPS; Vercel does not join the host private
network, and the OVH host does not expose a public hostd API.

1. Verify the host inventory from the runtime host. The current OVH host has
   Python 3 but not Bun/Node, so use the stdlib runner over SSH/stdin:

```bash
ssh ravi-runtime-ovh-1 \
  'python3 - inventory --hostname ravi-runtime-ovh-1' \
  < scripts/runtime-hostd-smoke.py
```

2. Run the process smoke against a migrated Console environment:

```bash
ssh ravi-runtime-ovh-1 \
  'CONSOLE_URL="https://console.ravi.bot" \
   RAVI_RUNTIME_CONTROL_TOKEN="<runtime-control-token>" \
   VERCEL_AUTOMATION_BYPASS_SECRET="<vercel-bypass-secret-if-needed>" \
   RAVI_RUNTIME_ORGANIZATION_ID="<organization-uuid>" \
   python3 - smoke --hostname ravi-runtime-ovh-1 --sandbox-id p0-smoke-1' \
  < scripts/runtime-hostd-smoke.py
```

When calling a protected `*.vercel.app` deployment URL, set
`VERCEL_AUTOMATION_BYPASS_SECRET` so the runner sends
`x-vercel-protection-bypass`. This bypasses Vercel Deployment Protection only;
it does not bypass Cloudflare rules on custom domains such as
`console.ravi.bot`.

The smoke command MUST NOT print the plaintext lease token. It should print only
host id, image id, lease id, managed runtime session id, sandbox id, driver, and
terminal status.

For local development against a local Console checkout, the equivalent Bun
runner is:

```bash
CONSOLE_URL="http://localhost:3000" \
RAVI_RUNTIME_CONTROL_TOKEN="<runtime-control-token>" \
RAVI_RUNTIME_ORGANIZATION_ID="<organization-uuid>" \
bun run runtime-hostd smoke --sandbox-id p0-local-smoke-1
```

Expected result:

- `runtime_hosts` has a heartbeat for `ravi-runtime-ovh-1`;
- `runtime_images` has an active `ravi-runtime-hostd:p0-smoke` image record;
- `runtime_leases` reaches `completed`;
- `managed_runtime_sessions` reaches `completed`;
- `managed_runtime_events` contains canonical events ending in `turn.complete`;
- no plaintext `ravi_rlt_` token appears in logs, summaries, or persisted
  product rows.

## P0 Console API Smoke

Before hostd exists, the Console-side contract can be smoke-tested with the
internal runtime API. These endpoints require `RAVI_RUNTIME_CONTROL_TOKEN`
unless noted otherwise.

1. Register a host:

```bash
curl -sS -X POST "$CONSOLE_URL/api/internal/runtime/hosts/register" \
  -H "authorization: Bearer $RAVI_RUNTIME_CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "provider": "ovh",
    "displayName": "ravi-runtime-ovh-1",
    "hostname": "ravi-runtime-ovh-1",
    "region": "bhs",
    "environment": "development",
    "placementClasses": ["p0", "firecracker", "x86_64"],
    "capacity": { "vcpu": 16, "memoryMb": 65536 },
    "health": { "kvm": "unknown" }
  }'
```

2. Register an image:

```bash
curl -sS -X POST "$CONSOLE_URL/api/internal/runtime/images/register" \
  -H "authorization: Bearer $RAVI_RUNTIME_CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name": "ravi-runtime",
    "version": "p0",
    "architecture": "x86_64",
    "baseOs": "ubuntu",
    "kernelRef": "manual-p0",
    "rootfsRef": "manual-p0",
    "digest": "sha256:manual-p0",
    "status": "active",
    "providerSupport": { "codex": true }
  }'
```

3. Request a lease. The response returns `leaseToken` once:

```bash
curl -sS -X POST "$CONSOLE_URL/api/internal/runtime/leases/request" \
  -H "authorization: Bearer $RAVI_RUNTIME_CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "organizationId": "<uuid>",
    "imageId": "<runtime-image-uuid>",
    "hostId": "<runtime-host-uuid>",
    "runtimeProvider": "codex",
    "sessionKey": "agent:ravi-agents-cloud:main",
    "limits": { "vcpus": 2, "memoryMb": 4096, "wallClockSeconds": 1800 }
  }'
```

4. Claim and validate the lease with the lease token:

```bash
curl -sS -X POST "$CONSOLE_URL/api/internal/runtime/leases/claim" \
  -H "content-type: application/json" \
  -d '{ "leaseToken": "<plaintext-once>", "hostId": "<runtime-host-uuid>", "sandboxId": "p0-smoke-1" }'

curl -sS -X POST "$CONSOLE_URL/api/internal/runtime/leases/validate" \
  -H "content-type: application/json" \
  -d '{ "leaseToken": "<plaintext-once>", "sandboxId": "p0-smoke-1" }'
```

5. Emit one terminal managed runtime event:

```bash
curl -sS -X POST "$CONSOLE_URL/api/internal/runtime/events" \
  -H "content-type: application/json" \
  -d '{
    "leaseToken": "<plaintext-once>",
    "sandboxId": "p0-smoke-1",
    "events": [
      {
        "sourceEventId": "p0-smoke-terminal",
        "eventType": "turn.complete",
        "sequence": 1,
        "severity": "info",
        "safePayload": { "smoke": true }
      }
    ]
  }'
```

The DB MUST contain the lease hash, managed runtime session, and managed
runtime event, but MUST NOT contain the plaintext lease token.
