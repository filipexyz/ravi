---
id: console/managed-runtime/firecracker-host
title: "Firecracker Runtime Host Runbook"
kind: runbook
domain: console
capability: managed-runtime
feature: firecracker-host
owners:
  - ravi-console
status: draft
normative: false
---

# Runbook

## Host Verification

Use these checks after OS install:

```bash
hostname
uname -a
ls -l /dev/kvm
egrep -c '(vmx|svm)' /proc/cpuinfo
lscpu | grep -E 'Model name|CPU\\(s\\)|Virtualization'
lsblk -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE
```

Expected:

- `/dev/kvm` exists;
- virtualization count is greater than zero;
- disk layout is known;
- login is through a non-root user with sudo.

For the initial OVH host, the read-only inventory path is:

```bash
ssh ravi-runtime-ovh-1 'hostname; uname -a; id; ls -l /dev/kvm; egrep -c "(vmx|svm)" /proc/cpuinfo; command -v firecracker; command -v jailer; free -m | sed -n "1,2p"; df -h / | tail -1'
```

Observed P0-ready signals:

- user `ubuntu` is in group `kvm`;
- `/dev/kvm` exists;
- virtualization count is greater than zero;
- `firecracker` and `jailer` exist in `/usr/local/bin`;
- host has enough CPU, memory, and disk for P0 exploration.

Observed on 2026-07-15:

- Deck gateway is active on `127.0.0.1:7317`;
- three legacy Event Plane NATS microVMs are running;
- their raw Firecracker processes are in the host user session cgroup and host
  network namespace rather than the production jailer/cgroup/netns shape;
- `ravi-runtime-hostd` is not active.

The isolated Managed Ravi Deck path uses `127.0.0.1:7417`,
`/var/lib/ravi-deck-managed`, and `/srv/ravi-deck-managed`; it must not replace
the observed legacy gateway or its running VMs.

This state is suitable only for a trusted lab. Do not run tenant code until the
production sandbox checks pass. Retire the legacy NATS microVMs through a
separate cleanup task before using the host for relay capacity evidence.

## Deck Boundary

Deck MUST remain loopback/private:

```bash
ssh ravi-runtime-ovh-1 \
  'systemctl status deck --no-pager; ss -lntp | grep 7317; deck host status --json'
```

Expected:

- Deck reports KVM/Firecracker host readiness;
- gateway listener is loopback only;
- hostd uses the generated Deck SDK rather than arbitrary shell commands;
- Deck credentials are not browser, CLI, organization, or relay credentials.

For one sandbox, verify process containment rather than trusting VM state alone:

```bash
cat /proc/<firecracker-pid>/cgroup
readlink /proc/<firecracker-pid>/root
readlink /proc/<firecracker-pid>/ns/net
grep -E '^(Uid|Gid|NoNewPrivs|Seccomp)' /proc/<firecracker-pid>/status
```

Expected:

- dedicated cgroup and network namespace;
- jail/chroot rather than host root;
- unique unprivileged uid/gid;
- no-new-privileges and seccomp enabled.

## Process Smoke Before Firecracker

Before booting a microVM, validate the outbound control path from the host:

```bash
ssh ravi-runtime-ovh-1 \
  'CONSOLE_URL="https://console.ravi.bot" \
   RAVI_RUNTIME_CONTROL_TOKEN="<runtime-control-token>" \
   VERCEL_AUTOMATION_BYPASS_SECRET="<vercel-bypass-secret-if-needed>" \
   RAVI_RUNTIME_ORGANIZATION_ID="<organization-uuid>" \
   python3 - smoke --hostname ravi-runtime-ovh-1 --sandbox-id p0-smoke-1' \
  < scripts/runtime-hostd-smoke.py
```

This proves host registration, image registration, lease request, claim,
validation, managed runtime event ingest, and terminal state. It does not prove
VM isolation or Firecracker cleanup.

## Host Hardening Before Hostd

Before hostd is installed:

1. Disable password SSH login.
2. Keep root SSH login disabled.
3. Update packages.
4. Enable firewall with only required management/control ports.
5. Install telemetry.
6. Create a dedicated hostd user.
7. Add only the minimum groups/capabilities needed for KVM and networking.

## Hostd Debug

When hostd exists, standard debug should be:

```bash
systemctl status ravi-runtime-hostd
journalctl -u ravi-runtime-hostd -n 200 --no-pager
```

If a sandbox fails:

1. Check lease status in Console.
2. Check host capacity and degraded state.
3. Check Firecracker process and jailer logs.
4. Check runtime-agent startup logs.
5. Check whether a canonical terminal event reached Console.

## Drain Host

To remove a host from scheduling:

1. Mark host `draining` in Console.
2. Do not assign new leases.
3. Wait for running leases to complete or expire.
4. Revoke remaining leases if needed.
5. Mark host `disabled` only after sandbox cleanup is complete.
