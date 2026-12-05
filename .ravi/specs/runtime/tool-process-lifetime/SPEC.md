---
id: runtime/tool-process-lifetime
title: Tool Process Lifetime
kind: capability
domain: runtime
capabilities:
  - tool-process-lifetime
tags:
  - runtime
  - jobs
  - processes
applies_to:
  - src/jobs/ravi-jobs-exec.sh
  - src/runtime/runtime-tree.ts
  - src/runtime/session-launcher.ts
  - src/runtime/runtime-request-builder.ts
  - src/daemon.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Tool Process Lifetime

A process started by a provider tool call (Bash through the jobs wrapper) never outlives the reason it was started for.

- Every wrapped call runs in its own process group under a watchdog with the call's wall-clock deadline (`RAVI_JOBS_DEADLINE_MS`, default 30 min, counted from the detach threshold).
- When the main command of a call returns but processes remain in its group (`cmd &`, `( ... ) &`), the watchdog MUST keep the deadline for them: at the deadline it ends the group (TERM, then KILL after 5 s). Returning from the call MUST NOT cancel the deadline of what it left behind.
- Each runtime start MUST get a fresh runtime tree token, exported as `RAVI_RUNTIME_TREE`, with a mark at `<state>/runtime-trees/<token>` (mode 0600) that exists while the runtime lives. The token MUST live in the runtime's Ravi env (so a credential rotation keeps it).
- When the runtime ends for any reason (end of event loop, abort, eviction, failed start), the mark MUST be removed. The watchdog of each call of that runtime that is still running and was not detached as a job MUST end the call's group at once: a call still in the foreground closes with 143 (`.runtime_ended` beside its exit file), leftovers of a returned call are ended.
- A call already detached as a Ravi job MUST NOT be ended by its runtime's end: the job belongs to the jobs runner and keeps only its own deadline.
- At daemon boot, every mark whose daemon process is gone (or whose pid is the booting daemon's own) MUST be removed, so the calls of the previous daemon's runtimes are ended. A mark of another live daemon on the same state dir MUST be kept.
- Only the watchdog of a call signals a group, and only the group it created and watched since the command started. While the runner lives, its identity is proved by its command line (`--__runner ... <exit file>`). After the runner is gone, the group is signalled only if it has no leader (no live process whose pid is the group id) and still has members, re-checked before TERM and before KILL; a live leader that is not this run's runner is a foreign group that reused the pid and MUST NOT be signalled. The daemon never signals a process. A process outside Ravi is never in such a group.
- Without a token, or with a value outside `rt_` + 32 of `[a-z0-9]`, the watchdog MUST treat the runtime as alive (deadline only), never as ended; the value never becomes a path outside `runtime-trees/`.
- Every group ended without its runner (leftover, runtime ended) MUST be recorded as one line in `<state>/jobs/reaped.log`: time, reason, process group, session, token and the live commands.

## Limits

- A call run with `RAVI_JOBS_DEADLINE_MS=0` or `RAVI_JOBS_DETACH=0` has no watchdog: neither the deadline nor the runtime end applies to it.
- A process that leaves the call's process group (`setsid`, a daemon that double-forks into a new session) is outside the group and is not ended.
- Codex Bash calls do not go through the jobs wrapper (Codex hooks cannot rewrite the command), so this capability does not cover them yet.
- Processes left before this capability shipped have no watchdog and are not touched.
