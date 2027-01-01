---
id: console/event-plane/dedicated-relay
mode: runbook
---

# Dedicated Ravi Relay Runbook

## Initial Host Inventory

The first host is addressed operationally by an SSH alias (`<host>` below). Its
hostname or provider id MUST NOT enter a product API.

Use a read-only inventory before planning capacity:

```bash
ssh <host> \
  'hostname; uname -srmo; nproc; free -h; lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS; df -h /; test -e /dev/kvm && echo kvm=available; command -v firecracker; command -v jailer; ss -lntup'
```

Record the inventory with the capacity plan, outside this repository. The
host needs KVM, Firecracker and jailer; no container runtime is required by the
service layout.

Workloads left from earlier work on the host MUST be drained and removed through
a separate explicit cleanup task, and MUST be absent from relay capacity
evidence.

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

## Event Plane Controller Account

The controller unit (`deploy/event-plane-controller/event-plane-controller.service`)
runs as the system account `ravi-event-plane`, not as the operator's login user.
It is a system unit, so every path in it is literal under
`/var/lib/ravi-event-plane` (the home specifier would resolve to root's home).

Fresh host:

```bash
sudo useradd --system --home-dir /var/lib/ravi-event-plane --shell /usr/sbin/nologin ravi-event-plane
sudo install -d -o ravi-event-plane -g ravi-event-plane -m 0700 \
  /var/lib/ravi-event-plane/.ravi/event-plane-controller \
  /var/lib/ravi-event-plane/.ravi/secrets/event-plane-controller \
  /var/lib/ravi-event-plane/.ravi/secrets/event-plane-p0/nsc \
  /var/lib/ravi-event-plane/.local/bin
```

Then place `controller.env` (from `controller.env.example`) and the controller,
`nsc` and `nats` binaries under that home. The controller refuses to start, with
a JSON line `status=error` and exit 1 before its loop, unless four entries are
set: `RAVI_EVENT_PLANE_ROLLOUT_MODE` (`p0_synthetic_only`),
`RAVI_EVENT_PLANE_NATS_SERVERS` (exactly three servers of the cell; there is no
default, so an empty value fails with
`controller_ravi_event_plane_nats_servers_required`),
`RAVI_EVENT_PLANE_CONTROL_TOKEN_FILE` and `RAVI_EVENT_PLANE_CELL_ID`. Replace
the example values of the last three (the `*.example.internal` names and
`replace-with-console-cell-id`). Four files are not created by this runbook and
must be provisioned before the first start: the control token file, the cell's
CA (`.ravi/secrets/event-plane-p0/tls/ca.crt`), the system credentials
(`.ravi/secrets/event-plane-p0/creds/sys-admin.creds`) and the NSC state under
`.ravi/secrets/event-plane-p0/nsc`. A missing token file does not stop the
start: each iteration fails reading it and the loop goes on. Fix ownership and
modes before enabling the unit (`install -d` only sets them on the last directory of each
path, and copied files keep root as owner):

```bash
sudo chown -R ravi-event-plane:ravi-event-plane /var/lib/ravi-event-plane
sudo chmod 0700 /var/lib/ravi-event-plane /var/lib/ravi-event-plane/.ravi /var/lib/ravi-event-plane/.ravi/secrets
sudo chmod 0600 /var/lib/ravi-event-plane/.ravi/event-plane-controller/controller.env
```

The three `ReadWritePaths=` directories of the unit must exist before the first
start: if one is missing, systemd cannot set up the service namespace and the
unit fails to start.

Host that already runs the controller as another login user (for example the
image's default user):

1. `sudo systemctl stop event-plane-controller.service`;
2. create the account as above;
3. move that user's `~/.ravi/event-plane-controller`,
   `~/.ravi/secrets/event-plane-controller`, `~/.ravi/secrets/event-plane-p0` and
   `~/.local/bin/{ravi-event-plane-controller,nsc,nats}` to the same paths under
   `/var/lib/ravi-event-plane`, then `sudo chown -R ravi-event-plane:ravi-event-plane /var/lib/ravi-event-plane`;
4. rewrite the paths in `controller.env` to `/var/lib/ravi-event-plane/...`, and
   add `RAVI_EVENT_PLANE_NATS_SERVERS` with the cell's three servers if the old
   file relied on the controller's former built-in default: this version has
   none, and without it the unit fails at start with
   `controller_ravi_event_plane_nats_servers_required` and restarts in a loop;
5. install the new unit, `sudo systemctl daemon-reload`, start it, and confirm
   in `journalctl -u event-plane-controller.service` that the controller
   reports a reconciliation (no `status=error` line) before removing the old
   copies.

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
