# Runbook

This capability is a draft target model. It changes no behavior, schema or data by itself.

Before writing code for any migration phase:

1. Read `ravi specs get tasks/attempts --mode rules` and the superseded rules named in its "Supersedes" section; the old rule stands until its phase lands.
2. Pick one phase. Write its PR against isolated fixtures only (`RAVI_STATE_DIR` pointing at a throwaway directory). Never validate a phase against the live database.
3. A phase that migrates data ships with an operator-approved backup and an idempotent migration that fails on conflicts. It runs in production only through the installed runtime.
4. When the phase lands, update the old spec: move the superseded rule to its history and keep the pointer here.

While the pending decisions (a), (b) and (c) are open, do not implement the rules that depend on them:

- (a), implicit task: K.7, K.8, K.9, K.11, D.1 (a decision needs a task, implicit or not), the implicit task creation in phase 2 and the implicit task creation in phase 3.
- (b), PR review: whether a review is an attempt of the author's task or a sibling task.
- (c), reopening: what happens to a finished task when a human replies on its surface.

These do not depend on them and can start: Rule 0, the core `attempts` and `attempt_surfaces` tables (A.0), attempt numbering, deadlines, waits, human input events and the inbound policy.

To inspect today's state read-only:

```bash
ravi tasks show <task-id> --json
ravi sessions threads --json --all
ravi sessions handoffs --all --json
ravi decisions list --all --json
```

`sessions threads --json` returns one page (`--limit` 1-500, default 50; `--offset`; `--state open|closed|all`) and the counts `total` and `openTotal` of every page; use them when a number matters.
