---
id: console/managed-runtime/readiness
title: "Managed Ravi Readiness Runbook"
kind: runbook
domain: console
capability: managed-runtime
feature: readiness
owners:
  - ravi-console
status: draft
normative: false
---

# Managed Ravi Readiness Runbook

## Evidence Packet

For every stage, record:

- Console, runtime-control, Deck, Ravi SDK/runtime, image, and Codex versions;
- Deck registry hash and image digest;
- environment and host capacity profile;
- test/run/drill id, start/end time, operator, and result;
- redacted correlation ids for instance, operation, VM, installation, session,
  and turn;
- failures, accepted limitations, rollback result, and linked artifacts.

Never include plaintext `dctx_*`, `rctx_*`, bootstrap tokens, provider
credentials, prompts, raw tool payloads, private guest addresses, or host paths.

## P0A Appliance Evidence

The accepted P0A validation on 2026-07-15 used:

- logical image digest
  `sha256:7398ab2dd9b0f11b3396a5423f34e43b9ed5f5ab6021b41adc97e70df7775b49`;
- rootfs SHA-256
  `51ccbf33f25ef9cf3eddd82f7b09e6523453f02a7cfe70bf014d62a88110ed95`;
- Linux kernel `6.1.176`, Ravi `3.260712.2` at revision `073599c`,
  Bun `1.3.3`, NATS Server `2.12.5`, and Codex CLI `0.144.0`;
- a hygiene report with zero findings, provenance, and SPDX 2.3 SBOM;
- two independent clones reaching readiness in 5 and 7 seconds;
- one clean reboot preserving machine, SSH, installation, controller, image,
  state marker, and one-time grant consumption;
- Firecracker fail-closed cases for `bootstrap_missing`,
  `bootstrap_expired`, `bootstrap_image_digest_mismatch`, and
  `bootstrap_replayed`.

The versioned implementation lives under `scripts/runtime-appliance`. The task
evidence packet contains only safe JSON/metadata; private signing/debug keys,
guest controller credentials, and disposable state disks MUST be removed after
capture.

This evidence advances `ravi_appliance_p0a`; it does not satisfy
`deck_orchestration_p0b`. Raw Firecracker runs in the operator cgroup/network
remain lab-only.

## Stage Advancement

1. Update the canonical stage in `console/managed-runtime/readiness`.
2. Link every newly accepted criterion to evidence.
3. Run focused spec checks and roadmap data tests.
4. Update planning and delivery percentages separately.
5. Update and visually verify `sites/core-planning` on desktop and mobile.
6. Publish `/planejamento` only after the canvas and spec revision agree.
7. Record rollback or rejected evidence rather than lowering a gate silently.

When diagnosing reboot readiness, distinguish `readiness_failed` from
provisioning `failed`. The former is retryable after dependencies recover; the
latter requires operator diagnosis and MUST NOT be promoted by reboot. Verify
the clock fallback through HTTPS and do not add UDP/123 to the guest egress
allowlist.

## P0 Remote E2E

Run against Console production or a production-shaped remote environment and a
real dedicated Firecracker host. Do not substitute a local process driver.

Before the first canary in an organization whose billing plan does not include
Managed Runtime, grant `console.managed_runtime` through the authenticated,
audited admin entitlement endpoint with an operator-visible rollout reason.
Do not change the billing plan or write the entitlement row directly.

1. Use an authorized internal organization and create a uniquely named managed
   Ravi through the same Console API used by UI.
2. Observe one idempotent operation through desired-state persistence,
   runtime-control claim, Deck VM creation/start, first boot, Ravi SDK readiness,
   and Console ready state.
3. Confirm image/bootstrap hygiene and that no secret canary appears in product
   or operator surfaces.
4. Send a unique prompt from Console and collect canonical stream events until
   terminal state.
