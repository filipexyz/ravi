---
id: console/ravi-control
mode: why
---

# Why Ravi Control

## Why A Dedicated Organization Workspace

The governed resource is a Ravi installation, not a project, VM, provider
thread, or channel. Teams need one place to understand identity, access,
conversation, capability, operations, connection, and activity. Project scope
is useful as a filter or binding, but it cannot be the parent of every Ravi.

Keeping the first workspace inside the existing Console app reuses WorkOS,
organization switching, access helpers, audit, feature gates, and deployed API
infrastructure. A separate frontend is unjustified until independent release or
isolation requirements exist.

## Why Canonical Chat Comes First

`sessions.send` is session-to-session control traffic. Ravi intentionally wraps
it as system information; using it for a human chat creates the wrong actor,
history, unread, reply, stream, and authorization semantics. Building more UI
on that path would fossilize the defect.

Ravi already owns canonical chats, actors, messages, session bindings, and
scoped streams. Ravi Control must use that surface before relay or broad
capability work.

## Why One Organization Per Installation

A single installation trust domain keeps local credentials, policies, agents,
activity, and revocation understandable. Humans can switch organizations with
one login. Making one installation multi-tenant would require cross-org local
policy, data partitioning, secret custody, audit, and failure isolation before
the core product is stable.

## Why Dual Authorization

Console knows team membership and product policy. Local Ravi knows the actual
agent, tools, files, providers, and current local permission ceiling. Neither
authority has enough information alone. Their intersection preserves local
control while making team governance enforceable and explainable.

## Why Private SDK Before Relay

Managed Firecracker installations already have a private, auditable path through
runtime-control and `@ravi-os/sdk`. It can prove correct chat, identity, access,
and operations without waiting for a new transport. The relay can then expose
the same accepted contract to linked installations.

## Why No Organization NATS Or Inbox Dependency

Remote interaction does not require giving every installation credentials to a
shared broker. A bounded outbound relay solves reachability without making
broker topology part of product identity. Agent Inbox and Mail are separate
delivery products and are not prerequisites for Ravi Control chat or runtime
governance.

## Why Seven Areas

The seven-area model follows operator questions rather than implementation
components: what is healthy, who can I talk to, what agents can do, what is
running, how it is connected, who may act, and what happened. Runtime and
capability details remain contextual instead of becoming redundant top-level
pages.
