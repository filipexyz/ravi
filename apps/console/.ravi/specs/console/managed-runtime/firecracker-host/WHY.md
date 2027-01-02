---
id: console/managed-runtime/firecracker-host
title: "Firecracker Runtime Host Why"
kind: why
domain: console
capability: managed-runtime
feature: firecracker-host
owners:
  - ravi-console
status: draft
normative: false
---

# Why

## Why Dedicated KVM Host

Managed agents need to run shell commands, provider CLIs, repo operations, and
future toolchains with strong isolation. A dedicated KVM host gives direct
control over virtualization, resource limits, and scheduling without depending
on a cloud serverless runtime that was not designed for long-lived agent
processes.

## Why Firecracker Instead Of Containers

Containers are a packaging tool, not the desired customer isolation boundary.
Firecracker provides VM isolation with lower overhead than traditional VMs. In
P0 it is the persistent one-Ravi-per-instance boundary; later it may also serve
short-lived or warm execution sandboxes beneath a managed Ravi.

## Why Hostd Pull/Outbound Control

Hosts are easier to secure when they initiate outbound control connections
instead of exposing administrative APIs publicly. This also fits private network
or provider-neutral relay deployment.

## Why Hostd Uses Deck

Hostd should own Console leases, capacity, reconciliation, and audit rather than
reimplement Firecracker. Deck already owns the host-local VM vocabulary,
templates, images, lifecycle, gateway, and generated SDK. Making Deck a driver
keeps low-level VM mechanics reusable while preventing host concerns from
becoming Console product identity.

## Why Deck Is Not The Relay

Deck availability follows VM maintenance and execution lifecycle. Remote control
for an ordinary local Ravi must remain available when Deck is stopped, draining,
or broken. The dedicated relay is therefore a separate trusted service and never
depends on Deck.

## Why Not Everything Runs In Firecracker

Firecracker is the isolation boundary for untrusted execution, not a generic
packaging layer for trusted host infrastructure. Relay, hostd, Deck, ingress,
and telemetry need independent lifecycle, host access, and recovery. Putting
them inside tenant-style microVMs would add coupling without improving the
customer execution boundary.

## Why Image Immutability

Runtime debugging becomes impossible if a host can run mutable images under the
same version. Immutable image refs plus digests allow reproducible incidents,
safe rollback, and clear billing/support attribution.