5. Reload Console and verify the same Ravi session history.
6. Start a second turn, interrupt it, and verify terminal interrupted state.
7. Stop and start the instance; verify identity and history continuity.
8. Restart runtime-control and Deck; verify reconciliation and no duplicate VM.
9. Run a backup and restore drill into a replacement VM:
   - record only the bounded Console `backupRef`, source VM, digest, size, and
     timestamp;
   - verify a ready backup stops, snapshots, and resumes the instance, while a
     stopped backup leaves it stopped;
   - reject the backup ref from a different instance and organization;
   - stop the source instance and restore the accepted ref;
   - verify the replacement has a new Deck VM id/generation, machine id, SSH
     fingerprint, network allocation, and controller context;
   - verify managed-instance, installation, initial-agent, session, and history
     continuity;
   - verify the pre-restore controller context no longer authorizes a request
     and the replacement finishes stopped.
10. From a second organization, run negative read/control attempts against all
    exposed surfaces.
11. Delete the instance and verify VM, process, jailer, cgroup, network, state,
    credential, every P0 backup, and capacity cleanup according to retention.
12. Verify the deleted installation/context cannot reconnect or accept a
    prompt.

For session/chat validation, use only the public Console product boundary and
the outbound runtime-control service. Do not call the guest gateway, Deck
gateway, private VM address, or controller claim endpoint from the browser or
Vercel.

An operator MAY enqueue an emergency `start`, `stop`, `restart`, or `retry`
through the admin-token-protected lifecycle endpoint when a verified Deck
recovery leaves Console desired/observed state out of sync. The endpoint MUST
use the normal operation ledger, a system actor, an explicit bounded reason,
idempotency, failed-auth rate limiting, `no-store`, and audit. It MUST reject
deleted or unbound instances and incoherent lifecycle actions. It MUST NOT
invoke Deck directly, accept prompt content, expose guest/controller details,
or count as the public product E2E.

1. Record the current Console session-event cursor.
2. Enqueue one prompt with a unique idempotency key; verify a second request
   with the same key returns the existing command.
3. Check encrypted-at-rest command/event structure without printing decrypted
   content or key material in operator output.
4. Resume the Console event stream from the recorded cursor and verify a user
   message, runtime progress, assistant response, and terminal turn event.
5. Reload session history and verify the same response without another send.
6. Start a bounded long turn, enqueue interrupt, and verify interrupted state.
7. Restart runtime-control during a non-destructive sync and prove claim
   recovery. Do not use a send command for this crash drill until the Ravi SDK
   returns an execution receipt suitable for exactly-once recovery.
8. Rotate the controller credential, validate the new context, and prove the
   old context no longer authorizes a request.

The validation report records public ids, timestamps, states, counts, and safe
failure codes. It MUST NOT record prompts, responses, context keys, bearer
tokens, guest addresses, host filesystem paths, or provider credentials.

### Automated production harness

Run the versioned harness from the Console checkout while Chrome has an active
AuthKit session in the internal organization and the dedicated host SSH alias
is reachable:

```bash
bun scripts/managed-runtime-readiness.ts
```

The harness uses a temporary same-origin Chrome tab only as the authenticated
Console user boundary. It does not read or export browser cookies, WorkOS
tokens, local databases, or response content. It calls the same project APIs
as the product UI and uses SSH only for bounded host/service/Deck evidence.

The default scenario creates a unique instance, proves create idempotency,
waits for private Ravi SDK readiness, sends a real Codex prompt, verifies the
answer using an in-memory marker, reloads history, interrupts a controlled
turn, exercises stop/start, restarts runtime-control and Deck, performs ready
and stopped backups, rejects an unknown backup, restores into a replacement
VM, rotates the controller, deletes the instance, and proves capacity cleanup.
Failure triggers a best-effort asynchronous delete before the harness exits.

