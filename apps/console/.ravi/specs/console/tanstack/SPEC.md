---
id: console/tanstack
title: "Console TanStack Stack"
kind: capability
domain: console
capability: tanstack
tags:
  - tanstack
  - frontend
owners:
  - ravi-console
status: draft
normative: true
---

# Console TanStack Stack

## Intent

Ravi Console SHOULD use the TanStack ecosystem as the default toolkit for stateful product UI.

The default rule is: if TanStack has a mature package for the UI/data concern, prefer it before adding a competing library.

## Default Packages

The Console SHOULD use:

- TanStack Query for server state, caching, mutations, invalidation, retries, optimistic updates, and async status.
- TanStack Table for data grids, artifact lists, Pages route lists, member lists, audit tables, billing usage tables, and log/event tables.
- TanStack Form for complex validated forms such as project settings, secrets, billing setup, member invites, and publish configuration.
- TanStack Virtual for large tables, logs, timelines, event streams, and long artifact/version lists.
- TanStack Store where local client state needs an explicit shared store and React state is insufficient.
- TanStack Devtools in development for query/form/router debugging where applicable.

## Next.js Boundary

Ravi Console is currently specified as a Next.js App Router application.

While using Next.js:

- Next App Router SHOULD own server routing, route handlers, layouts, and server rendering.
- TanStack Query SHOULD own client-visible server state after authentication/authorization boundaries.
- TanStack Router SHOULD NOT be introduced as a parallel application router inside the main Console unless we intentionally migrate to TanStack Start or create an isolated client-only application surface.
- A future migration to TanStack Start MAY be evaluated if Next.js becomes a poor fit for the Console.

## Data Loading

Server components and route handlers SHOULD enforce authentication, organization scope, project scope, and policy checks.

TanStack Query SHOULD consume already-authorized API/server action results and SHOULD NOT become the authorization boundary.

Query keys MUST include tenant context:

- organization id;
- project id when scoped;
- resource id when scoped.

## Tables

Tables SHOULD be built on TanStack Table for:

- sorting;
- filtering;
- column visibility;
- pagination;
- row selection;
- dense operational layouts.

Large tables SHOULD combine TanStack Table with TanStack Virtual.

## Forms

Forms SHOULD be built on TanStack Form for:

- typed field state;
- async validation;
- server validation feedback;
- dirty state;
- reset semantics;
- safe submit states.

Validation schemas SHOULD live near the domain/service boundary and be reused by API handlers where practical.

## Mutations

Mutations SHOULD use TanStack Query mutation flows for:

- publish;
- activate site release;
- deactivate or replace active site release;
- update visibility;
- create token;
- revoke token;
- invite member;
- update project settings.

Mutation success MUST invalidate or update all affected tenant-scoped query keys.

## Acceptance Criteria

- New stateful data UI does not introduce ad-hoc fetching when TanStack Query fits.
- New tables do not introduce a competing grid/table abstraction without a documented reason.
- Complex forms do not hand-roll field lifecycle when TanStack Form fits.
- Logs and large timelines can scale through TanStack Virtual.
- Next.js and TanStack responsibilities stay explicit instead of creating two competing routers.
