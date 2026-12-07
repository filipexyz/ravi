---
id: knowledge/runbook
title: "Ravi Knowledge Runbook"
kind: domain
domain: knowledge
status: active
normative: false
---

# Ravi Knowledge Runbook

## Enable for an agent

1. Review agents outsiders can reach (optional, does not block Knowledge):

   ```bash
   ravi doctor --json
   ```

   `permissions.outside_reachable_exec` is a warning, not a Knowledge blocker: it lists agents outsiders can reach that can read files or run code; a full-access one, prompt-injected through an outside-content trigger, can run commands as the operator, `ravi knowledge` included. Make them chat-only (`ravi agents permissions <id> chat-only`) or close their outside routes if outsiders should not be able to drive them.

2. Grant the agent Knowledge:

   ```bash
   ravi agents permissions main explicit-only --capabilities use:tool:Bash,execute:executable:ravi,read:knowledge:*,mutate:knowledge:remember --execute
   ```

3. Log in to the Console (`ravi login`) so Console results are included. Without it, searches return local history only with `issues: ["console_not_logged_in"]`.

## Search fails with exit 3

| Code | Action |
|---|---|
| `KNOWLEDGE_TURN_NOT_OPERATOR` | Expected outside operator turns; ask from the terminal or the owner's DM |
| `KNOWLEDGE_DISABLED` | An org owner or admin enables Knowledge for the organization in the Console |

## Results are missing

```bash
ravi knowledge sources --json
ravi knowledge sources --failing --json
ravi knowledge why --last --json
```

- `local.lastIndexedAt` old: the daemon is not the leader or is down; the next terminal search indexes with a 1.5 s budget.
- `local.fts5: false`: SQLite lacks FTS5; search uses `LIKE` and is slower but correct.
- `issues` has `console_unavailable: <code>`: check `ravi login` and network; local results still work.

## Contact memory

```bash
ravi settings set knowledge.contactMemory.agents "support"
ravi settings set knowledge.project <project>
ravi doctor --json      # knowledge.f2_setup lists what is missing
ravi knowledge forget --about contact:<contact-id>
```

`knowledge.f2_setup` warns when the project, owner target, curator agent profile, codex parity or Console inbox subscription is missing.

## Local data

- Database: `~/.ravi/knowledge.db`. It can be deleted with the daemon stopped; the indexer rebuilds local history from `chat.db` and `~/.ravi/meetings/`. Contact items, forgotten subjects and gaps are lost with it.
- Retention runs once a day in the leader's index runner.