Evidence is written mode `0600` under
`.ravi/evidence/managed-runtime/<run-id>.json`. A runtime guard rejects
sensitive keys, bearer/context values, private addresses, and host paths before
persisting the packet. Prompt and response values are never written; only
their SHA-256 markers, event types/counts, bounded states, public ids, timings,
and digests are retained.

Optional configuration:

```bash
MANAGED_RAVI_PROJECT_REF=core \
MANAGED_RAVI_HOST=ravi-runtime-ovh-1 \
MANAGED_RAVI_CONSOLE_ORIGIN=https://console.ravi.bot \
bun scripts/managed-runtime-readiness.ts
```

An authentication redirect is a preflight failure and MUST occur before any
instance mutation. Sign in through the normal Console flow and rerun; never
replace this with copied browser credentials or direct database authority.

## Codex Provider Broker

Managed Ravi P0 uses a dedicated host service modeled on the OpenAI Codex
`responses-api-proxy`. Store the OpenAI credential as a root-owned systemd
credential and expose only its file path to the dedicated broker process. Do
not place the credential in the VM, runtime-control environment, Deck state,
Console, or a command argument.

The broker reads the atomic runtime-control registry, accepts only active VM
source addresses, serves a bounded `GET /health`, and forwards only exact
`POST /v1/responses` requests after replacing caller authorization. Install a
host firewall rule that exposes port 7443 only through managed VM veth devices.

Before starting or restarting a VM, runtime-control MUST activate its source
binding. Stop and delete MUST revoke it before the guest can execute more
provider calls. After deployment, validate unknown-source rejection, upstream
credential health, one real Codex response, provider-key revocation, registry
revocation, and absence of body/header content in logs.

## Runtime-control Deployment

The accepted host service is `ravi-managed-runtime-control.service`. Deploy a
single bundled Console revision under `/opt/ravi-runtime-control/releases`,
atomically repoint `/opt/ravi-runtime-control/current`, and install generated
SDK artifacts under `/var/lib/ravi-runtime-control/sdk/deck` and
`/var/lib/ravi-runtime-control/sdk/ravi`.

The service reads two mode-`0600` environment files:

- `/etc/ravi-runtime-control/deck.env` contains the loopback Deck gateway and
  its generated-SDK context;
- `/etc/ravi-runtime-control/runtime-control.env` contains the Console control
  token and non-secret placement/runtime settings documented in
  `deploy/managed-runtime-control/runtime-control.env.example`.

Never pass either credential on a process argument. After install or upgrade:

1. run the focused runtime-control tests and build the Bun artifact from the
   committed revision;
2. verify both generated SDK directories match their source registries;
3. run `systemd-analyze verify` on the unit;
4. restart the service and confirm `active`, host heartbeat, and an empty claim
   tick before creating customer state;
5. exercise create through Console and verify the service claims the durable
   operation rather than invoking a host-only validation script;
6. inspect only safe structured logs; they contain event/action/operation ids
   and bounded codes, never tokens, context keys, private endpoints, prompts,
   or raw provider output.

Rollback repoints `current` to the prior compatible runtime-control artifact and
restarts the service. Do not roll back across an incompatible Console, Deck
registry, appliance image, or Ravi SDK matrix.

## Canary

Before advancing beyond internal preview:

- run one managed Ravi for at least 24 hours;
- exercise chat and history periodically;
- restart runtime-control, Deck, and the guest separately;
- rotate the controller context and Codex credential;
- perform one snapshot and one restore drill;
- keep capacity below the declared 80 percent test ceiling;
- confirm no critical/high security finding or unresolved orphan remains.

## Rollback

Rollback MUST support independent controls:

1. disable new instance creation;
2. disable new prompt/control tickets;
3. drain one runtime host;
4. quarantine one image version;
5. revoke one instance controller context;
6. revert Console/runtime-control/Deck/image to the last compatible matrix;
7. preserve local Ravi state long enough for safe stop, export, or restore.

Rollback MUST NOT require deleting every instance or exposing Deck/guest admin
surfaces publicly.
