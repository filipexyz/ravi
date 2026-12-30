---
id: console/cloud-sync
title: "Why Cloud Sync"
kind: why
domain: console
capability: cloud-sync
owners:
  - ravi-console
status: draft
normative: true
---

# Why

Ravi must remain local-first because the open-source product should work
without Console, without internet, and without managed runtime infrastructure.

At the same time, CRM and managed runtime product surfaces need durable cloud
state. A disposable Firecracker VM cannot be the only place where relationship
data, task state, tool traces, or billing evidence live.

The efficient compromise is event sync: SQLite remains the local primary store;
Console Postgres becomes the cloud projection and enterprise source of truth for
linked organizations.

This avoids a risky full migration from SQLite to Postgres while still allowing
Console and cloud runtimes to share data.
