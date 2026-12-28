---
id: console/managed-runtime/firecracker-host
title: "Firecracker Runtime Host"
kind: feature
domain: console
capability: managed-runtime
feature: firecracker-host
tags:
  - runtime
  - firecracker
  - kvm
  - sandbox
  - hostd
owners:
  - ravi-console
status: draft
normative: true
---

# Firecracker Runtime Host

## Intent

The Firecracker runtime host is the first isolated execution substrate for
Console Managed Runtime.

It runs `ravi-runtime-control`/`ravi-runtime-hostd`, which reconciles
Console-managed instance desired state through the existing generated Ravi Deck
SDK as isolated Firecracker microVMs. Deck is the required P0 driver.

For Managed Ravi P0, one Firecracker microVM is one persistent Ravi installation
and managed-instance execution boundary. It is not a per-turn disposable
sandbox. It is still not the Ravi Cloud control plane, channel plane,
remote-control relay, or durable owner of organization policy and cloud secrets.

## Boundary

Hostd owns host-local orchestration only:

- host registration, health, capacity, and draining;
- lease admission and local reservation;
- execution-driver selection and invocation;
- reconciliation of driver state into canonical lease/session events;
- terminal cleanup verification and quarantine;
- local sandbox logs;
- safe usage and health reporting.

The selected host-local driver owns the bounded mechanics delegated by hostd,
including Firecracker process lifecycle, jailer setup, cgroup limits, TAP/network
setup, rootfs/kernel/image resolution, stop, and destroy. Hostd MUST verify the
driver result and MUST NOT assume a successful API response proves cleanup.

Hostd MUST NOT own:

- organization authorization;
- billing policy;
- provider credential selection;
- project membership;
- agent permissions;
- long-term runtime session continuity;
- channel/WhatsApp routing policy.

## Relationship To Deck

Deck is the preferred P0 Firecracker execution driver because it already owns
host inspection, image/template metadata, VM intents, launch plans, lifecycle
commands, a loopback gateway, OpenAPI, and TypeScript client generation.

Hostd SHOULD consume the generated Deck SDK over loopback. It MUST NOT shell out
to user-controlled Deck commands, expose the Deck daemon publicly, or pass
browser/CLI/organization credentials to Deck.

Deck owns no Console product authority. It receives a bounded driver request
derived from an already authorized lease and returns host-local status. Console
and hostd remain authoritative for lease identity, organization/project scope,
capacity admission, policy, audit, usage, terminal state, and quarantine.

Deck and every Firecracker driver MUST satisfy this specification's jailer,
unique uid/gid, cgroup, network namespace, firewall, resource, log, and cleanup
requirements before customer execution. A raw Firecracker process in the host
user/session cgroup and host network namespace is lab evidence only.

## Relationship To Managed Instances

A P0 managed runtime instance is materialized as one persistent Firecracker
microVM containing one full Ravi installation. Its persistent volume carries
bounded Ravi state and workspace data across clean stop/start and guest reboot.
The immutable rootfs remains replaceable.

Later versions MAY support these additional shapes without changing ownership:

- per-turn sandbox for provider execution;
- per-tool sandbox for risky command/filesystem work;
- per-session sandbox for short-lived smoke tests or specialized providers;
- operator-only lab sandbox for P0 validation.

The P0 guest runs Ravi daemon, Ravi-local NATS, the private Ravi SDK gateway, the
initial agent/session, and Codex dependencies. It MUST NOT run Omni, WhatsApp
session management, organization-global NATS, Console auth, billing policy,
cloud sync authority, Deck, hostd, or long-lived cloud secret custody.

Long-lived Ravi session identity belongs to Ravi and is projected by the managed
runtime/control plane. A Deck VM id, host id, process id, provider thread id, or
image digest MUST NOT be used as product identity.

## Host Requirements

The first production-like host class SHOULD be a dedicated bare-metal KVM host.

Minimum host requirements for P0:

- x86_64 Linux host;
- `/dev/kvm` available;
- hardware virtualization enabled;
- 8+ CPU threads;
- 32+ GB RAM;
- NVMe storage;
- SSH key access;
- non-root operational user;
- host firewall;
- Sentry/log forwarding or equivalent error telemetry.

