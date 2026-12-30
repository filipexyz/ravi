---
id: cli/update
title: "Package update and managed runtime reconciliation"
kind: capability
domain: cli
capabilities:
  - update
tags:
  - cli
  - pm2
  - lifecycle
applies_to:
  - src/cli/commands/update.ts
  - src/managed-runtime-rebind.ts
  - src/pm2.ts
  - src/cli/commands/daemon.ts
  - src/cli/commands/channels.ts
  - src/update-from-turn.ts
  - src/runtime/planned-update.ts
  - src/runtime/restart-checkpoint.ts
  - src/runtime/update-epoch.ts
  - src/distribution/catalog-fetch.ts
owners:
  - ravi-dev
status: active
normative: true
---
# Package update and managed runtime reconciliation

## Invariants

- `ravi update` MUST reconcile every managed Ravi process that was online
  before the package update, including `ravi-channels`. Restart is mandatory;
  there MUST NOT be a `--no-restart` or equivalent bypass.
- Reconciliation MUST verify the successor's boot identity against the updated
  bundle. A new disk package version or matching PM2 path alone MUST NOT prove
  a live process adopted the update.
- A managed process that was stopped MUST NOT be started by the update.
- The result MUST expose warnings naming stale or unverifiable siblings and
  the explicit commands needed to reconcile them. Missing native intake MUST
  be reported when native channels are enabled.
- A failed reconciliation MUST fail the update result even if package
  installation succeeded. It MUST NOT claim the runtime is updated.
- An unreadable PM2 snapshot MUST fail closed; it MUST NOT be treated as an
  empty installation. Supervisor exit zero MUST be checked against live
  successor identities before the calling update reports success.
- Leading PM2 version/diagnostic banners MUST NOT make an otherwise valid
  `jlist` snapshot unreadable. All registry readers MUST share the parser and
  reject malformed/truncated/non-array payloads without logging registry data.
- Failed PM2 reads and build/reconciliation failures MUST retain their caught
  cause through the public diagnostic. A boot receipt persistence failure MUST
  emit a diagnostic warning while leaving the process identity unverifiable.
- Runtime-rebind tests MUST own and clean up their state directory independently
  of the package fixture and any caller-provided `RAVI_STATE_DIR`; tests MUST
  restore the inherited environment and leave the caller's receipts untouched.
- This restart mandate belongs to the explicit `update` operation. Status
  reads and env-file mutations MUST NOT automatically restart processes.
- Managed launchers MUST survive replacement of the installed package. PM2
  MUST execute the daemon bundle directly through the inert-stdin launcher,
  without selecting its Bun container because a parent directory contains
  `bun`. The launched argv and process registration MUST satisfy the existing
  state boundary without relaxing its identity checks.
- Daemon and channel registration MUST clear inherited session, gateway and
  supervisor routing context, including context retained by the PM2 manager.
  Starting a service MUST NOT turn it into a remote CLI invocation. PM2
  registration MUST overwrite retained context with empty tombstones, and the
  shell launcher MUST unset those keys before executing Bun. The application
  MUST receive absent context keys; an explicit empty context key is invalid
  broker caller identity and MUST NOT be accepted as local authority.
- The channels launcher MUST preserve its existing PM2 identity: canonical Bun
  executable and exactly `[bundle, "channels", "run"]` arguments. Its shell
  MUST clear context before exec without routing through PM2's Bun container.
  Bun installation directories containing spaces and quotes MUST remain valid.
  The launcher MUST pin executable lookup to canonical Bun, retain the package
  working directory, and reject an unsupported canonical executable filename
  or a conflicting package-local filename/PM2 process name/namespace before
  stopping any process. PM2
  itself MUST be resolved in the original caller PATH before Bun PATH is pinned.
- Operator CLI commands targeting real state MUST run in the operator's
  terminal, on that state, as a schema consumer (`quality/state-boundary`).
  Local lifecycle and recovery operations MUST remain usable when the daemon
  is unavailable or state is not prepared for the installed release, without
  opening or migrating real databases. Runtime contexts MUST never gain an
  operator fallback.
