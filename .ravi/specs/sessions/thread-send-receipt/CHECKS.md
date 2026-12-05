---
id: sessions/thread-send-receipt/checks
title: "A thread-send Always Says What Happened — Checks"
kind: capability
domain: sessions
capability: thread-send-receipt
status: active
normative: false
---

# Checks

- `src/channels/slack/thread-lifecycle.test.ts` ("makes a repeated thread-send safe"): without a key the same
  text sent twice reports `duplicate: false` then `duplicate: true` with the same message id
  (`deduplicatedBy: content`); another text is another id; with a key the same key stays one message even
  when the text is reworded and a new key queues again (`deduplicatedBy: key`); a blank key falls back to
  the content. Mutants killed: random id again, stream verdict ignored, key ignored.
- `src/omni/session-stream.test.ts`: the stream's verdict reaches the caller (`duplicate` true, false, absent ack
  and missing `duplicate` all read as stated) and the callback never reaches the NATS publish options.
- `src/cli/commands/sessions.test.ts`: the result carries `receipt` (`queued` first, `duplicate` on the
  repeated key, `null` key when none or blank, window 60); the receipt validates against the registered
  `sessionThreadSendReturnSchema`; the text output prints `Receipt: queued.` and `Receipt: duplicate.`.
- SDK and both `openapi.json` files carry `--idempotency-key` and the `receipt` shape (`sdk:check`,
  `sdk:dart:check`, the OpenAPI gate).
- `src/cli/commands/sessions-create-thread-receipt.test.ts`: the text receipt names the request id, the state
  (`queued` or `duplicate`), the status and the follow-up command; promises a safe repeat only with the caller's
  `--idempotency-key` (and prints it), states the 2-minute window and its states without one, never prints an outbox
  key, tells a pending publish apart and prints no empty quotes without a title. Mutant killed: the state always
  `queued`.
- `src/cli/commands/sessions-create-thread-gateway.test.ts`: the real handler prints the `Receipt:` in text mode,
  with the caller's key and without the outbox key. Mutants killed: no print, and the outbox key passed as the caller key.
- `src/omni/session-stream.test.ts` ("idempotent session prompt publish under a saturated daemon"): an ack
  timeout repeats with the same id and reports `queued` once; a first-ack `duplicate` stays `duplicate`; the
  attempt budget ends in `PROMPT_PUBLISH_TIMEOUT` with the message id; a publish without an id and a failure
  that is not a timeout are not repeated; the retry fits the 30 s gateway budget. Mutants killed: no retry, the
  duplicate verdict of a retry kept, every error retried.
- `src/cli/commands/sessions.test.ts`: a prompt publish timeout reaches the caller as `THREAD_SEND_TIMEOUT` with
  `retryable`, `transient` and `mayHaveRun`. Mutant killed: the mapping removed (back to `UNHANDLED_ERROR`).
- `src/cli/remote-gateway.test.ts`: the same failure keeps its code and flags across the gateway round trip and
  never says "failed internally"; an empty 2xx answer is `GATEWAY_EMPTY_RESPONSE`, while a JSON result, an error
  status and a binary download are left alone. Mutants killed: `transient` dropped by the CLI projection, the
  empty-body guard removed.
- `src/utils/event-loop-lag.test.ts`: a loop on schedule logs nothing; a late loop logs its lag, CPU share and the
  oldest work in flight; the log is rate-limited and carries the count and the worst lag; stop ends the timer.
  Mutant killed: every tick counted as late.
- `src/db/query-time-window.test.ts`, `src/router/router-db.query-time.test.ts`, `src/utils/event-loop-lag-log.test.ts`:
  every router statement lands in the window by normalized SQL with its call site from 50 ms on; the report keeps
  the top `limit`, five call sites per statement most expensive first, adds one statement across windows and drops
  old ones when read; the lag line, through the real logger, prints each statement's time and caller. Mutants
  killed: no record in router-db; the database layer or the window's own frames taken as caller; caller kept below
  50 ms; unbounded statements or callers; `limit` ignored; callers unsorted; the unknown caller unnamed; `windowMs`
  fixed; calls not added across windows; no rotation on read; the attribution logged as a nested object; `topSql`
  cut at 80 characters; the error-level slow line without its call site; caller or method not validated at error
  level; callers capped per window instead of after adding both; a non-adjacent window kept; hex, exponent and
  leading-dot literals left in the SQL.
