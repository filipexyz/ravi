# Runbook

This capability is a draft target model. It changes no behavior, schema or data by itself.

Before writing code for any migration phase:

1. Read `ravi specs get tasks/attempts --mode rules` and the superseded rules named in its "Supersedes" section; the old rule stands until its phase lands.
2. Pick one phase. Write its PR against isolated fixtures only (`RAVI_STATE_DIR` pointing at a throwaway directory). Never validate a phase against the live database.
3. A phase that migrates data ships with an operator-approved backup and an idempotent migration that fails on conflicts. It runs in production only through the installed runtime.
4. When the phase lands, update the old spec: move the superseded rule to its history and keep the pointer here.

While the pending decisions (a), (b) and (c) are open, do not implement the rules that depend on them: implicit task visibility (K.9), review as attempt or sibling task, and reopening a finished task. Rule 0, attempt numbering, waits, inbound policy and decisions on the task do not depend on them.

To inspect today's state read-only:

```bash
ravi tasks show <task-id> --json
ravi sessions threads --json --all
ravi sessions handoffs --all --json
ravi decisions list --all --json
```

`sessions threads --json` returns at most 50 threads; count from the database (`sqlite3 -readonly`) when a number matters.
