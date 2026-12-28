# Watch / CHECKS

## Static Checks

- Watch creation is exposed through `ravi watch`, not `ravi inbox`.
- Connector specs declare supported placements and event types.
- Watch event payloads do not include provider access tokens or raw private
  content.
- Console-produced watch events are delivered through Console delivery and
  republished as normalized `ravi.watch...` subjects.
- Trigger creation helpers create normal trigger records.
- Examples that intend to create a trigger or run a poll cycle MUST include
  `--execute`; dry-runs MUST exit `3` without creating or starting either.

## Event Contract Regression

For each connector event, verify:

1. `eventId` is stable for retries;
2. `dedupeKey` identifies the provider event;
3. `subject` matches `ravi.watch.<connector>.<event-type>`;
4. `watchId`, `connector`, `placement`, and `eventType` are present;
5. event payload is enough for trigger filters.

## Watch Identity Regression

Local watch ids are deterministic (`provider` + `resourceRef` + `eventTypes`).
Recreating a watch that was deleted earlier MUST revive the soft-deleted row
instead of inserting a new one:

1. create → delete → create with the same event types succeeds and yields one
   visible watch, not `UNIQUE constraint failed: watches.id`;
2. the revived watch is `active` (never inherits the `deleted` status) and has
   `deletedAt` null;
3. lifecycle fields (`lastEventAt`, `lastDeliveryAt`, `lastErrorCode`) and the
   local poller snapshot from the previous cycle do not carry over.

## Comment Coverage

A local watch subscribed to `pull_request_comment.created`:

1. publishes one event per new comment on an open PR, with `repository`,
   `number`, `pull_request.number`, `commentId`, `url`, `author` and `body`;
2. does not publish twice for the same comment id, including after an edit;
3. keeps the comment state when a tick fails to read comments instead of treating
   the next read as all-new;
4. does not spend the two extra `gh api` calls when the watch does not subscribe
   to comments;
5. treats a snapshot written before comment reading existed as baseline.

## Conflict Coverage

A local watch subscribed to `pull_request.conflict` / `pull_request.conflict_resolved`
(`src/watch/local-events.test.ts`, `src/watch/connector-contract.test.ts`):

1. publishes `pull_request.conflict` once when an open PR goes from mergeable (or
   not yet known) to `CONFLICTING`, including a PR first seen already in conflict;
2. publishes `pull_request.conflict_resolved` once when it goes back to `MERGEABLE`;
3. treats `UNKNOWN` as no reading: conflict -> unknown -> conflict is one event;
4. treats a snapshot from before mergeability was read as baseline;
5. asks `gh pr list` for `mergeable,baseRefName,baseRefOid` and never stores `UNKNOWN`.

## Follow Coverage

A PR follow owns its event producer, not just its trigger:

1. `ensureRepoWatch` reuses a local watch only when it covers the current derived
   set, and replaces its own outdated watch when the set grew;
2. it never removes a local watch without the ownership mark;
3. the maintenance sweep ensures a watch for every repo that still has a live
   follow, so a follow whose watch was deleted heals without a new `gh pr create`;
4. a failure while ensuring watches is logged and counted, and never deletes the
   follow trigger.

## PR Publication Regression

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/triggers/__tests__/runner-debounce.test.ts`
  passes `delivers all three PR #833 review comments from 2026-11-15T23:52:33Z exactly once`:
  three comments with distinct event keys in one second each retain their body
  and URL; replay with new envelope ids does not redeliver; loop-marked events
  do not fire; a new sentinel comment still arrives.
- `src/hooks/gh-watch.test.ts` verifies creation without cooldown/debounce,
  repair during reuse and maintenance, preservation of paused state and saved
  recipient, no edits to unrelated triggers and an idempotent second sweep.
- In `src/hooks/gh-follow-sweep.test.ts`, select a managed local watch for
  orphan cleanup or catalog replacement. Before retirement, persist a pause,
  introduce an unbound file, revive the ID or edit the configuration. Each
  case keeps the live row and its history. The unchanged controls retire it.
  In two processes, commit a pending creation before the final check, then
  reverse the order by attempting the write immediately after that read.
  Assert writer exclusion, the surviving queue and the generation after
  reconciliation in each order. A newly registered trigger or pending create
  prevents orphan cleanup. A paused replacement prevents retirement of the
  previous catalog.
