---
id: console/knowledge/agent-tools
title: "Knowledge Agent Tools Runbook"
kind: feature
domain: console
capability: knowledge
feature: agent-tools
owners:
  - ravi-console
status: draft
---

# Knowledge Agent Tools Runbook

## An Agent Gets Exit 3

- `KNOWLEDGE_TURN_NOT_OPERATOR`: the turn is not the operator's own (group,
  heartbeat, trigger, contact, or an owner DM without an active binding to the
  same Console user). The agent tells the person to ask in private.
- `KNOWLEDGE_DISABLED`: the organization lacks the `console.knowledge`
  entitlement (see `../RUNBOOK.md`, "Turn Knowledge On For An Organization"),
  or the role is `billing`.
- `ORG_ACCESS_DENIED` with `missing_scope`: run `ravi login` again to mint the
  `console.knowledge.*` scopes.