The initial OVH RISE-S class with AMD Ryzen 7 9700X, 16 threads, 64 GB RAM, and
NVMe RAID1 is suitable for P0 exploration. That specific host name or IP MUST
NOT become a product API contract.

## HostD Control Channel

Hostd/runtime-control SHOULD maintain an outbound claim/report/reconcile
connection to Console. The guest connection is private and uses
`@ravi-os/sdk`. A public relay is a later independent adapter, not a P0
dependency.

When Console runs on Vercel, hostd MUST use an outbound HTTPS pull/report model
or a separate persistent runtime-control Worker. Vercel/serverless functions
MUST NOT be assumed to run Tailscale, WireGuard, host-local daemons, or direct
private RPC to Firecracker hosts.

Permitted boundaries:

- Tailscale or WireGuard private network for operator bootstrap;
- mTLS for direct service-to-service connections;
- a provider tunnel or access adapter when it preserves the same Ravi-owned
  identity and policy boundary.

Hostd MUST authenticate Console before accepting a lease. Console MUST
authenticate hostd before sending lease payloads.

Hostd MUST NOT expose a public unauthenticated REST API.

P0 MAY include a `process-smoke` hostd driver to validate the Console lease and
event path before Firecracker image work is complete. That driver MUST NOT run
customer workloads, provider credentials, shell execution, or untrusted tool
execution.

## Lease Payload

For persistent P0 instances, hostd receives only bounded operation/bootstrap
data:

```json
{
  "operationId": "uuid",
  "organizationId": "uuid",
  "projectId": "uuid|null",
  "managedRuntimeInstanceId": "uuid",
  "desiredState": "running",
  "runtimeProvider": "codex",
  "runtimeModel": "gpt-5.4|null",
  "imageRef": "runtime-images/ravi-runtime:2026-05-31",
  "limits": {
    "vcpus": 2,
    "memoryMb": 4096,
    "diskMb": 16384,
    "wallClockSeconds": 1800
  },
  "networkPolicyRef": "default-restricted",
  "bootstrap": {
    "payloadBase64": "signed-exact-bytes",
    "signatureBase64": "ed25519-signature",
    "credentialClaimToken": "plaintext-runtime-control-custody-only"
  }
}
```

Runtime-control MUST treat all bootstrap material as sensitive. It MAY pass only
the exact signed payload and signature to the guest through a root-only metadata
drive, vsock, or another bounded first-boot channel. The plaintext controller
claim token remains in root-only runtime-control custody and MUST NOT enter the
guest bootstrap media or Deck state. The grant MUST be instance/VM/image/host
bound, single-use, and expire within 10 minutes. None of the material may be
written to world-readable files or logs.

The signing private key remains in Console secret custody. Deck receives only
the exact signed payload and signature for the current claim. The appliance
contains only the matching Ed25519 public key.

## Sandbox Shape

Each P0 managed Ravi guest SHOULD contain:

- minimal Linux rootfs;
- Ravi daemon, local NATS, SDK gateway, and supervised first-boot service;
- Codex CLI/runtime dependencies;
- no host credentials;
- no channel credentials;
- no Console database credentials;
- a bounded local-first Ravi database on an encrypted persistent volume;
- no persistent host mounts by default;
- writable scratch disk/overlay plus explicit persistent state volume;
- metadata channel for bootstrap config;
- private guest-control interface for the Ravi SDK.

The SDK gateway MAY bind all guest interfaces so hostd can reach it through the
dedicated TAP and MAY set Ravi's explicit network-listener authorization flag,
but the guest network namespace and host firewall MUST make that listener
private to the assigned host-control path. It MUST NOT be routed from the
public interface or another guest.

The guest MUST validate first boot and establish unique Ravi identity before
Codex execution or readiness.

The immutable image MUST NOT contain reusable Ravi, Deck, Console, SSH, machine,
or Codex identity. Codex auth is injected or brokered after authorization and is
never captured into a reusable image.

## Lifecycle