- In the same suite, fail the initial queue read, the locked consumption read,
  the write and each final retirement read. Verify that every affected
  generation survives unchanged, including catalog upgrades during pending
  registration, repair of an existing follow and observation outside the sweep.
  Verify that both final reads occur inside a transaction. Restore the file
  between candidates and confirm that retirement resumes only on the next tick.
  Check that a missing producer is created and a replacement is reused.
  Fail only the write while expiring A with B pending in another repository.
  Ensure B's producer in the same tick with no trigger, unchanged queue bytes,
  one error, zero drops and no retirement. Repeat with a different pending
  repository at the locked read, then with a failed reread. Only a verified
  pending repository gets a producer. Check cleanup after a healthy retry.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/pr/follow-health.test.ts src/hooks/gh-pr-publish.test.ts`
  rejects persisted or loaded follow timing policies that still drop bursts.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/hooks/gh-pr-publish.test.ts src/hooks/gh-watch.test.ts src/hooks/gh-follow-sweep.test.ts` passes.
- Creating through the API sets `draft: false`, creates the standard repo watch
  and `gh-follow:<repo>#<number>` trigger, and routes it to the publishing session.
- Repeating publication for an orphan ready PR or legacy draft creates no second
  PR/follow. A stale follow is repaired in place, including a missing CI producer.
- DB/CI producer/refresh/ready failures cannot produce a success response;
  retry recovers the same PR, including refresh after a persisted trigger.
- A missing publishing session, remote SHA mismatch, foreign head repo or a head
  changing during publication fails closed. No unrelated PR is promoted.

## Trigger Regression

Create a watch-trigger pair from a group chat.

Expected:

- trigger topic points at the normalized watch subject;
- trigger reply source is the current chat;
- event fires the trigger once after cooldown/dedupe rules;
- disabling the trigger does not delete the watch.

## Local generation regressions

Run `RAVI_STATE_DIR="$(mktemp -d)" bun test src/watch/`. Use a temporary DB,
synthetic GitHub observations and a recording publisher only.

- `local-generation.test.ts` runs the actual DB and removal operation. An empty
  baseline, removal, same-ID revival and PR 1 produce zero events. Adding PR 2
  produces exactly PR 2 once. Exercise removal during reading and publishing,
  a backwards clock, and a delivery mark from the retired row.
- For a single v1, nested v1 and divergent pair, the poll blocks until an
  explicit binding. Resume after binding, retry after advancement and rename the
  watch. Only the new PR fires. Both generations and original files survive.
- `local-state.test.ts` covers duplicate candidates, changed digests, invalid
  JSON and shape, symlinks, stale writers, generation mismatch, interruption
  before installation and after a fresh marker, and metadata-only inventory.
  A blocked operation must leave files intact. Repeating the same decision
  must never rewind the cursor.

- Test the built-in reader with real SQLite, a preexisting cursor and a child
  that completes successfully during the final comment call after removal,
  stop or deadline. No state advance, delivery or orphan child is allowed.
  Also exercise stop/restart and replacement within a batch.
- Interleave a second writer after the initial existence check and change a
  source after opening a cursor. Neither operation may overwrite the winner.
- Run `bun run build:watch-state` and `bun pm pack --ignore-scripts` in a
  disposable worktree. Verify the extracted dist/bundle/watch-local-state.js
  can inventory a temporary root without src or node_modules and that
  dist/bundle/watch-local-state.md includes the individual verification steps.
- With 51 active rows split across local and Console, check the oldest local
  producer reports unbound history on two ticks. Hold the clock still during
  rename and disable/enable. A stale read cannot advance or emit, and the
  next read emits once. Check a second SQLite writer is excluded during advance.
- Test an existing empty directory and an absent directory for the offline tool.
  No action may create the missing root. Check the build includes both artifacts.
- Run gh-pr-publish, gh-watch and gh-follow-sweep tests in isolated state.
  With an unbound or changed source, ensure maintenance preserves the producer
  and publication never confirms a follow. Repeat before the first poll and
  after diagnosis. After explicit fixture binding and a healthy tick, verify
  the same IDs, one outcome and one completed event.