---
id: console/event-plane/dedicated-relay
mode: runbook
---

# Dedicated Ravi Relay Runbook

## Initial Host Inventory

The first host is addressed operationally as `ravi-runtime-ovh-1`. Its hostname
or provider id MUST NOT enter a product API.

Use a read-only inventory before planning capacity:

```bash
ssh ravi-runtime-ovh-1 \
  'hostname; uname -srmo; nproc; free -h; lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS; df -h /; test -e /dev/kvm && echo kvm=available; command -v firecracker; command -v jailer; ss -lntup'
```

Observed on 2026-07-15:

- AMD Ryzen 7 9700X, 16 logical CPUs, 64 GiB RAM;
- two NVMe devices in RAID1, about 475 GiB usable;
- KVM, Firecracker, and jailer available;
- Deck active on loopback port 7317;
- no container runtime required by the current service layout;
- legacy Event Plane controller and three NATS microVMs still running;
- runtime hostd inactive.

The legacy NATS controller/VMs are historical work from the retired shared-NATS
direction. Drain and remove them only through a separate explicit cleanup task.
They MUST be absent from relay capacity evidence.

## Desired Service Layout

```text
ravi-relay-ingress.service   public TLS :443 or loopback behind host proxy
ravi-relay.service           long-lived WSS relay
ravi-runtime-hostd.service   outbound Console lease/capacity agent
deck.service                 loopback-only Firecracker driver
ravi-telemetry.service       safe logs/metrics export
```

Required relationships:

- relay ingress MAY require `ravi-relay.service`;
- relay MUST NOT require Deck or hostd;
- hostd MAY require Deck only for Firecracker-backed leases;
- draining Deck MUST leave relay health green;
- stopping relay MUST leave Deck and active sandbox cleanup operable.

## Network Boundary

Before relay admission:

1. expose only TLS port 443 publicly;
2. keep Deck, hostd admin, Firecracker API sockets, metrics, and debug listeners
   on loopback or the private operator network;
3. disable password and root SSH login;
4. restrict SSH to the operator path where feasible;
5. install host firewall rules before VM TAP interfaces are created;
6. deny VM access to the host, metadata addresses, and other VM networks by
   default;
7. verify no Console, DB, channel, or relay signing secret is available inside
   a sandbox.

## P0 Deployment Sequence

1. capture baseline CPU, memory, disk, sockets, and legacy processes;
2. create separate service users and `ravi-platform.slice` limits;
3. deploy the relay binary/config by immutable revision;
4. configure TLS hostname and health without exposing internal admin routes;
5. install only public verification material; keep signing authority in
   Console-approved custody;
6. enable a feature flag for named synthetic/internal installations only;
7. connect one real local Ravi outbound;
8. pair one controller and execute `runtime.describe` and `session.list`;
9. run isolation, reconnect, restart, revocation, and capacity profiles;
10. collect immutable evidence and clean all synthetic grants/tickets/sessions.

## Deck Integration Sequence After Relay P0

1. harden Deck execution with jailer, unique uid/gid, cgroup v2, netns, TAP
   firewall, disk/log limits, and deterministic cleanup;
2. run Deck gateway on loopback only;
3. generate and pin the Deck TypeScript client from its OpenAPI registry;
4. have hostd reserve capacity and create a lease;
5. have hostd call Deck through the loopback SDK;
6. pass lease-scoped bootstrap through vsock or bounded metadata;
7. boot one runtime-agent and connect it using the same relay protocol;
8. verify terminal cleanup and that no long-lived installation credential
   remains in an ephemeral sandbox.

## Relay Incident Triage

Inspect in order:

1. public TLS and upgrade status;
2. ticket signature, audience, expiry, nonce, and protocol version;
3. installation/controller grant and revocation state;
4. relay process health, file descriptors, memory, CPU, queue depth, and
   connection count;
5. stream sequence, ack, cursor, close code, and reconnect state;
6. local Ravi runner and dispatcher policy;
7. Console audit correlation.

Do not inspect raw prompts, method payloads, file content, or command output as
the default diagnostic path.

## Rollback

Relay rollback MUST be safe because it is not the durable ledger:

1. disable new ticket issuance/admission for the affected build;
2. disconnect or drain active relay sessions with a safe close reason;
3. roll back the service revision or stop the relay;
4. verify local Ravi continues operating locally;
5. verify Ravi Control durable operations reconcile independently from relay
   connection state;
6. preserve safe audit, metrics, and failure evidence;
7. do not roll back Console organization or installation identity merely to
   remove relay reachability.
