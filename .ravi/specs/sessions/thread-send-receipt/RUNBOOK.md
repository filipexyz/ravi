---
id: sessions/thread-send-receipt/runbook
title: "A thread-send Always Says What Happened — Runbook"
kind: capability
domain: sessions
capability: thread-send-receipt
status: active
normative: false
---

# Runbook

```bash
# send; the output ends with "Receipt: queued. Message <id>..."
ravi sessions thread-send <thread> "<instruction>"

# the outcome was not seen (timeout, detached job without a log): repeat the SAME command within 60 s
ravi sessions thread-send <thread> "<instruction>"
#   -> "Receipt: duplicate ..." means it was already queued; "Receipt: queued" means this one queued it

# repeat safely even if the text changes, or to share a key between callers
ravi sessions thread-send <thread> "<instruction v2>" --idempotency-key gate-1
```

After 60 s with no receipt seen, read the thread's history (`ravi sessions read <thread> -n 5 --json`) before
sending again: a repeat after the window is a new instruction.
