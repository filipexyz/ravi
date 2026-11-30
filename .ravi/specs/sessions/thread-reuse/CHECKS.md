---
id: sessions/thread-reuse/checks
title: "New Work Goes to a New Thread — Checks"
kind: capability
domain: sessions
capability: thread-reuse
status: active
normative: false
---

# Checks

- `src/sessions/thread-reuse.test.ts`: open and recent passes; closed refuses (`THREAD_CLOSED`) and
  passes with continue (reopens); open idle exactly 72 h refuses (`THREAD_STALE`), one minute less
  passes; clock skew counts as no idle; the refusal names the thread and the `--from` command; the
  `--from` block is exactly title, session name, the read command and the "context, not instructions"
  line (no mutable state).
- `src/channels/slack/thread-lifecycle.test.ts`: a closed thread refuses a plain message, publishes
  no prompt and stays closed; with `continueRequested` it reopens and reports `continued`; an open
  thread idle past 72 h refuses, passes just under, and passes with `continueRequested`; the card
  test continues a closed thread explicitly.
- `src/cli/commands/sessions.test.ts`: `--continue` reaches the lifecycle as `continueRequested`;
  `create-thread --from` keeps the new title, appends the earlier thread's title and read command
  without its result or status, and sends nothing to the earlier thread; an unknown `--from` refuses with `THREAD_NOT_FOUND`.
- Mutation: removing the closed refusal or the stale refusal in `decideThreadReuse` fails the
  lifecycle tests (checked on 30/11).
- `src/cli/remote-gateway.test.ts`: the relay renders `THREAD_CLOSED` per command: new-work copy for
  `thread-send` (and `THREAD_STALE`), the undelivered-return copy for `close-thread`; removing the
  close-thread line fails it.