```text
Console create operation
  -> runtime-control claims operation
  -> hostd reserves capacity
  -> generated Deck SDK creates Firecracker intent + jail resources
  -> Console signs one claim/host/image/instance/VM-bound bootstrap
  -> runtime-control writes exact bytes into the root-only Deck inbox
  -> generated Deck SDK prepares/starts Firecracker + jailer
  -> guest consumes one-time first-boot grant
  -> Ravi identity/state/initial agent are created
  -> Ravi daemon + private SDK gateway become healthy
  -> runtime-control presents its one-time token to the host-only claim gate
  -> guest returns the narrow controller credential once and erases claim state
  -> runtime-control stores only root-local credential material + opaque Console ref
  -> runtime-control validates the permanent controller identity through `self.whoami`
  -> short-lived Ravi Control operation contexts validate list/read/chat/stream access
  -> Console observes ready
  -> user sessions run persistently
  -> stop/restart preserves persistent state
  -> delete revokes control, stops/destroys VM, and verifies cleanup
  -> hostd reports terminal operation and releases capacity
```

Hostd MUST release local capacity only when stop/delete cleanup reaches its
declared terminal boundary.

If cleanup fails, hostd MUST mark the sandbox quarantined and report degraded
health until an operator resolves it.

## Resource Limits

Every lease MUST define resource limits.

Hostd MUST enforce at least:

- vCPU count;
- memory;
- scratch disk size;
- wall-clock timeout;
- process count or cgroup pids limit where feasible;
- network policy;
- maximum event/log output.

P0 MAY start with coarse egress policy, but customer traffic MUST NOT run until
network egress can be explicitly constrained and audited.

Network policy MUST be evaluated per lease. Possession of a managed runtime
instance token or host-local network route MUST NOT imply unrestricted outbound
egress from a sandbox.

## Image Policy

Runtime images MUST be immutable by version and digest.

Hostd MUST NOT pull or run an image that Console marks disabled.

Image metadata SHOULD declare:

- architecture;
- kernel ref;
- rootfs ref;
- provider support;
- Ravi runtime-agent version;
- installed provider CLI versions;
- creation timestamp;
- digest.

Rolling an image to production SHOULD be separate from building it.

## Observability

Hostd MUST report:

- host health heartbeat;
- capacity snapshot;
- lease accepted/rejected;
- sandbox boot started;
- sandbox boot failed;
- runtime-agent connected;
- runtime-agent failed;
- provider process started;
- terminal state observed;
- sandbox cleanup succeeded/failed;
- host degraded/draining state.

Driver events MUST identify a Ravi-owned driver kind/version and MAY include a
safe Deck VM ref as provenance. A Deck ref, Firecracker process id, socket path,
or sandbox id MUST NOT replace host, lease, managed-instance, or session
identity.

Every event MUST include host id, lease id when available, sandbox id when
available, severity, timestamp, and safe metadata.

## Acceptance Criteria

- Hostd can reject an instance operation when capacity is unavailable.
- Runtime-control/hostd imports the generated Deck SDK and can call it over
  loopback without exposing Deck publicly.
- Hostd can boot one jailer-contained persistent Firecracker microVM from an
  active immutable Codex-only Ravi image.
- The guest consumes one single-use bootstrap grant and establishes unique Ravi
  identity before provider execution.
- The guest exposes the Ravi SDK only over the private control boundary and can
  preserve agent/session state across clean stop/start.
- The guest can run without Omni, organization-global NATS, Console DB
  credentials, channel credentials, or baked provider secrets.
- Cleanup independently verifies and removes the VM process, jailer, cgroup,
  network namespace, disks according to retention, controller/bootstrap
  credentials, and capacity reservation.
- One hundred lifecycle cycles leave no orphaned host resource.
- Restarting, draining, or failing Deck does not stop the independent Ravi relay
  or disconnect ordinary local Ravi installations.
- Logs and telemetry do not expose bootstrap grants, Deck/Ravi context keys, or
  provider secrets.
- All additional gates in `console/managed-runtime/readiness` pass before the
  host accepts customer-shaped workloads.
