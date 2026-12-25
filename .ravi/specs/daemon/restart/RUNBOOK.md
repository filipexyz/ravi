# Daemon Restart / RUNBOOK

## Debug Flow

1. Resolve the state dir (`RAVI_STATE_DIR`, `~/.ravi` by default) and look for `restart-reason.txt` there.
2. If the file is missing after a stop, check whether the stopping process had a different `RAVI_STATE_DIR` than the one you are reading.
3. Read the daemon log for `Delivering daemon restart events` (selection started) or `First boot: no restart reason` (nothing to announce).
4. If a fresh install announces a restart, confirm no main session existed and that the daemon is on a release with the first-boot rule.

## Checkpoint ownership

The operator CLI, supervisor and daemon use the same persistent sidecar, `restart-reason.txt.lock`. Leave it in place, even when the intent file is absent. File existence alone says nothing about lock ownership. A boot retries contention every 100 ms for up to 15 seconds. Persistent contention leaves the intent for another boot. Look for `Failed to notify restart reason`. That boot skips the entire recovery pass, including orphaned turns and lost native tasks. Inspect the writer and the next boot before drawing conclusions about delivery.

A managed forward update matches the launch epoch to the recorded predecessor. A completed turn may remain silent. For approval waits, queue releases and pending transport confirmations, follow the [crash recovery runbook](crash-recovery/RUNBOOK.md).

## Useful Signals

- `restartReason`, `restartEpoch` and `callerSessionName` in the delivery log line
- The state dir the daemon and the detached restart worker resolved
