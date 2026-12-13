---
id: watch
title: "Watch"
kind: domain
domain: watch
capabilities:
  - connectors
  - console-provider
  - events
  - triggers
tags:
  - watch
  - triggers
  - automation
  - nats
applies_to:
  - src/cli/commands/watch.ts
  - src/watch
  - src/inbox
  - src/triggers
  - src/hooks/gh-watch.ts
  - src/hooks/gh-follow-sweep.ts
  - src/hooks/gh-follow-pending.ts
  - src/hooks/gh-pr-publish.ts
  - src/cli/commands/pr.ts
  - src/pr/follow-health.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Watch

## Intent

Watches are durable event sources that observe external systems and publish
normalized Ravi events. Humans should be able to create a watch from any chat,
then attach ordinary triggers to the events that watch produces.

`ravi watch` is the creation and management surface. Console delivery is the
local bridge for watch events produced on the Console side.

## Definitions

- `watch`: a configured event source, such as one npm package or one GitHub
  repository.
- `connector`: an implementation that knows how to observe one provider, such
  as `npm` or `github`.
- `placement`: where the connector runs: `local`, `console`, or `auto`.
- `provider watch`: a Console-hosted watch backed by a provider integration,
  such as the Ravi GitHub App.
- `watch event`: normalized event emitted by a watch, independent of placement.
- `trigger binding`: a regular Ravi trigger subscribed to one or more watch
  event subjects.

## Placement

- A connector SHOULD run locally when it can observe the source safely and
  reliably from the user's machine.
- A connector SHOULD run in Console when it needs always-on hosting, webhooks,
  managed provider credentials, provider app installation, or network reachability
  that local Ravi cannot provide.
- `auto` placement SHOULD prefer local execution when the connector supports it
  and required credentials are available, then fall back to Console when the
  connector declares Console support.
- Local and Console placements MUST emit the same watch event contract.
- Console-produced watch events MUST arrive locally through Console delivery.
- The public OSS contract for Console-hosted watches lives in
  `watch/console-provider`. Console private policy, provider secrets, webhook
  verification internals, billing, and product rules MUST remain outside this
  repo.

## Event Contract

Every watch event MUST have stable identity and enough context for triggers:

```ts
type WatchEvent = {
  version: 1;
  eventId: string;
  watchId: string;
  watchName?: string;
  connector: string;
  placement: "local" | "console";
  eventType: string;
  dedupeKey: string;
  subject: string;
  source: Record<string, unknown>;
  payload: Record<string, unknown>;
  links?: Array<{ label: string; url: string }>;
  sensitivity?: "public" | "private" | "restricted";
  occurredAt: string;
  createdAt: string;
};
```

`eventId`, `watchId`, `connector`, `eventType`, and `dedupeKey` MUST be stable
across retries. Connector-specific payloads MUST avoid secrets and unnecessary
raw content.

## NATS Subjects

Watch events MUST be published on normalized NATS subjects:

```text
ravi.watch.<connector>.<event-type>
```

Examples:

```text
ravi.watch.npm.package.version_published
ravi.watch.github.release.published
ravi.watch.github.pull_request.merged
```

The payload `subject` field MUST match the subject used for publication.

When a watch event is delivered through Console delivery, the delivery item
`eventType` SHOULD use the Console event namespace `watch.<connector>.<event>`,
for example `watch.github.pull_request.merged`. The local NATS subject remains
`ravi.watch.<connector>.<event>`.

Triggers MAY subscribe broadly with `ravi.watch.>` or narrowly to connector and
event subjects. Trigger filters SHOULD inspect payload fields such as
`watchId`, `source.repo`, `source.package`, or `eventType`.

## Local Derivation Coverage

A local connector observes state, so it can only announce what it can derive from
two readings. The declaration and the derivation must be the same set.

- An event type MUST be marked local-supported only when the local derivation can
  actually produce it; the connector catalog reads that set from the derivation.
- A watch MUST pay a source read only for the events it subscribes to; optional
  reads (for example PR comments) stay off for watches that did not ask for them.
- A snapshot written before an optional read existed MUST be treated as baseline:
  the first tick after the upgrade records state and emits nothing.
- A consumer that depends on the whole derived set (such as a PR follow) MUST
  request the current set and MUST replace its own watch when that set grows,
  instead of reusing a watch that silently covers less.

## Console Delivery Boundary

Console delivery is not a separate event product. It is the local delivery
bridge for watch events that were produced outside the local process,
especially in Console.

- Console watch runners MUST deliver watch events through Console delivery.
- The local delivery bridge MUST preserve watch event identity when publishing
  to NATS.
- All new Console-produced delivery items SHOULD be watch events.
- Non-watch delivery item types SHOULD be treated as legacy or explicitly
  documented exceptions.

