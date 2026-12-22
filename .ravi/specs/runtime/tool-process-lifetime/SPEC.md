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
- When the main command of a call returns but processes remain in its group (`cmd &`, `( ... ) &`), the runner MUST leave a holder (`ravi-jobs-exec.sh --__holder <this run's exit file>`) in the same group and keep the watchdog: the leftovers keep the call's deadline. Returning from the call MUST NOT cancel the deadline of what it left behind, and the caller gets the main command's result without waiting for the leftovers. The holder ignores TERM and leaves on its own when no leftover remains.
- Each runtime start MUST get a fresh runtime tree token, exported as `RAVI_RUNTIME_TREE`, with a mark at `<state>/runtime-trees/<token>` (0600, published by rename) that exists while the runtime lives. The token MUST live in the runtime's Ravi env (so a credential rotation keeps it).
- When the runtime ends for any reason (end of event loop, failed start), the mark MUST be removed. The watchdog of each call of that runtime that is still running and is not a job MUST end the call's group at once: a call still in the foreground closes with 143 (`.runtime_ended` beside its exit file), leftovers of a returned call are ended.
- Detach versus runtime end is decided by one atomic step: whoever creates `<run>/fate` first (the wrapper before publishing a detach, the watchdog before ending a call for runtime end). A call the wrapper detached first is a Ravi job and keeps only its own deadline; a call the watchdog claimed first never becomes a job.
- At daemon boot, every mark whose daemon process is gone (or whose pid is the booting daemon's own) MUST be removed, so the calls of the previous daemon's runtimes are ended. A mark of another live daemon on the same state dir MUST be kept.
- Only the watchdog of a call decides to signal, only the call's own process group, and only with positive proof at the instant of each signal (TERM and KILL): the runner alive with this run's exit file on its command line, or the holder alive in that group with this run's exit file on its command line. Without that proof (including a failing `ps`) it MUST NOT signal: a leftover that lives on is preferred to a signal to a group that may not be this run's. The daemon never signals a process.
- The watchdog MUST NOT signal a process group by its number. It writes the request (`<run dir>.sig`, beside the run dir, which the wrapper removes when the call returns without detaching; TERM or KILL) and a live member of the run delivers it with `kill 0` from inside the group: the signaler (`--__signaler <runner pid> <exit>`, a child of the runner in its group while the runner lives) or, after the main command returns, the holder. A live member keeps the group id reserved, so there is no window in which the number belongs to another group. A request no member takes within 3 s is withdrawn (a rename decides between the watchdog and a late member) and nothing is signaled. The signaler and holder ignore TERM, so they serve the KILL; neither counts as a leftover.
- The runtime marks and the requests live in the state dir: they are lifetime signals, not a security boundary. Whoever can remove files there (the same uid) can already end those calls or remove the state itself.
- The watchdog reads the runtime as ended only for a token of the daemon's format (`rt_` + 32 hex digits), with an absolute state dir whose `runtime-trees/` directory exists and has no file for the token. Anything else means alive (deadline only).
- Every group the watchdog ends for leftovers or for runtime end MUST be recorded, after the TERM was delivered, as one line in `<state>/jobs/reaped.log` (0600 applied to the open descriptor, also when the file already existed with another mode; a symlink there is not followed) with reason `leftover_deadline`, `leftover_runtime_ended` or `runtime_ended`, the process group, run id, session and `pid:executable` of the members (the executable: `ucomm` on macOS, `/proc/<pid>/exe` on Linux; never the name a process can set for itself). The command text and its arguments MUST NOT be recorded (they may carry secrets). A main command ended at its deadline is a job (it passed the detach threshold) and is recorded by the job as exit 124.
- `RAVI_JOBS_TEST_DETACH_BARRIER` is a test seam: the wrapper waits for that file (at most 30 s) before deciding `fate`. It is never set outside tests.

## Limits

- A call run with `RAVI_JOBS_DEADLINE_MS=0` or `RAVI_JOBS_DETACH=0` has no watchdog: neither the deadline nor the runtime end applies to it.
- A process that leaves the call's process group (`setsid`, a daemon that double-forks into a new session) is outside the group and is not ended.
- Codex Bash calls do not go through the jobs wrapper (Codex hooks cannot rewrite the command), so this capability does not cover them yet.
- Local only: the mark lives on the daemon's host and the token is not forwarded to remote workers (SSH, NATS).
- The mark is released when the runtime's event loop ends or its start fails; a provider that hangs while shutting down keeps its calls until their deadline.
- Boot reconciliation keeps a mark whose daemon pid is alive; a pid reused by another process keeps the mark, and those calls end at their deadline.
- A foreground call ended by KILL may report 137 to its caller instead of 143.
- Processes left before this capability shipped have no watchdog and are not touched.
