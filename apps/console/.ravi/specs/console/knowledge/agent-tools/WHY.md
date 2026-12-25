---
id: console/knowledge/agent-tools
title: "Knowledge Agent Tools Rationale"
kind: feature
domain: console
capability: knowledge
feature: agent-tools
owners:
  - ravi-console
status: draft
---

# Knowledge Agent Tools Rationale

## Why One CLI Surface

Agents already run `ravi` commands and read their JSON. Giving them
`ravi knowledge` over the Console's org routes keeps one authorization path
(caller facts, live scope, runs) instead of handing agents index credentials or
a second API. Refs are opaque so an agent cannot forge a scope; every ref is
re-checked when used.

## Why Exit 3 For The Wrong Audience

A refused audience is not an error to retry. The OSS CLI maps
`KNOWLEDGE_TURN_NOT_OPERATOR` and `KNOWLEDGE_DISABLED` to exit 3 with one line
telling the agent what to say, so it answers the person instead of looping.