The product `inbox` domain MAY project watch events into actionable inbox items,
but watch events do not need an inbox item to trigger normal automations.

## Trigger Creation From Chats

Ravi SHOULD make it easy to create triggers from the chat where the operator is
standing.

When a trigger is created from a watch command in a chat context, Ravi SHOULD:

- create or reference the watch;
- derive the trigger topic from the watch event subject;
- capture the current chat as the trigger reply source;
- create a normal `ravi triggers` record;
- show the watch id, trigger id, topic, and how to disable both.

The trigger system remains the execution mechanism. Watch does not invent a
second trigger runner.

## PR Publication Follow

- Generated `gh-follow` triggers MUST set `cooldownMs: 0` and `debounceMs: 0`
  for every matching PR event, including review comments, lifecycle and CI.
  Distinct events in the same second MUST each reach the session; timestamps
  MUST NOT substitute for event identity. Existing event-key deduplication and
  trigger-origin loop guards MUST remain active.
- Follow reuse and maintenance MUST repair old cooldown/debounce settings in
  place and refresh the runner. Maintenance MUST preserve the saved recipient
  and disabled state and MUST NOT change unrelated triggers. Repeated repair
  of an already corrected follow MUST perform no additional write or refresh.
- Publication verification and the loaded-runner fingerprint MUST include
  cooldown and debounce settings, so a stale lossy subscription cannot report
  successful follow health. An absent debounce means zero, as in the runner.
- The sanctioned Git Data API publication path is `ravi pr publish`, from
  the publishing Ravi session (see `cli/pr`). A raw
  `POST /pulls` alone is not a completed publication.
- Publication MUST verify the remote branch against the local commit SHA,
  create the PR ready for review, and call the same `ensureGhWatchFollow`
  primitive used by `observeGhBashCommand`. It MUST NOT create another follow
  registry or depend on a shell observer recognizing nested API commands.
- Success MUST require a local CI event producer and a trigger filtered by
  repository and PR, bound to the publishing session, with a runner refresh.
  The existing trigger runner MUST answer a read-only NATS health request
  scoped to its installation DB path, with local producer running state and
  a fingerprint of its loaded subscription. Publication MUST confirm that
  fingerprint matches the desired follow, not merely that a DB row exists.
- Producer eligibility MUST also require a readable generation cursor and
  no persisted WATCH_STATE_* pause. Probe the current files read-only even
  before the first tick. A genuinely empty history is a valid starting point.
  Maintenance MUST count a paused producer as unavailable and preserve its
  row, generation and files, including during catalog changes and orphan
  cleanup. Neither maintenance nor publication may infer a binding.
  Retry after recovery MUST reuse the selected watch and trigger when their
  configuration still matches.
- Automatic retirement MUST revalidate the selected ID, birth, configuration
  revision, provider, resource, active local placement, management marker and
  cursor health under the SQLite writer lock through the soft delete. No
  provider calls or asynchronous work may run inside that transaction.
  Orphan cleanup MUST recheck current follows and pending creations. Queue
  writers MUST take the same installation's SQLite writer lock before reading
  the queue and hold it through atomic replacement. A committed claim keeps
  the existing generation. If retirement wins, the later claim MUST survive
  for reconciliation with a new generation.
  Every automatic retirement MUST read and validate the entire pending queue
  inside that transaction, including catalog upgrades initiated by observation,
  publication or producer reconciliation outside maintenance. Only ENOENT means
  an empty queue. An invalid or unreadable queue MUST block replacement of the
  file and retirement of any managed producer. The sweep MUST defer retirement
  during pending registration until consumption succeeds. A queue failure
  during the tick MUST veto all further automatic retirement for that tick,
  even after an immediate repair. The next tick MUST retry from a fresh read.
  Existing follows MUST still be reconciled. If only queue replacement fails,
  also repair producers for unexpired pending rows from the successful locked
  read. An earlier observation cannot replace a failed locked read.
  Creating a needed replacement
  while keeping the previous generation is allowed.
  Catalog replacement MUST recheck that the candidate still lacks coverage and that
  a healthy active local replacement covers the same repository. A failed
  check leaves the candidate intact. Explicit operator removal is unchanged.
- The follow subscription MUST use `ravi.watch.github.>`: NATS `*` matches
  one token and cannot receive `pull_request.opened` or `workflow_run.completed`.
  Reconciliation MUST repair an existing selected follow's obsolete topic;
  a persisted and loaded subscription to the wrong pattern is still broken.
- Publication MUST validate durable ownership before GitHub I/O and revalidate
  the original publisher at follow registration and completion. Follow health
  MUST compare the loaded subscription against the resolved durable parent;
  closing/pruning the child MUST NOT invalidate a correctly handed-off follow.
