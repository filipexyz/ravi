---
id: console/channels/omni
title: "Why Omni WhatsApp Channel Control"
kind: feature
domain: console
capability: channels
feature: omni
tags:
  - channels
  - omni
  - whatsapp
  - architecture
owners:
  - ravi-console
status: draft
normative: false
---

# Why Omni WhatsApp Channel Control

## Why A Channel-Control Worker

Omni service credentials are infrastructure-level power. If Vercel holds them,
a Vercel runtime compromise can manage every WhatsApp instance.

Putting Omni credentials behind a Cloudflare Worker keeps the sensitive key in
Secrets Store and gives Ravi a narrow enterprise boundary: Vercel authenticates
users and signs intent; the Worker owns privileged channel operations.

This matches the connector security model without forcing WhatsApp channels to
become user OAuth connectors.

## Why Organization-Scoped Instances First

WhatsApp accounts are usually business/team assets, not project-local developer
assets.

Keeping v1 ownership at organization level avoids premature project routing
rules while still allowing many instances in one organization.

Project bindings can be added later as routing metadata without changing the
ownership or credential model.

## Why Per-Instance Omni Keys

A single service key for all normal operations would make every bug a
cross-tenant blast-radius risk.

Creating one scoped Omni key per instance lets the Worker operate normally with
least privilege. The service key remains reserved for provisioning, rotation,
revocation, and recovery.

Omni already supports `instanceIds`, so this is available without changing Omni
core.

## Why No Runtime Yet

The current task is to guarantee secure Console-to-Omni communication.

Runtime dispatch will decide where inbound messages go, how sessions are
created, which agent acts, how contacts are mapped, and how billing is counted.
Those decisions should not be smuggled into the channel provisioning layer.

## Why Not Store Per-Instance Keys Only In Cloudflare Secrets

Cloudflare Secrets Store is the right place for root/control secrets.

Per-instance keys are high-cardinality tenant data. They need lifecycle state,
rotation metadata, audit joins, and organization isolation. The connector vault
pattern fits that need: encrypted rows in Postgres, root wrap key only in the
Worker.

## Why Hostinger VM Is Acceptable For P1

WhatsApp Web sessions are stateful and need long-lived process ownership.

A dedicated Omni VM gives Ravi a clear first channel plane while the Console
remains the control plane. The enterprise requirement is not "no VM"; it is that
the VM API is protected, observable, and never directly trusted for Ravi tenant
authorization.