- Update MUST prepare and validate its launcher before disrupting managed
  processes, and wait for the new daemon's exact-release readiness before
  starting channel consumers. A failed candidate MUST NOT be reported as
  recovered based only on PM2 online or a boot receipt. Recovery MUST preserve
  schema ownership. A database is rolled back only together with its package,
  from a snapshot taken while no process owned the stores ("Snapshot and
  rollback" below); nothing else rolls a database back.
- A process Ravi recreates in PM2 MUST keep the PATH of the registration it
  replaces. PM2 gives a new process the environment of whoever starts it, and
  an update or restart run from a non-interactive shell (an SSH command, a
  detached worker) has no login-shell directories such as `~/.bun/bin`, where
  `omni`, `claude` and `pm2` live: the successor then cannot run what its
  predecessor ran, while every login shell still can. The supervisor (daemon
  and runner), the standby of `ravi daemon restart` and the recreation of the
  runner by `ravi channels` MUST append to the caller's PATH the absolute
  entries of the predecessor's `pm2_env.PATH` that it lacks. They are appended,
  never prepended, so what the caller already resolves keeps winning; relative
  and empty entries are never inherited; a predecessor with no recorded PATH
  adds nothing of its own. The restart that adopts a pre-fence database
  (`adopt-on-start`) reads the predecessor's PATH before it removes the
  registration. `ravi daemon stop` followed by `ravi daemon start` has no
  predecessor to read.
  After the inherited entries, every recreation also appends the directories
  this installation already knows hold its tools, when they are absolute and
  exist: the directory of the bun that runs Ravi (`RAVI_PM2_EXECUTABLE`) and the
  `bin` of the bun global install that holds the package
  (`<install>/install/global/node_modules/ravi.bot`). A host that already lost
  `~/.bun/bin` gets it back at its next update or restart, even when the
  recorded PATH no longer has it. Only PATH is carried: every other variable
  still follows the caller, and the retained runtime context is still cleared.

## Signed catalog fetch (install from a GitHub release)

`ravi update` on an install that follows the signed releases first fetches the
signed catalog of its channel from the public GitHub releases
(`src/distribution/catalog-fetch.ts`), then chooses and stages the release as
before. Named tests are in `src/distribution/catalog-fetch.test.ts`.

- Only the active release fetches: the CLI must be the active release and pass
  its identity check before anything is downloaded, and the fetch runs under
  `update.lock`. The active release is read again once `update.lock` is held,
  before any request: an update that activated another release in between makes
  this one refuse with nothing fetched or written ("a CLI that stopped being the
  active release never fetches the catalog"; the order identity, check, lock,
  fetch and the expiry-blind identity policy: "how ravi update wires the fetch";
  the first hop never fetches: "the first hop from npm (bootstrap) never
  fetches"). The identity check needs an
  installed catalog: with none, the update is refused before any request and
  the first catalog comes from `ravi-stage-from-dir.js`. The identity check reads the installed catalog without judging
  its expiry (it confirms a release this install already activated and
  authorizes nothing new); activation re-reads the catalog in full, expiry
  included.
- The release listing (`api.github.com`) only says which tag holds the newest
  catalog of the channel and platform; it is not trusted. The catalog is read
  from that tag's asset on `github.com` and accepted only by `installCatalog`:
  signed by the key of the anchor already in the account home, unexpired,
  generation at or above the anchor floor and not older than the installed
  catalog. The anchor is never written. ("valid release", "signature swapped",
  "catalog from another key", "generation older than the installed one, or
  below the anchor floor", "expired catalog".)
- An expired installed catalog does not stop its own renewal: the requested
  channel comes from the explicit selector or from the active release's own
  manifest, never from the catalog, also when the update is handed to the
  detached worker. ("installed catalog expired 91 days ago", "the requested
  channel is resolved without the catalog".)
- The read of the installed generation, the comparison and the replacement run
  under a kernel lock per account and platform, shared with the offline
  importer, so two writers never make the installed generation go back. A
  writer that cannot get the lock in time is refused before reading anything.
  ("while another writer holds the catalog lock", "generation 3 then generation
  2".)
- Every refusal leaves the installed catalog byte for byte as it was: a failed
  connection, an HTTP error, an oversized listing or catalog, a redirect off
  GitHub, a bad signature, an older generation, a busy lock. ("network down",
  "listing rate-limited", "catalog asset larger than the policy limit",
  "release listing larger than its limit", "a redirect of the catalog to a host
  outside GitHub".)
- Whether the catalog was written is decided by where the failure happened,
  never by comparing bytes: only a failure after the rename (the directory sync)
  says the catalog was written, and the update goes on with it. A refusal of a
  catalog equal to the installed one stays a refusal. ("payload equal to the
  installed one with a forged signature", "installed catalog itself expired and
  served again", "directory sync fails after the rename", "classification is by
  type only".)
- The file written holds only the signed `payload` and `signature`, and its
  exact bytes, final newline included, are checked against the limit the
  operator file reader enforces before any temporary file exists: a catalog
  that could not be read back is refused and the installed one stays ("the
  written catalog file always fits the limit its reader enforces"). The expiry
  is judged with the time read once the catalog lock is held ("the expiry clock
  of a catalog write is read once the catalog lock is held").
- A catalog installed by the fetch stays installed if the update is refused
  afterwards (busy lock elsewhere, PM2, an interrupted update); it is only ever
  replaced by a newer generation.
- `--version <v>` reads the catalog of tag `v<v>` and no listing. ("--version
  reads that tag's catalog directly".)
- A failed fetch does not stop the update: it is said as a warning (in the
  output and in `warnings`) and the update goes on with the catalog already
  imported, so a machine without internet keeps the manual import
  (`ravi-stage-from-dir.js`). `warnings` is part of a successful result only:
  when the update then fails (for example an expired catalog that could not be
  renewed), the error is what is reported. Not part of this contract: telling a tampered
  catalog apart from a missing network.
- When the chosen release is already active, the command says so with the
  notice of the already active release below (a single notice, whether the
  catalog was fetched or imported by hand).
- The first hop from an npm install (`ravi-bootstrap.js`) does not fetch.

## Forward update checkpoint

Under the update lock, a forward replacement of an online daemon MUST pair the predecessor stop and successor launch with one fresh restart epoch. Before removing the predecessor, the supervisor creates the state directory's restart reason exclusively, preserving an existing caller's file. It records the predecessor PID and start time, the creation time, the epoch and the supervisor PID; reusing another update's checkpoint requires the same predecessor and a supervisor that has exited. It supplies that epoch to the daemon launch through the PM2 allowlist. The runner does not use it. Operator rollback MUST NOT issue a forward update checkpoint.

If removal fails and PM2 still lists the same online daemon and PID, the supervisor MUST withdraw only the unchanged checkpoint it created. A missing or replaced checkpoint, an uncertain stop or a stopped predecessor MUST NOT cause any caller intent to be deleted. A retry pairs a new epoch with its launch. The supervisor, ordinary CLI writer and daemon MUST serialize changes and consumption through the same stable sidecar lock. Ownership comparison and withdrawal occur under one acquisition. Release the lock before any process operations. Boot retries busy lock acquisition asynchronously for up to 15 seconds. Consumption runs once after acquisition. Persistent contention fails closed with a diagnostic and leaves the intent for another boot. Shutdown keeps its bounded synchronous wait. A CLI writer MUST propagate read errors other than a missing file and preserve the unreadable intent.

Only a consumed checkpoint matching that launch within the one-hour window, with a valid predecessor PID and no caller override, selects the planned path in `daemon/restart/crash-recovery`. Neither a restart message, a version change, a leftover environment variable after the checkpoint was consumed nor a previous update result qualifies. Not part of this contract: binding the checkpoint to one process start. Within the window, a later launch that inherits the epoch from PM2 before any launch consumed the checkpoint is treated as the successor.

A runner delete can take effect before the read that confirms it fails, or PM2 can report a failure after removing it. A stop that tried to remove the runner MUST then restore intake under a single verified owner, or keep the `update-refused` recovery intent, also when the stop throws instead of returning a failure. On the stop-first path the predecessor is still the single owner and intake comes back (`update.test.ts` › `stop-first: restores intake under the predecessor when the read confirming the runner's delete throws once (B30)`, `stop-first: restores intake when the runner's delete reports a failure after removing it (B30)`); when reads keep failing, the intent is kept (`stop-first: keeps the intake recovery intent when PM2 reads keep failing after the runner's delete (B30)`). On the coordinated path the successor already runs, no single owner is verified, and the intent is kept (`coordinated: keeps the intake recovery intent when the read confirming the runner's delete throws (B30)`).

## Waypoint and stability (supervisor)

These rules run in the supervisor, which is the target release's bundle, so
the refusals also hold for an update started by an older CLI. The text of a
refusal does not: an older CLI starts the supervisor with its output ignored
and does not read `supervisor-refused.json`, so it prints its own generic
failure; the refusal's text reaches the operator on the next run, through the
CLI that run installed.

- A state written before the thread fence (`adopt-on-start`) that a release
  older than 3.261113.2 last prepared, or that has no readiness markers
  (`state_schema_versions`, `1:<release>`), needs the waypoint 3.261113.3.
  Not 3.261113.2: its own CLI registers the daemon in PM2 through a launcher
  whose path contains "bun", PM2 then runs it inside its Bun container, and
  the state boundary of that same release refuses the process
  (`REAL_STATE_ACCESS_REFUSED`, a crash loop); 3.261113.3 registers through
  `/bin/sh` and prepares the state the same way. A state 3.261113.2 prepared
  stays adoptable as it is.
  The update MUST NOT take the waypoint by itself: a target that failed after
  it rolled back to the waypoint, not to the release running before the update
  (the incident behind PR #1418). Whatever the update knows of the running
  release (its boot receipt, PM2's record, `--running-release`), the supervisor
  MUST refuse such a state before PM2 is read and before anything stops, with
  `UPDATE_WAYPOINT_REQUIRED`. The message of the operator's command is in
  Portuguese (a signed GitHub release's rebind gives a one-sentence English
  refusal with no steps, `managed-runtime-rebind.ts`): the reason (the
  release that prepared the state, the target, the waypoint, why the update
  does not go through it alone), that nothing was stopped but the installed
  package (or the checkout) is already the target, and what to do: for a
  source checkout, the steps by hand (`git -C '<checkout>' fetch --tags`,
  `git -C '<checkout>' switch --detach v3.261113.3`, build,
  `ravi daemon restart -m "waypoint"` and `ravi channels restart`, then
  `ravi update --next`); for an installed Ravi, that no `ravi update` command
  takes the step (`ravi update --version` is refused) and that the operator
  must authorize the waypoint separately; and that the
  RUNBOOK's "Waypoint" section describes each step. (`update-rollback.test.ts`,
  "refuses an update that would go through the waypoint, before any stop: the
  operator takes it by hand", reads the code, the reason, that no
  `ravi update --version` step is given, the RUNBOOK reference and that no hop
  or event follows; `update-preflight.test.ts` reads the English builder
  `waypointRequiredMessage`; the Portuguese steps of the real refusal
  (`waypointByHandMessage`, the branch `managed-runtime-rebind.ts` takes)
  have no test that reads them.)
- On a signed GitHub release, when the selected release is already the active
  one, `ravi update` MUST say so in English before "Active release:". A
  channel selection (no `--version`) says that no newer release is imported,
  points to the attestation and sha256 checks of the "Install" section of `docs/start/install.mdx`
  and prints the import step. `--version` equal to the active release says
  that version is already active and, when the channel head of the imported
  catalog is a different release, names it with the command that activates it;
  it MUST NOT say that nothing newer is imported then. When the signed catalog
  of the channel was just fetched and accepted (see "Signed catalog fetch"), a
  channel selection instead says the fetched catalog names the active release
  as the channel head, without the manual import step, and `--version` equal
  to that head says only that the version is already active and how to look
  for a newer release; neither claims the release listing as the source. The
  notice itself reads only the catalog in the home, fetches nothing, and
  changes neither the exit code nor the result. (`update-refusal-message.test.ts`,
  "update notice: ..."; `catalog-fetch.test.ts`, "what ravi update says when
  nothing is newer", "ravi update --version names the requested version".)
- A release that can roll back starts the previous release, on a rollback,
  through that release's own `ravi daemon start`, which stops and deletes a
  pre-PM2 service (`~/Library/LaunchAgents/sh.ravi.daemon.plist`,
  `/etc/systemd/system/ravi.service`). A path counts as absent only when the
  filesystem says so (ENOENT, ENOTDIR); one that cannot be inspected counts as
  present (fail closed). While one is present, an update that can roll back
  MUST refuse with `UPDATE_LEGACY_SERVICE`, nothing stopped, when it plans
  and again just before it stops. `ravi update --rollback` MUST refuse with
  `UPDATE_LEGACY_SERVICE`, nothing removed, when the command plans (its preview
  and its run), when its supervisor plans again, and as the rollback begins; the supervisor records it as its
  refusal and the command reports that code. Each such message, in Portuguese,
  says nothing was stopped and to remove that service first. An automatic
  rollback that finds the service as it begins removes and starts nothing and
  records `rollback-failed` (step `stop`). Its message names the previous
  processes whose delete PM2 confirmed (the daemon, and the runner when one was
  registered), or says PM2 confirmed none; whatever that number, zero
  included, it says the new release's processes may be online and to check
  `ravi daemon status` and `pm2 jlist` and escalate; it never says that Ravi
  is down nor that nothing was stopped. The RUNBOOK ties running the command
  again to a refusal before any stop only. Known limit: these checks are best
  effort; the PM2 reads (up to about 2 min with retry) run after the last
  check, and a service created in that window is not seen. (`update-rollback.test.ts`: "finds a service file,
  says absent only when the filesystem says so, and fails closed otherwise";
  "refuses an update that can roll back, before any stop, while a pre-PM2
  service is present"; "refuses with UPDATE_LEGACY_SERVICE as its code, in the
  plan and through the command"; "refuses before any stop while a pre-PM2
  service is present"; "publishes UPDATE_LEGACY_SERVICE at the moments the
  command plans: preview and run"; "records a pre-PM2 service found by the
  rollback's supervisor as its refusal, with its code"; "checks the pre-PM2
  service again just before the stop, with nothing removed"; "tells its
  automatic rollback that the update already stopped the processes"; "names
  only the daemon when no runner was registered, as the update removed only the
  daemon"; "says PM2 confirmed no removal by the update when the predecessors
  left PM2 on their own after its last check". The refusal as the rollback
  itself begins has no named test here: `rollBackUpdate` reaches it only after
  the GitHub identity checks, which `github-distribution.test.ts` exercises.)
- The supervisor starts in the package directory of the release the CLI
  installed, which a global install replaces (on Linux it is then deleted, and
  every command spawned from it fails). Its entry (`runUpdateSupervisorEntry`)
  MUST leave it for the home directory, or `/` without one, before the
  supervisor reads PM2, only for a supervisor request; every PM2 read runs from
  that directory too. Known limit: a strict read that never answers holds its
  caller up to about 61 s (30 s, 1 s, 30 s), for every strict caller, the
  daemon's included; it fails closed after that. A CLI of this release passes the state directory absolute, so the supervisor
  uses the state that CLI chose. The entry also anchors a relative one to the
  directory the supervisor started in, before leaving it, as the supervisor
  always read it. Known limit: an older CLI (3.260927.5, say) passes a relative
  state directory as it got it, without the directory it was resolved against;
  the supervisor then anchors it to its own start (the package directory),
  which is the operator's only if the update ran from there. Use an absolute
  `RAVI_STATE_DIR` with an older CLI. ("update supervisor state directory": the anchoring, and the same
  update lock held by two processes for a relative state directory.) A strict PM2 read waits up to 30 s with a 64 MiB output
  limit, MUST be tried once more after 1 s, and MUST fail closed naming the
  reason (no answer in time, more than the output limit, or PM2's exit status
  with its last error line); a display read tries once, 10 s, and shows no
  processes when PM2 cannot be read. (`update-rollback.test.ts`: "update
  supervisor working directory"; `pm2.test.ts`: "strict PM2 read",
  "stableWorkingDirectory", "describePm2ReadFailure", "pm2JlistOptions".)
- Pending, not proven yet: a Linux rehearsal of an update from 3.260927.5 that
  meets this refusal and goes through the waypoint by hand, on Ubuntu 24.04
  with PM2 6.0.14 and 7.1.4. Until it passes, the release that carries PR
  #1418 stays on hold for Linux customers.
- After the runtime converges and PM2 is saved, the supervisor MUST watch the
  converged processes for a stability window (30 s by default,
  `RAVI_UPDATE_STABILITY_WINDOW_MS`, at most 300 s). A new PID or start time,
  or a runtime that stops being converged, MUST fail the update instead of
  reporting success. PM2 reads count inside the window: it MUST end by its
  deadline even when each read is slow.
- The window MUST end before the starting CLI stops waiting. The CLI declares
  its wait in `RAVI_UPDATE_SUPERVISOR_BUDGET_MS`, and the supervisor keeps 10 s
  of that budget for its exit and the CLI's verification. With no declaration
  (a CLI that predates the window, which waits 30 s up to 3.261113.2 and 90 s
  from 3.261113.3) the supervisor MUST NOT run a window: it answers right
  after convergence, as before the window existed.
- `ravi daemon restart` and `ravi daemon start` do not check the waypoint yet
  (follow-up): after a waypoint refusal, the next step is the commands the
  refusal names, not a restart.
- A refusal before any stop MUST be left in
  `<state>/updates/supervisor-refused.json`. The CLI MUST capture the
  supervisor's output in `<state>/updates/supervisor.log`, read a refusal
  recorded since the supervisor started, and fail with that code and message
  instead of a generic convergence failure. Any other failure MUST name the
  supervisor log.
- Still open: the refusal comes after the package is installed, and a process
  that was stopped stays stopped (the CLI that verifies the result predates a
  change to that rule).

## Snapshot and rollback (supervisor)

- An update can roll back when the target is a release of the signed GitHub
  distribution (its retained package and release store), the daemon that was
  running proved its release with a boot receipt and ran from that same
  install, and that release is not the target. A bun or npm global install in
  that position is refused, not rolled back (see the refusal below). Any
  other update (no daemon with a boot receipt, a source checkout) MUST run as
  before: no snapshot, no rollback, coordinated replacement where it applied.
- One update supervisor MUST run per state directory: it holds
  `<state>/updates/update.lock` for its whole life, and a second one MUST
  refuse with `UPDATE_IN_PROGRESS` before any stop (recorded and read back like
  the waypoint's refusal). The lock is released with its process.
- Before any stop, an update that can roll back MUST plan its snapshot. The
  stores are `runtimeStateDatabasePaths` with each database's `-wal` and
  `-journal`. It MUST refuse with `UPDATE_SNAPSHOT_SPACE` before any stop when
  the state disk cannot hold the copy: on a filesystem without copy-on-write
  clones, the stores' size plus the larger of 10% and 256 MiB, against free
  space plus earlier snapshots; with clones, 256 MiB plus any store on another
  disk, against free space only (an earlier clone shares its blocks with the
  live stores, so deleting it frees almost nothing). A store on another disk
  MUST also have its size plus that margin free on its own disk, for the
  restore. The refusal is recorded and read back like the waypoint's.
- Such an update MUST stop both processes before it starts the target, with no
  coordinated overlap. After the stop it MUST confirm the stopped PIDs exited,
  and it MUST hold every lock a daemon takes before opening a store
  (`daemon-schema-owner.lock` and each `<store>.schema.lock`) while it copies.
  The manifest is written last. Only the latest update's snapshot is kept, in
  `<state>/updates/snapshots/<id>/`.
- A snapshot that cannot be taken after the stop MUST NOT start the target, on
  any update that can roll back:
  the release that wrote the state MUST come back on it by itself, with
  nothing to restore, and the result is `rolled-back`, saying why.
- When the target does not converge, does not stay up for the stability
  window, or the rebind fails after the snapshot, the supervisor MUST roll
  back:
  - remove both processes from PM2 and confirm they exited;
  - under the store locks, put the snapshot back with renames on each disk:
    the snapshot copy of a store on another disk is first copied next to it
    (a failure there moves nothing); then, store by store, the live files
    (including `-wal`, `-shm` and any store the target created) move aside on
    their own disk (`<snapshot>/candidate/`, or `.ravi-update-candidate-<id>/`
    next to a store on another disk), and the snapshot files move into place.
    `restore.json` MUST list every move and whether it was done, updated after
    each one; a restore that stops MUST end the rollback as `rollback-failed`
    at the step it stopped at, with nothing started afterwards (no test makes
    the restore itself fail inside the executor and reads the absence of a
    start; the closest is "refuses to restore while the target's PM2 entry
    cannot be removed, and starts nothing", `github-distribution.test.ts`);
  - settle thread fence leftovers;
  - put the previous exact release back from its retained signed release (a bun/npm install never gets here:
    it is refused before any stop, see below);
  - start the daemon, then the channel runner if it was online, through that
    release's own CLI (`daemon start`, `channels start`), without target
    routing or runtime context;
  - count the daemon only once it reached the schema phase `ready` (its boot
    receipt is written before that); a release older than 3.261109.1 records
    no schema phase, so there its boot receipt and the window decide. Then
    save PM2, verify both identities
    against that release, and hold them for the stability window
    (`RAVI_UPDATE_STABILITY_WINDOW_MS`, 30 s by default, also when the CLI
    declared no budget). A daemon that never gets ready, or a process that
    restarts in the window, MUST end as `rollback-failed`, not `rolled-back`.
- A rollback MUST NOT delete what the target wrote: its files stay in
  `candidate/` until the next update. One snapshot MUST NOT be restored twice
  (`restore.json`).
- The supervisor MUST record `<state>/updates/supervisor-result.json`
  (`converged`, `rolled-back`, `rollback-failed` or `failed`) with the snapshot
  time, the restore time and where the target's files are. A failed rollback
  also records its step and the manual commands for the state it left; an
  error thrown inside a step MUST end as a failure of that step, and one
  thrown by the rollback itself as `rollback-failed` at step `unknown`, with
  where to read what it did. The CLI
  waits for the longest limited run plus the restore's share
  (`updateSupervisorWaitMs`, 21.5 min with the default stability window; see
  the state-boundary SPEC) and fails with `UPDATE_ROLLED_BACK` or
  `UPDATE_ROLLBACK_FAILED` from that record. When that wait ends with the
  supervisor still running and no record yet, the cutover of `ravi update`
  fails with `UPDATE_STILL_RUNNING` and does not say Ravi was updated; the
  record still holds the outcome. A rollback recorded at step `boot` (the
  previous release's daemon started but still not ready at its bound, no
  runner started) is `UPDATE_STILL_RUNNING` too, naming `ravi daemon status`
  and then `ravi channels start`. (`ravi update --rollback` reports such a wait
  as `UPDATE_ROLLBACK_FAILED`, saying the supervisor may still run.) The first
  update to this release is driven by the previous CLI, which waits its own
  shorter limit and may say the runtime did not converge while the supervisor
  still runs; see the RUNBOOK.
- Not part of this contract (no test proves them; the text the code prints is
  free to change): what a failed rollback of a signed GitHub release tells the
  operator to do by hand (today it points at `distribution/pending.json`, the
  restore journal and `restore.json`, and says to start nothing); the wording
  of the refusal for a cut rollback (that the commands are not to be run as
  printed) and what the cut rollback of a signed GitHub release says (inspect
  `restore.json` and both retained releases, start nothing); the `mv -n`
  commands that moved live files aside and the start lines, which belonged to
  the store-less way back of a bun or npm install, refused now.

## Operator rollback (`ravi update --rollback`)

- `ravi update --rollback` has two protocols, and the supervisor tells them
  apart by its request. (1) A transaction of the signed GitHub distribution
  that can be recovered locally: one still pending, or one whose confirmed
  receipt (`committed.json`) is valid, read from the verified CLI of either of
  the two retained releases. The CLI plans the recovery from the retained
  releases, shows `recover-local` in its preview and, with `--execute`, sends
  the supervisor a request of schema 3 carrying the `recoveryId` of the
  transaction it read; the supervisor MUST refuse a `recoveryId` that no
  longer names that transaction and records the outcome with that id. A
  transaction in a phase that needs no new database restore takes only the
  steps left; the latest-snapshot rules below belong to protocol (2), not to
  this one. A first hop from a legacy install is handled earlier, apart from
  both. (2) The snapshot rollback of the last update, a request of schema 2
  carrying the snapshot's id: it is reached by an install with no recoverable
  GitHub transaction and no retained managed GitHub receipt (a managed install
  without one answers that it has no retained rollback receipt; a bun or npm
  global install, which this protocol refuses, below; a source checkout is
  refused as before). No run of `ravi update --rollback` that starts from a
  stable bun or npm install succeeds; the way back that runs is (1), and the
  update's own automatic rollback on a signed GitHub release, which has no
  operator command of its own. Evidence, by layer: tests exercise the
  retained-release recovery planned by the retained CLI and the supervisor's
  schema 3 request (`github-distribution.test.ts`); no test drives the
  preview's `recover-local` output or the CLI of each retained release through
  `ravi update --rollback` end to end (a follow-up).
  The rollback of protocol (1), and the automatic one,
  MUST go back to the release before the last update, with its state as of the
  snapshot: stop both processes, restore under the store locks, put back the
  exact previous release from its retained signed release, start it through
  its own CLI, and hold it for the stability window. With `--execute` all of
  it MUST run in the update supervisor, the same detached process as an
  update's rebind, which outlives the command: a closed terminal, a lost SSH
  session or a Ctrl-C after the first stop MUST NOT cut it. The supervisor
  MUST make the plan again under the update lock and refuse, before any stop,
  when the latest snapshot is not the one the preview named; the outcome goes
  to `<state>/updates/supervisor-result.json`, which the command reports.
- It MUST be a preview unless `--execute` is given (the contract's dry-run,
  exit 3), naming the release it leaves, the release it goes back to, the
  snapshot's time and where what was written since then is kept.
- Before stopping anything it MUST refuse with `UPDATE_ROLLBACK_UNAVAILABLE`
  when there is no update snapshot, when the latest one was already restored
  (or a restore of it was cut short), when a copy its manifest lists is
  missing, cannot be read or is not the size it was copied with, when the
  daemon does not run
  from a global install, when the daemon's verified release is not the target
  of that update, when the command's own release is not the one installed
  where the daemon runs from (the rollback runs in that install's supervisor),
  or when the caller runs inside the daemon's process tree
  (`update-rollback.test.ts`: "refuses with nothing stopped when it cannot go
  back from here" proves no snapshot, a snapshot already restored and a daemon
  on another release; "refuses before any stop when a copy of the snapshot is
  gone, in the preview and under the lock" proves the missing copy; the rest
  are not proven by a test of their own). The rollback
  itself, automatic or not, MUST check the snapshot's copies again before its
  first `pm2 delete` and stop nothing when one is gone. The snapshot
  request (protocol 2) to the supervisor MUST be schema 2, which a supervisor
  from before `ravi update --rollback` refuses instead of reading it as a
  rebind. Before
  planning, it MUST refuse with `UPDATE_IN_PROGRESS` while another process's
  supervisor holds the update lock (an update, or a rollback whose command was
  cut), pointing at `supervisor-result.json` and `supervisor.log`; that probe
  records no refusal and creates nothing where no update ever ran. Only then, when neither process runs under PM2 next to an
  unused snapshot (a rollback cut after its stop), the refusal MUST say so
  and give the commands for
  whoever recovers the host: the snapshot's restore, the version guard
  (`ravi --version` must print the previous release, or the target's when the
  snapshot cannot be put back) and the start lines; once a restore ran, its
  `restore.json` and the guard and the start lines. No command reinstalls a
  release. Commands in a refusal or a failure
  MUST come one per line after where they are kept (`finish-by-hand.txt` next to
  the snapshot, written by a run with `--execute` and never by the preview, or
  `supervisor-result.json`): a message line past 2048
  characters reaches the operator as `[redacted:oversize]`. A result the
  supervisor cannot write MUST NOT turn a rollback that ran into a failure.
- An update that can roll back and `ravi update --rollback` MUST refuse a bun or
  npm global install before any stop, restore, install or snapshot, because the
  way back would reinstall the previous release from npm, where Ravi is no
  longer published. The refusal stops no process, restores nothing, installs
  nothing and plans no snapshot. It may still read PM2 (`pm2 jlist`) and the
  state before it refuses; the proof of "nothing called" is for the injected
  executor and rebind only. The update lock and `supervisor-refused.json`
  belong to the supervisor alone: only its plan under the lock holds the lock
  for the length of the check and records the refusal there; the preview and
  the run of the CLI refuse without either.
  This change removed the registry probe that ran before the stop
  (`releaseInRegistry`: a request to the registry for `ravi.bot@<previous>`)
  and the waypoint's `install -g`. The update's managed rebind refuses with `UPDATE_PREVIOUS_RELEASE_UNAVAILABLE`
  when it plans a bun/npm rollback; the plain `ravi update` of a bun/npm global
  install is refused earlier, with `UPDATE_NPM_UNSUPPORTED`, before PM2 is read.
  `ravi update --rollback` refuses with `UPDATE_NPM_UNSUPPORTED` in its preview,
  its run and its supervisor's plan under the update lock; `rollBackUpdate`
  returns a failed outcome with no commands and the waypoint hop refuses at
  once. No rollback or waypoint path runs `install -g ravi.bot@...`, and none
  of them probes a registry for a release.
  (`update-rollback.test.ts`: "refuses an update whose rollback would reinstall
  from npm, before any stop and before any snapshot"; "plans nothing: the
  preview of `ravi update --rollback` refuses with UPDATE_NPM_UNSUPPORTED";
  "refuses through the command, in the preview and with --execute, without
  starting the supervisor"; "refuses in the supervisor, under the lock, before
  it stops, restores or installs anything"; "records a bun/npm rollback refused
  under the lock as the supervisor's refusal, with its code"; "refuses a bun or npm global
  install before it stops, restores or installs anything"; "refuses before
  installing, stopping or starting anything: the waypoint came from npm".) After
  its first read, the update MUST check again that each managed process is the
  one it started from (pid and start time) and refuse with
  `UPDATE_RUNTIME_CHANGED` before any stop or snapshot when PM2 started one
  again meanwhile (a PM2 read that fails is tried once more first): that
  process runs the installed target, and the snapshot would keep its writes as
  the previous release's state.
- It takes no release selector, and `--execute` without `--rollback` is a
  usage error. Its supervisor MUST hold `<state>/updates/update.lock` while it
  runs (`UPDATE_IN_PROGRESS` when another update holds it). A rollback that stops
  MUST end as `UPDATE_ROLLBACK_FAILED` with the step and the commands.

## Detached execution

- `ravi update` started inside the daemon's process tree (an agent tool, a
  cron shell job, a hook) MUST NOT install, stop or rebind anything in that
  process. It MUST hand the request to a detached child, which starts a worker
  and exits at once, so the worker is reparented outside the tree. The caller
  returns the run id, the log path and the result path.
- If the detached child cannot be started, the update MUST be refused with
  `UPDATE_DETACH_FAILED`. It MUST NOT fall back to running inline. A launch
  counts as started only after the process reports `spawn`; a launch failure
  reported as an `error` event MUST take the same refusal path and MUST NOT
  escape as an unhandled event.
- Whether the caller is inside the daemon's process tree MUST come from a
  strict PM2 read, tested against every registration named `ravi` (a
  supervised restart lists the successor and the predecessor at once). A PM2
  that cannot be read, and an ancestry that cannot be read (`/proc` on Linux,
  `ps` otherwise), loops or is deeper than the walk, is an unknown position
  and MUST NOT be taken for "outside": the CLI MUST refuse with `UPDATE_FAILED` before it
  detaches, installs or stops anything, and the supervisor MUST refuse as below.
  Usage errors are reported before the read. The detached child and the worker
  decide by their run markers and MUST NOT read PM2 for that decision.
- The worker MUST confirm it is outside the daemon's process tree before it
  installs anything; a PM2 read that fails during that wait counts as still
  inside. If it is still inside after the wait, it MUST refuse with
  `UPDATE_DETACH_FAILED` and record that result.
- The detached run MUST NOT carry runtime context. Every `RAVI_*` key except
  `RAVI_HOME`, `RAVI_REPO` and `RAVI_SUPPRESS_AUDIT_EVENTS` MUST be removed;
  `RAVI_STATE_DIR` MUST be passed as an absolute path. A relative value was
  handed down by a daemon that predates the boot anchor and MUST be resolved
  against the cwd of the daemon whose tree holds the caller (from the same PM2
  read), never the caller's, as in
  `ravi daemon restart` (#857). The run directory MUST use the same resolved
  path. A relative value with no readable daemon cwd MUST be refused with
  `UPDATE_DETACH_FAILED`.
- Without a selector, the handoff MUST resolve the channel from the saved
  channel in that same resolved state directory (never one relative to the
  caller's cwd) and pass it to the worker as `--next` or `--stable`, so the
  worker installs what the caller was told.
- Each detached run MUST keep `request.json`, `log` and `result.json` under
  `<state>/updates/<runId>/`. The run id MUST match
  `^\d{8}T\d{6}Z-[0-9a-f]{6}$` before it is used as a path. Results MUST be
  written atomically.
- The run markers (`RAVI_UPDATE_HANDOFF`, `RAVI_UPDATE_HANDOFF_WORKER`,
  `RAVI_UPDATE_RUN_ID`) MUST NOT reach anything the worker starts: the worker
  MUST remove them from its environment before it installs anything, and PM2
  registrations MUST clear them like runtime context. Only the run's own
  processes write its `result.json` (the worker, or the detached child when it
  cannot start the worker); an inline update that inherited a run id MUST NOT
  write to that run.
- The update supervisor (`RAVI_INTERNAL_UPDATE_RUNTIME_REBIND`) MUST refuse
  with `UPDATE_REFUSED_IN_DAEMON_TREE` when it runs inside the daemon's process
  tree or cannot read PM2 to tell. The refusal MUST happen before it reads its
  request or stops anything in PM2, and it MUST leave
  `<state>/updates/supervisor-refused.json` with the reason. Only a CLI that
  predates detached execution starts a supervisor there.
- In a runtime context, `ravi update --rollback` stays refused with
  `CLI_ONLY_COMMAND`; every other `ravi update` goes through the gateway as
  `ravi daemon update` (next section).

## From a turn (`ravi daemon update`)

- `ravi update` from a turn MUST run in the daemon, through the gateway, as
  `ravi daemon update`; the turn's own process MUST NOT install, stop or rebind
  anything. From a terminal, `ravi daemon update` MUST answer `USAGE_ERROR` and
  point to `ravi update`.
- Who asked MUST be checked first, before anything is written or started:
  only the operator's own turn passes (`resolveOperatorTurn`: their own direct
  chat or their own relay). A contact, a routine (cron, trigger, heartbeat),
  another agent, the operator in a group, and a turn that cannot be classified
  MUST be refused with `UPDATE_NOT_OPERATOR`. Who asked comes from the verified
  sender of the turn, never from the message text, and the check MUST NOT name
  a channel. A gateway caller holding the operator's admin key counts as the
  terminal (the same key already restarts the daemon).
- One update at a time: while a turn's earlier run has no result (and is
  younger than the 2 h limit) or the update supervisor holds `update.lock`, a
  new request MUST be refused with `UPDATE_IN_PROGRESS` before any
  `request.json` is written or a worker starts. A request whose worker could
  not be started MUST be closed at once (`result.json` failed with
  `UPDATE_DETACH_FAILED`, marked reported: the caller already got the
  refusal), so it never holds later requests.
- The install MUST be the detached run above, never inline in the daemon, and
  `--rollback` MUST be refused (`USAGE_ERROR`): it stops the daemon without the
  worker's convergence check. A turn without a session to report to MUST be
  refused with `UPDATE_ORIGIN_UNKNOWN`.
- The run's `request.json` MUST record the session that asked (`origin`:
  `sessionName`, `sessionKey`, the operator's `actorPrincipal`,
  `requestedAt`). The daemon MUST hand each such run's outcome to the session
  with the recorded `sessionKey`, under its current name (a session can be
  renamed meanwhile), falling back to the recorded name only when the key is
  unknown, as a `[System] Inform` at least once (`reported.json` next to the result, written
  after the publish; the publish carries `update-outcome:<runId>` as its stream
  message id). Delivery is at least once: a lost outcome is worse than a
  repeated one, so a daemon that stops between the publish and
  `reported.json`, or cannot write it, publishes it again on later passes;
  repeats inside the stream's duplicate window are collapsed, repeats past it
  reach the session. It runs at
  boot and then every 30 s, so both the new daemon after a rebind and the old
  one after a failure before the stop report it. A run with no result after
  2 h MUST be reported as unknown, pointing to its log. A failed hand-off MUST
  leave the run for the next pass. A run without `origin` (a terminal update)
  MUST NOT be reported. A run reported as unknown is closed: a result written
  after that is not reported again. A failed update's Inform MUST NOT suggest
  restarting the daemon or the channels by hand. Recorded text (a failure
  message, the warnings) MUST go into the Inform on one line and within 500
  characters.