- Rounds after `a9135ca9`: `normalizeSql` is one tokenizer (strings with doubled-quote escapes, double-quoted
  text and bracket and backtick names become `?`; `$` is code, since SQLite has no dollar-quoting, comments are dropped; a token that never closes withholds the
  statement); `topSql` + `topSql1..3`, each capped at 1,800 with a declared cut, print whole even when the line
  passes 2,048 (the redactor limits each value, not the line); call sites with spaces and past 600 characters keep a
  declared form at every level; the daemon's default window is the router's. Mutants killed: comments stripped
  before strings; unclosed string or block comment printed; no final quote guard; doubled quote not an escape;
  quoted names kept; climb-out kept; `..` allowed; paths with spaces dropped; no cut; cut form rejected at error.
- Follow-up of #1210 (review N1–N4): `src/omni/session-stream.test.ts` covers the typed timeout without a message
  id (one attempt, `idempotent: false`), the phase and `mayHaveRun` of a stop before the publish
  (`runSessionPromptPrePublishStep`), the deadline (attempts wait only what is left; no pause or attempt without
  1 s; a used-up budget is `budget`, nothing sent) and `confirmedAfterTimeout` on a retry's duplicate.
  `src/cli/remote-gateway.test.ts` covers the central mapping for another command (`sessions report`): operation in
  the message, flags kept on the wire, "check the history" without a message id, "nothing was queued" before the
  publish. `src/cli/commands/sessions.test.ts` covers the 25 s budget handed to the publish, `mayHaveRun: false`
  on a stop before it and the receipt line after a timed-out attempt. `src/channels/slack/thread-lifecycle.test.ts`
  covers the deadline and `confirmedAfterTimeout` passing through.
- Review of #1212 (B1, N1): a timeout promises a safe repeat only for a `repeatable` publish.
  `src/omni/session-stream.test.ts` ("retries with a random per-call id") keeps the retry but `idempotent: false`;
  `src/cli/remote-gateway.test.ts` gives `sessions report` with a random id "check the session's history" and a
  stable, repeatable id "never queues twice"; `src/automation/child-runs.test.ts` publishes a progress report
  without `repeatable` and a run's return with it; `src/channels/slack/thread-lifecycle.test.ts` marks a
  thread-send `repeatable`; `src/cli/commands/sessions.test.ts` puts `confirmedAfterTimeout` in the `--json`
  receipt and the return schema accepts it. Mutants killed: `idempotent` from the id alone, a report marked
  repeatable, a thread-send not repeatable, `confirmedAfterTimeout` left out of the JSON.
- Round after `f68d5857` (security review N1, N2): the dollar-quote branch is gone (`$a$`, `$$` are SQLite parameters;
  the counterexample `SELECT $a$ AS p, 'q$a$' AS y, '<literal>' AS w, 'c--' AS v` runs through the real router and
  prints no literal on warn, error or lag fields); the call site is redacted at every level (a `ghp_`/`sk-ant-` run
  inside `at` never prints). Mutants killed: dollar-quote branch reintroduced; `at` unredacted at error level.
- `normalizeSql` ends on any input: every branch moves the index forward, and text past `SQL_INPUT_LIMIT` (64 KiB) is
  withheld before any scan; unclosed, lone and repeated tokens near the limit finish in linear time. Mutant killed:
  the input limit removed.
- Round after `be47bc32` (Codex B1, B2, B4): the input limit counts UTF-8 bytes (65,536 read, 65,537 withheld, with
  ASCII, `é`, `€` and `😀` padding); termination is proved by counted work (`normalizeSqlCounted` steps at most one per
  unit plus one, for twelve hostile shapes with their exact output), with a progress guard and a work budget inside
  the loop; the call site at error level is checked by structure, so `a` + U+0301 and `duas..partes` keep file and
  line on warning and error lines through the real router and logger. Mutants killed: bytes not counted; `>=` at the
  limit; a branch that does not advance (with and without the progress guard); the old character list at error
  level; no segment check. Equivalent mutant: a budget of one turn per unit (the pass never needs more).
- Round after `7664a3d8` (Codex B2, B5; security and correctness N1, N2): one function (`callSiteForLog`) checks and
  cuts the call site for the warning and the error line; the cut never starts on the second half of a surrogate pair
  (a path with an emoji 598 units from its end keeps `lookup.ts:2` on both levels, `ab` as control); physical
  directories with a tab or a zero-width space leave the call site out on both levels; one case per class (control,
  format, lone surrogate, line separator, `.` and `..` segments dropped; combining mark, `..` inside a name, spaces and
  parentheses kept). Mutants killed: cut splitting a pair; no control class; no format class; no `.` segment; warning
  line unchecked.
