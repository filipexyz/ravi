# Checks

Run focused tests with a disposable `TMPDIR`, no `RAVI_*` context variables, one file at a time. Never use production state.

- `bun test src/runtime/session-queue-state.test.ts`: precedence (running > saved refusal > credential > behind own turn > wait > idle), place in the resume pass oldest first with claimed requests excluded, a session placed by its oldest request, the wait-kind mapping, sorting, the English phrases, and the missing live snapshot that never reads as idle.
- `bun test src/runtime/session-queue-snapshot.test.ts`: the host builds plain values (activity precedence, held messages and their oldest queue time, finished runtimes and cancelled starts dropped, credential holds and the pool copied).
- `bun test src/runtime/host-subscriptions.test.ts`: the host answers the snapshot on the reply topic and never on a topic outside `ravi._reply.`.
- `bun test src/cli/commands/sessions.test.ts -t "queue|thread"`: `sessions queue` asks `ravi.session.queue.snapshot` with a 3 s timeout, lists only non-idle sessions, says the live state is unknown when the host does not answer, hides other sessions from a scoped caller and counts them; without a session highlights the current one (`focus.source: current`, `*` marker), with a session shows only that one, with no current session shows `focus: null`, and a focused idle session reads `idle`; `sessions threads` adds the queue state to an open thread without mutating the stored summary.
