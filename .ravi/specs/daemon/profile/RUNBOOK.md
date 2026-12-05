# Daemon Profile / RUNBOOK

## Debug Flow

1. From an agent's turn (the gateway reaches the daemon), run `ravi daemon profile --for 15 --json` while the stall is
   happening.
2. Read `loop.maxLagMs` and `loop.lateTicks` to confirm the loop was late during the window.
3. Read `sql.top`: statements by total time with their call sites; `sql.recording: false` means statements were not
   timed (`RAVI_DB_SLOW_QUERY_DISABLE=1`), not that the database was idle.
4. Read `js.native` (native call on top: `openSync`, `readFileSync`, a SQLite step) and `js.frames` (the JavaScript
   function running). The frame view is experimental (`js.note`): a frame with `resolved: false` and `candidates`
   is in one of those files; `(other frames)` sums the samples not shown.
5. `NOT_IN_DAEMON`: the command ran in the operator's CLI process; ask an agent to run it. `PROFILE_BUSY`: another
   profile is running; wait up to 60 s and run again.

The first profile after a restart scans the bundle's source map (about 31 MB) in a worker: about 0.7–0.8 s of wall
time on the 04/12 production bundle, with the main thread free (largest timer gap measured: 23 ms).

## Useful Signals

- `js.samplerActiveSince`: sampling stays on from then until the daemon restarts.
- `requestedSeconds`: `--for` was outside 1..60 s and was cut to `forMs`.
