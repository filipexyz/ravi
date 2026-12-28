---
id: console/observability
title: "Console Observability"
kind: capability
domain: console
capability: observability
tags:
  - logs
  - metrics
  - audit
owners:
  - ravi-console
status: draft
normative: true
---

# Console Observability

## Intent

Users need to understand what happened to artifacts, Pages publishes, route changes, billing, and automation.

## Event Types

The Console SHOULD expose timelines for:

- artifact created;
- artifact version created;
- publish started;
- publish completed;
- publish failed;
- site release activated;
- site release deactivated/replaced;
- visibility changed;
- domain assigned;
- quota warning;
- billing status changed;
- token used;
- agent action;
- channel instance provisioning and host operations.

## Logs

Publish and Pages logs SHOULD be queryable by:

- organization;
- project;
- site;
- route;
- artifact;
- severity;
- time range.

Channel logs SHOULD be queryable by organization, channel instance, host,
operation, request id, severity, provider error class, and time range.

## Error Capture

The Console MUST capture handled operational failures, not only uncaught
exceptions.

Returning a safe JSON error to the UI MUST NOT prevent operator observability.
If an operation affects infrastructure, provider connectivity, credentials,
mail, pages, watches, inbox delivery, channels, billing, or runtime execution,
then the failure path SHOULD emit:

- safe API response to the caller;
- audit/event row when there is a Ravi actor or resource;
- Sentry issue or warning with safe context;
- request id propagated across internal boundaries.

Sentry events MUST NOT include raw credentials, tokens, QR payloads, pairing
codes, message bodies, customer plaintext, cookies, raw provider webhooks, or
authorization headers.

## Metrics

Initial metrics SHOULD include:

- publish count;
- failed publish count;
- storage usage;
- bandwidth usage;
- request count;
- active hosted artifacts;
- quota utilization.

## User Experience

Project overview SHOULD show:

- active Pages routes;
- recent publishes;
- failed actions;
- quota warnings;
- next recommended action when obvious.

## Acceptance Criteria

- A publish failure can be debugged from the publish detail page.
- A user can see who activated a Pages site release or changed visibility.
- Quota usage can be shown before billing enforcement is active.
