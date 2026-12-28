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

For a candidate host (`<host>` is its SSH alias), the read-only inventory path is:

```bash
ssh <host> 'hostname; uname -a; id; ls -l /dev/kvm; egrep -c "(vmx|svm)" /proc/cpuinfo; command -v firecracker; command -v jailer; free -m | sed -n "1,2p"; df -h / | tail -1'
```

P0-ready signals:

- the non-root operational user (`<usuario-ssh>`) is in group `kvm`;
- `/dev/kvm` exists;
- virtualization count is greater than zero;
- `firecracker` and `jailer` exist in `/usr/local/bin`;
- host has enough CPU, memory, and disk for P0 exploration.

The isolated Managed Ravi Deck path uses its own loopback port,
`/var/lib/ravi-deck-managed`, and `/srv/ravi-deck-managed`; it must not replace
any gateway or VM already running on the host.

Any microVM that does not run in the production jailer/cgroup/netns shape makes
the host suitable only for a trusted lab. Do not run tenant code until the
production sandbox checks pass, and retire such workloads through a separate
cleanup task before using the host for relay capacity evidence.

## Deck Boundary

Deck MUST remain loopback/private:

```bash
ssh <host> \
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
ssh <host> \
  'CONSOLE_URL="https://console.ravi.bot" \
   RAVI_RUNTIME_CONTROL_TOKEN="<runtime-control-token>" \
   VERCEL_AUTOMATION_BYPASS_SECRET="<vercel-bypass-secret-if-needed>" \
   RAVI_RUNTIME_ORGANIZATION_ID="<organization-uuid>" \
   python3 - smoke --hostname <host> --sandbox-id p0-smoke-1' \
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
