---
id: console/event-plane/dedicated-relay
mode: why
---

# Why

## Why A Dedicated Long-Lived Relay

Remote control needs connections that live independently from request/response
serverless invocations. Vercel remains a strong Console control plane, but a
socket pinned to one Function still ends at that Function's duration limit and
multiple connections may land on separate instances:

- <https://vercel.com/kb/guide/do-vercel-serverless-functions-support-websocket-connections>
- <https://vercel.com/docs/functions/limitations>

A dedicated process gives Ravi explicit control over connection lifecycle,
draining, resource limits, protocol rollout, data location, and enterprise
deployment without changing the application protocol.

## Why Not Make Durable Objects Canonical

Cloudflare Durable Objects with WebSocket Hibernation are technically suitable
and inexpensive. They are not the canonical first deployment because the
current enterprise direction values provider portability, regional placement,
dedicated cells, and the option to run inside customer infrastructure.

The protocol remains deployable on Durable Objects later. No Durable Object
namespace, object id, location hint, or hibernation primitive belongs in the
Ravi contract.

## Why Share The Runtime Host For P0

The current host already has KVM, Firecracker, jailer, Deck, sufficient CPU,
memory, RAID1 storage, and very low trusted-service load. Sharing it makes the
first experiment fast and inexpensive.

This is not the final availability topology. Relay and execution use separate
services, slices, credentials, ports, and failure boundaries so the relay can
move to a redundant pair without changing Console or Ravi clients.

## Why The Relay Does Not Run In Firecracker

Firecracker protects the host from untrusted tenant execution. The relay is a
trusted shared infrastructure process that must remain available while
sandboxes boot, drain, crash, or upgrade. Putting the relay in a microVM would
add lifecycle coupling without improving tenant isolation.

## Why Deck Is A Driver, Not The Product Boundary

Deck already provides host inspection, image/template metadata, VM intents,
Firecracker lifecycle commands, a loopback gateway, OpenAPI, and a generated
TypeScript client. Reusing that host-local machinery avoids a second
Firecracker implementation.

Console policy, organization authorization, pairing, and billing do not belong
in Deck. Hostd translates product leases into bounded Deck operations; Deck
never interprets product authority.

## Why Relay Follows Managed Ravi P0

The first product outcome is one-click creation and use of a managed Ravi.
Runtime-control already shares a private host boundary with the Firecracker
guest and can use `@ravi-os/sdk` without a public rendezvous service.

Managed Ravi first proves the Ravi-owned connection, identity, authorization,
stream, revocation, and audit contract with the `private_ravi_sdk` adapter. The
relay then carries that same contract to Ravi installations outside managed
infrastructure. This sequencing avoids making Deck/Firecracker depend on relay
availability while preserving relay as the next important transport delivery.

## Alternatives

### Vercel-Native WebSocket Plus Shared Pub/Sub

Rejected as the canonical long-lived relay because function rotation and
cross-instance rendezvous add reconnect and shared-state complexity to the core
path.

### Cloudflare Durable Objects

Retained as a valid transport adapter, not selected as the canonical enterprise
deployment.

### One Monolithic Host Process

Rejected. Relay, hostd, Deck, and sandboxes have different trust, lifecycle,
resource, and availability requirements.

### Kubernetes On The First Host

Deferred. One bare-metal P0 does not need a cluster control plane. systemd and
cgroup v2 provide the required service lifecycle and resource boundaries while
the public contract remains scheduler-neutral.
