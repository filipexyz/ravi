---
id: console/knowledge/agent-tools
title: "Knowledge Agent Tools Checks"
kind: feature
domain: console
capability: knowledge
feature: agent-tools
owners:
  - ravi-console
status: draft
---

# Knowledge Agent Tools Checks

- Agents reach Console Knowledge only through `/api/cli/knowledge/*` with a CLI
  bearer and `X-Ravi-Exec-Context`; no index or raw-vault credential is handed
  to an agent.
- Non-operator audiences get 403 `KNOWLEDGE_TURN_NOT_OPERATOR`
  (`caller.test.ts`, `audience.db.test.ts`).
- Results carry `ref`, `trust`, `url` and `next`; a 404 always carries the CLI
  error envelope so OSS never reads it as "Console unavailable".

```bash
bun test src/server/console/knowledge/caller.test.ts src/server/console/knowledge/org-cli-api.test.ts
```
