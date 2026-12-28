---
id: console/managed-runtime/firecracker-host
title: "Firecracker Runtime Host Checks"
kind: checks
domain: console
capability: managed-runtime
feature: firecracker-host
owners:
  - ravi-console
status: draft
normative: false
---

# Checks

## Host Checks

```bash
ls -l /dev/kvm
egrep -c '(vmx|svm)' /proc/cpuinfo
lscpu | grep -E 'Model name|CPU\\(s\\)|Virtualization'
```

- `/dev/kvm` exists.
- CPU virtualization is enabled.
- Hostd user can access only the resources it needs.
- Relay, runtime-control/hostd, Deck, and guest workloads have independent service/cgroup
  boundaries and declared host recovery headroom.
- Deck and hostd admin surfaces are loopback/private. Managed Ravi P0 requires
  no public guest or relay ingress.
- A guest SDK listener bound to its VM interface is reachable only from the
  assigned host-control route, never from the public host or another guest.

## Managed Guest Checks

- Firecracker boots an immutable Codex-only Ravi appliance.
- The guest cannot read host files outside its assigned disks.
- The guest cannot access host credentials, Deck, `/dev/kvm`, or another guest.
- Resource limits are applied.
- Firecracker runs through jailer with unique uid/gid, cgroup, network namespace,
  TAP firewall, bounded logs, persistent-state volume, and scratch quota.
- A raw Firecracker process in the host user/session cgroup or host network
  namespace is rejected as production tenant evidence.
- Bootstrap grant, `dctx_*`, `rctx_*`, and provider credentials are not present
  in logs, process arguments, reusable images, or browser payloads.
- The base rootfs digest remains immutable; machine/SSH identity is written
  only to an instance copy/overlay and Ravi state to its bound persistent disk.
- Required volatile directories are reconstructed on every guest boot before
  sandboxed systemd units reference them.
- Stop/start preserves Ravi identity and session history.
- Terminal delete cleanup removes Firecracker process, jailer, cgroup, network,
  disks according to retention, controller/bootstrap credentials, and capacity
  reservation.

## Control Plane Checks

- Hostd rejects unsigned or unauthenticated control messages.
- Console rejects bootstrap issuance without a current unexpired claim owner,
  active host placement, active Codex-compatible image, and exact VM binding.
- Bootstrap signatures verify against the public key embedded in the immutable
  appliance; private issuer material is absent from host, Deck, guest, logs,
  audit, and browser projections.
- The signed bootstrap carries only the controller claim-token hash. The
  plaintext token stays in root-only runtime-control custody, the private guest
  gate accepts it once after readiness, and successful/expired claims erase
  credential and claim files from the encrypted state volume.
- Console rejects host heartbeats from unknown hosts.
- Console can mark a host `draining` and stop new instance operation assignment.
- Console can revoke an instance controller and observe control shutdown.
- Hostd consumes Deck through its generated loopback SDK and records Deck refs
  only as provenance.
- Runtime-control consumes `@ravi-os/sdk` through the private guest boundary.
- The guest's non-loopback SDK bind uses Ravi's explicit network-listener
  authorization and remains reachable only from the assigned host-control path.
- Restarting runtime-control or Deck reconciles every non-terminal operation
  without duplicate VMs.
- Stopping or draining Deck does not stop the dedicated relay or disconnect
  ordinary local Ravi installations.