- Re-running publication MUST reconcile the selected existing PR: create a
  missing follow, repair stale topic/filter/destination, restore its producer,
  and promote a legacy draft. It MUST reuse the existing PR and trigger ids.
  It MUST NOT enumerate or promote unrelated drafts.
- Partial failures MUST report incomplete publication and permit the same
  command to recover it. Runner refresh MUST be retried even if a previous
  attempt already persisted the desired trigger.
- Independent review MUST be recorded in the PR description with the reviewed
  SHA. Quality Gate is the required CI check; the retired Review Gate MUST NOT
  be reinstated by publication. Ready means eligible for review, not approved.

## Acceptance Criteria

- `ravi watch connectors` lists available connectors and placements.
- `ravi watch create ...` creates a durable watch and prints trigger-ready
  topics.
- Local watches and Console watches emit the same watch event shape.
- A local watch subscribed to `pull_request_comment.created` publishes a new
  comment once, including PR number, url, author and body, and never republishes
  an edit.
- A local GitHub watch subscribed to `pull_request.conflict` publishes one event
  when an open PR stops merging into its base (`mergeable` becomes
  `CONFLICTING`), and `pull_request.conflict_resolved` when it merges again.
  GitHub sends no webhook for this, so the poller reads `mergeable`,
  `baseRefName` and `baseRefOid` in the same `gh pr list` call it already makes
  (no extra API call). An `UNKNOWN` reading (GitHub still computing) MUST keep the
  last known state; a snapshot written before mergeability was read MUST be a
  baseline, never a burst of conflicts for PRs already conflicting. The payload
  carries `repository`, `number`, `pull_request.number`, `headSha`, `mergeable`,
  `baseRefName` and `baseSha`; GitHub does not expose the conflicting files.
- Console-produced watch events arrive through Console delivery and publish normalized
  `ravi.watch...` subjects.
- Ordinary `ravi triggers` subscriptions can react to watch events and reply in
  the chat where the trigger was created.

## Local snapshot ownership

- A local poller MUST use the installation state root once. The only writable
  cursor is `watch-local/<id>.<createdAt>.json`. Its v2 envelope MUST match
  the row's ID and creation time in milliseconds. An edit keeps this identity.
  A revival MUST advance creation time even with a stalled or regressing clock.
  Removal MUST retire the generation and retain its files.
- Old v1 snapshots at `watch-local/<id>.json` and
  `watch-local/watch-local/<id>.json` contain no generation. For an existing
  watch, the runner MUST pause on unbound files, even a single or identical
  pair. File timestamps, equal bytes and deterministic IDs cannot prove ownership.
  A verified operator MAY bind exactly one valid source, or explicitly attest
  that both predate this generation, following RUNBOOK. The decision MUST pin
  both SHA-256 values including absence. Never combine histories, pick by mtime,
  overwrite a bound cursor on retry, or delete originals.
- For an insert or revival the DB writer knows that any pre-existing raw files
  precede this generation. It MUST record that fact before exposing the row.
  A first successful reading without prior state MUST publish nothing. A valid
  imported reading MUST participate in the very next comparison, including
  comments, workflow runs and mergeability.
- An invalid cursor, changed source set, or generation mismatch MUST block that
  poll without advancing or emitting. Advancement MUST reject a changed cursor
  and revalidate the active generation under the lifecycle writer lock.
  Before each publish and delivery mark the runner MUST recheck the generation.
  Already submitted sends cannot be recalled.
- The same identity check MUST apply before each provider call, during cursor
  advancement and between sends. A changed updatedAt invalidates the in-flight
  poll while the generation cursor survives an ordinary edit. Configuration
  edits and status changes MUST advance updatedAt even within one millisecond
  or on a clock rollback. Health and event marks leave this revision intact.
  An edit after advance suppresses any remaining sends, including the first
  if none has started. The 20-second
  per-call limit and child shutdown rules in watch/connectors/github apply
  to the last call as well. A stop after advancement ends the batch, with no
  retry of its unsent remainder and no replay of its sent prefix.
- A local cursor failure MUST persist a WATCH_STATE_* lastErrorCode on the
  matching active row without changing its configured status. A successful
  advance clears that health signal. Releases MUST carry a standalone
  offline inventory and reconciliation tool and this domain's runbook.
- Each uninterrupted tick MUST consider every active local GitHub watch,
  including rows beyond the first listing page. Console coverage MUST be
  rechecked for the same repository regardless of ordering or page size.
- The offline tool MUST require an existing absolute directory for inventory,
  inspection and binding. An empty directory is valid. A missing root MUST
  fail without creating it.