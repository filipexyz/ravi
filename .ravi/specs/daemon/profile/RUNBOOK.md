# Daemon Profile / RUNBOOK

## Debug Flow

1. From an agent's turn (the gateway reaches the daemon), run `ravi daemon profile --for 15 --json` while the stall is
   happening.
2. Read `loop.maxLagMs` and `loop.lateTicks` to confirm the loop was late during the window.
3. Read `sql.top`: statements by total time with their call sites; `sql.recording: false` means statements were not
   timed (`RAVI_DB_SLOW_QUERY_DISABLE=1`), not that the database was idle.
4. Read `js.native` (native call on top: `openSync`, `readFileSync`, a SQLite step) and `js.frames` (the JavaScript
   function running, as sampled: `<function> @ <loaded file>:<line>:<column>`; it is not attributed to a source
   file in this version). `(other frames)` sums the samples not shown.
5. `NOT_IN_DAEMON`: the command ran in the operator's CLI process; ask an agent to run it. `PROFILE_BUSY`: another
   profile is running; wait up to 60 s and run again.

## Useful Signals

- `js.samplerActiveSince`: sampling stays on from then until the daemon restarts.
- `requestedSeconds`: `--for` was outside 1..60 s and was cut to `forMs`.
