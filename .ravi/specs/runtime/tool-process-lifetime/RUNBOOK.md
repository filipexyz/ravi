# Runbook

## A process from a tool call is still running

- `ps -A -o pid,pgid,etime,command | awk '$2 == <pgid>'` lists the call's group. A wrapped call's group id is its runner's pid; the runner's command line is `ravi-jobs-exec.sh --__runner <command> <log> <exit> …`, and after the main command returned with leftovers, the group holds `ravi-jobs-exec.sh --__holder <exit>`.
- `<state>/jobs/reaped.log` has one line per group the watchdog ended for leftovers or for runtime end: `reason=leftover_deadline` (left by `cmd &` and ended at the call deadline), `leftover_runtime_ended` (left by a call whose runtime ended), `runtime_ended` (a foreground call ended when its runtime ended, exit 143), with the group, run id, session and `pid:executable` of the members (never the command text).
- A running runtime's mark is `<state>/runtime-trees/<token>`; the token is in the call's environment as `RAVI_RUNTIME_TREE`. A call whose runtime mark exists is ended only at its deadline.

## Expected not to be ended

- A detached Ravi job (`ravi jobs list`): it keeps its own deadline and survives the end of its runtime, as before (`ravi jobs kill <id>` ends it).
- A call run with `RAVI_JOBS_DEADLINE_MS=0` or `RAVI_JOBS_DETACH=0`, a process that left the group (`setsid`), a Codex Bash call (not wrapped yet), and anything left before this capability shipped. End those by hand after checking the command and its working directory; never by name pattern across the machine.

## Something was ended that should not have been

Read its line in `reaped.log`. Work that must outlive the call or the runtime goes through a Ravi job (`run_in_background`, or a command that passes the detach threshold), not through `&`.
