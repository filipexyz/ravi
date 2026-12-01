---
id: sessions/thread-reuse/runbook
title: "New Work Goes to a New Thread — Runbook"
kind: capability
domain: sessions
capability: thread-reuse
status: active
normative: false
---

# Runbook

```bash
# more work on the thread's own objective
ravi sessions thread-send <thread> "<instruction>"

# different work that follows from an earlier thread
ravi sessions create-thread "<request>" --from <thread> --provider claude --model opus --effort medium

# the same objective, on a closed or 72 h idle thread, on purpose
ravi sessions thread-send <thread> "<instruction>" --continue
```

`THREAD_CLOSED` / `THREAD_STALE`: the message was not sent. Decide whether it is new work (use
`create-thread --from`) or the same objective (resend with `--continue`). Never resend with
`--continue` just to get past the refusal.
