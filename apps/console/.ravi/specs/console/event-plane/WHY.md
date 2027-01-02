---
id: console/event-plane
mode: why
---

# Why The Relay Is A Transport

## Why Outbound WSS

Ravi runs on laptops, private servers, and customer networks behind NAT. An
outbound TLS WebSocket makes an enrolled installation reachable without a
public local listener, inbound firewall change, shared VPN, or direct SDK
exposure.

## Why Not A Reverse Proxy

The relay forwards a bounded typed application protocol between separately
authenticated endpoints. It does not expose arbitrary local HTTP, ports, or a
direct network path. Local Ravi remains the executor and authorization boundary.

## Why A Long-Lived Dedicated Service

Console remains on Vercel for request/response UI, policy, tickets, and durable
operations. The installation rendezvous needs long-lived connection lifecycle,
backpressure, heartbeat, and reconnect independent from one serverless
invocation. The first relay therefore runs on dedicated infrastructure while
the product protocol stays provider-neutral.

## Why It Follows Canonical Chat And Access

A relay built first would carry the current `sessions.send` fake chat and an
incomplete permission model. Proving canonical messages, dual authorization,
operation grants, and activity over the existing private managed adapter gives
the relay a stable contract instead of letting transport define product
semantics.

## Why No Shared Organization NATS

Giving every installation credentials to an organization broker couples
product identity to accounts, subjects, clusters, and signing-key operations.
It increases credential and noisy-neighbor risk before solving basic remote
control. A narrow outbound relay is sufficient. Brokers may exist internally
later without becoming an application contract.

## Why Inbox And Mail Stay Separate

Agent Inbox and Ravi Mail have their own business records, retention, and user
semantics. Ravi Control operations already have a durable operation ledger and
canonical chat has local Ravi state plus an encrypted Console mirror. Neither
Inbox nor Mail is needed to establish a remote-control connection.

## Why Not Tailscale As Product Transport

Tailscale is useful for operator host access. It does not replace Ravi
actor/resource authorization, is awkward for browser product traffic, and
couples customer tenancy to one private network. It stays an infrastructure
diagnostic boundary.

## Reference

The Codex app-server separation of thread, turn, item, request, response, and
notification is a protocol design reference. Ravi keeps its own identity,
authorization, installation, and product models.
