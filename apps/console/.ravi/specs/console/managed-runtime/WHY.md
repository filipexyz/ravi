---
id: console/managed-runtime
title: "Console Managed Runtime Why"
kind: why
domain: console
capability: managed-runtime
owners:
  - ravi-console
status: draft
normative: false
---

# Why

## Why Managed Runtime Is Placement, Not Provider

The existing Ravi runtime already separates host semantics from execution
engines. Claude, Codex, and Pi are providers behind one canonical event stream.
If cloud execution became a new provider, it would duplicate queueing,
permissions, traces, session continuity, tool policy, and response delivery.

The cleaner model is:

```text
provider = what engine runs
placement = where it runs
```

This keeps local Ravi and managed Ravi compatible while allowing Console to own
commercial placement decisions.

## Why Firecracker First

The target product needs enterprise isolation for untrusted code, tools,
provider CLIs, shell commands, repo checkouts, customer secrets, and eventually
browser/channel actions.

Containers are useful for packaging, but they are not the isolation boundary we
want to sell. Firecracker microVMs give a stronger VM boundary while staying
light enough for many short-lived agent sessions on one dedicated host.

For the first product delivery, Firecracker is also the persistent installation
boundary: one microVM contains one full Ravi. This gives the user a simple
mental model and gives operators a concrete lifecycle, persistence, isolation,
and cleanup unit. Per-turn nested sandboxes may follow, but they should not
delay the first usable managed Ravi.

## Why Codex Only First

The first delivery must prove one complete managed-Ravi path, not a provider
matrix. Codex-only constrains image contents, credential onboarding, health
checks, runtime behavior, support, and acceptance evidence. Provider neutrality
is preserved in the product model; additional providers advance only after the
Codex path is operational.

## Why Reuse Both SDKs

Ravi Deck already has a generated typed SDK for host readiness, images,
templates, and VM lifecycle. Ravi already has `@ravi-os/sdk` for agent/session
state, prompt delivery, history, canonical SSE streaming, and runtime controls.

The managed-runtime service should orchestrate these two existing authorities.
Rebuilding a Deck client in Console or creating a second agent-control protocol
would duplicate contracts and make drift inevitable.

## Why Relay Later

Managed Ravi shares a private host boundary with runtime-control, so it can use
the Ravi SDK without first deploying a public rendezvous service. The relay is
still necessary for linked Ravi installations outside managed infrastructure.
A Ravi-owned connection abstraction keeps it close without making it a blocker
for one-click managed instances.

## Why Not Proxmox First

Proxmox is useful for operator-managed VMs, lab hosts, and long-lived
infrastructure. It is not the right product primitive for per-session
sandboxes:

- VM lifecycle is heavier;
- API and network exposure become another admin surface;
- multi-tenant scheduling would be product code wrapped around Proxmox anyway;
- per-session image and lease control is more direct with Firecracker.

Proxmox MAY remain an operator tool, but managed runtime should not depend on it
as the customer-facing execution abstraction.

## Why Hostd

The Console web runtime should not manipulate KVM, tap devices, jailers, cgroups,
or host filesystems directly.

`ravi-runtime-hostd` creates a narrow host-local authority boundary:

- Console decides whether a lease is allowed.
- Hostd decides whether the local machine can safely run it.
- The sandbox gets only the short-lived lease context.

## Why Keep This Out Of OSS For Now

Managed runtime includes host scheduling, billing, quota policy, enterprise
security posture, private networking, image rollout, and customer isolation.
Those are Ravi Cloud product concerns.

The OSS repo may eventually learn how to request or consume a public managed
runtime contract, but only after the Console-side contract is stable and the product owner
approves any public boundary change.
