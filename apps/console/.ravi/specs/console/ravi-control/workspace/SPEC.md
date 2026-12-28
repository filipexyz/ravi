---
id: console/ravi-control/workspace
title: "Ravi Control Workspace"
kind: feature
domain: console
capability: ravi-control
feature: workspace
tags:
  - ravi-control
  - ui
  - organizations
  - tanstack
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Workspace

## Route And Shell

Ravi Control MUST be an organization-level workspace at `/org/control` in the
existing Console application. It MUST use the active organization as its trust
boundary and MAY use project as a filter or narrower binding.

The first delivery MUST reuse Console auth, organization switching, feature
access, project access helpers, audit, and TanStack data primitives. It MUST NOT
introduce a separate deployment or microfrontend.

The workspace SHOULD use a quiet, dense operational layout:

- persistent organization context;
- installation switcher with health and kind;
- seven-area navigation;
- main work surface;
- contextual approval/activity affordance when relevant.

It MUST NOT use a marketing hero, card-in-card composition, or implementation
terminology such as VM, context key, relay shard, private IP, or provider thread
as the primary information architecture.

## Seven Areas

### Overview

Show installation identity, kind, health, desired/observed lifecycle, version,
connection age, policy drift, active incidents, backups, updates, capacity, and
pending approvals. Lifecycle, backup/restore, and version controls live here or
in an installation details drawer.

### Chat

Show canonical conversations, agent selection, messages, live turn state,
structured tool/approval timeline items, interrupt, and bounded history. It
MUST follow `console/ravi-control/chat`.

### Agents

Show local agents and their effective profile, model, Ravi Apps, skills, tools,
commands, health, and authority. Capability details are contextual to an agent;
there is no separate top-level Capabilities page.

### Operations

Show active and recent sessions, goals, tasks, workflows, automations, runtime
and lifecycle operations, retries, approvals, progress, and terminal evidence.
It MUST distinguish desired state from imperative work.

### Connections

Show managed private SDK or linked relay presence, enrollment, compatibility,
safe health, reconnect/revoke, channels, and routes. Infrastructure internals
remain in operator diagnostics, not the normal product surface.

### Access

Show team roles, resource bindings, grants, approval rules, denials,
break-glass state, and permission explain. It MUST NOT present raw local
capability strings as the primary team UX.

### Activity

Show the correlated operational and audit timeline, filters, policy decisions,
approvals, local enforcement, incidents, and export. Sensitive content follows
separate encrypted retention and is absent from safe activity by default.

## Discovery And Navigation

- A user MUST see only installations they may discover.
- Project-limited users MUST see only mapped installations even when they are
  organization members.
- Search, counts, filters, recent items, activity, and deep links MUST enforce
  the same resource scope.
- A deep link to a hidden installation MUST use the same safe not-found denial
  semantics as an absent installation.
- Installation selection MUST persist only inside the active organization and
  MUST reset when organization context changes.
- Feature modules MUST be driven by signed compatibility/capability state and
  current permission, not assumptions about the installed Ravi version.

## State Design

Every area MUST define stable loading, empty, offline, stale, degraded,
incompatible, denied, approval-required, error, and ready states. A stale
projection MUST show its age. A command accepted by Console MUST not be rendered
as succeeded until terminal local evidence exists.

TanStack Query SHOULD own server state and invalidation. TanStack Table/Virtual
SHOULD be used for dense activity/operation lists when needed. Local UI state
MUST NOT become product authority.

## Responsive And Accessible Behavior

- Desktop keeps installation and area context visible without wasting the
  first viewport on explanatory content.
- Mobile preserves all operations through compact navigation and sheets; text,
  actions, and statuses MUST not overlap or overflow.
- Familiar actions use icons with accessible labels/tooltips.
- Focus order, keyboard navigation, reduced motion, contrast, and live-region
  announcements MUST support chat, approvals, and operation updates.
- Fixed controls use stable dimensions so live status does not shift layout.

## First Slice

The first product slice MAY expose only Overview, Chat, Operations, and
Activity as functional areas, provided all seven destinations and their
delivery state are represented honestly. It MUST NOT fake capability or relay
support.
