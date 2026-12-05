# Checks

Run with `RAVI_CONTEXT_KEY` and `RAVI_RUNTIME_TREE` unset and a private `TMPDIR`.

- `bun test src/jobs/detach-leftovers.test.ts`: a `( ... ) &` leftover is ended at the call's deadline and recorded `leftover_deadline`; a leftover of a call whose runtime mark is removed is ended at once (`leftover_runtime_ended`) while it lived untouched with the mark present; a foreground call is ended with 143 when the mark is removed (`runtime_ended`); no token and a token outside the format (`../../etc`) end nothing before the deadline; a call that leaves nothing keeps no watchdog and records nothing. Mutants: the runner always cancelling the watchdog fails 2 tests; skipping the runtime-end check fails 2; removing both token format checks fails the format test.
- `bun test src/jobs/detach-wrapper.test.ts -t "detached as a job keeps running"`: a call detached as a job finishes `succeeded/0` after its runtime mark is removed. Mutant: dropping the detach-file exception fails it.
- `bun test src/runtime/runtime-tree.test.ts`: the token matches the wrapper's format, the mark is 0600 and removed once; a mark that cannot be written yields no token; boot removes marks of gone daemons, of the booting pid and unreadable ones, and keeps a live other daemon's. Mutants on the pid and liveness conditions and on the removal each fail a test.
- `bun test src/jobs/detach-wrapper.test.ts -t "pid reuse"`: a watchdog whose runner pid now leads a foreign group (leader alive, a member alive) signals nothing. Mutant: dropping the leader check in the leftover path fails it.
