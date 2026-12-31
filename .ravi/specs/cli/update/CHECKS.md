# Package update and managed runtime reconciliation / CHECKS

- `bun test src/cli/commands/update.test.ts` MUST pass.
- `bun test --preload ./src/distribution/isolated-fixtures-preload.ts src/distribution/catalog-fetch.test.ts`
  MUST pass: every refused fetch leaves the installed catalog unchanged and the
  anchor is never written.
- A source-update fixture with two online siblings MUST invoke the rebind
  supervisor, replace both PIDs and verify new boot receipts before success.
- This fixture MUST also converge with the actual PM2 7.1.1/7.1.2 version
  warning preceding every `jlist` result. Parser/consumer regressions MUST
  cover status, runtime target, channel settings and channel liveness.
- The source-update CLI and its detached supervisor MUST resolve only the
  fixture PM2. After teardown a late lookup MUST fail even if the caller
  installed PM2 alongside Bun.
- Launcher tests MUST stop only their private manager and wait for its PID
  and recorded app PIDs to exit before removing its home, including after
  errors, SIGINT and SIGTERM. A changed home, manager or socket MUST prevent
  shutdown of the replacement. Exercise this with two isolated stand-ins.
- The real-PM2 launcher regression MUST open existing fixture state after the
  manager's default PID file is removed and preserve its sentinel after package
  replacement. No production state or process manager may be used by the test.
- Every receipt-writing fixture MUST own a disposable state directory, restore
  the caller's `RAVI_STATE_DIR` (including an absent value), and remove its state
  afterward. The managed rebind test MUST pass without an external state override.
- A subprocess regression MUST run the managed rebind test with caller receipts
  already present and prove their contents and directory entries stay unchanged.
- A supervisor exiting zero without replacing processes, a failed runner
  restart, and an unreadable PM2 snapshot MUST each fail the update.
- A supervisor that records a refusal and exits MUST fail the update with the
  refusal's code and message, with its output in
  `<state>/updates/supervisor.log` and only PM2 reads.
- The PM2 read failure MUST retain both the reconciliation error and the
  underlying command failure in the public diagnostic cause.
- `bun test src/runtime-process-identity.test.ts` MUST verify that an actual
  receipt write failure returns false and emits a diagnostic warning with the
  filesystem cause, without logging receipt or environment-file contents.
- `ravi update --no-restart --json` MUST reject the removed bypass flag.
- A stopped sibling MUST remain stopped after the rebind plan executes.
- Runtime warnings MUST name the affected process and explicit reconciliation
  command without claiming disk version is the live version.
- `bun test src/daemon-stdin.test.ts src/pm2.test.ts` MUST cover package
  replacement, paths containing `bun`, spaces and quotes, forced standby
  registration that preserves the predecessor, and explicit
  clearing of context inherited from the PM2 manager. The real-PM2 fixture MUST
  run both daemon and channels launchers, assert every denied context key is
  absent in the application environment while PM2 retains empty tombstones,
  and verify channels registration and application argv match the state boundary.
  It MUST execute a copied Bun binary under a directory with spaces and quotes,
  with the installed package cwd preserved. A filename collision MUST fail
  before the existing runner is deleted. PM2 name/namespace collisions MUST
  also fail before rebind mutations and preserve unrelated process PIDs.
- `daemon start --json` MUST launch with the same Bun executable and cleared
  runtime/session environment as text mode; quiet lifecycle execution MUST NOT
  depend on launcher variables already existing in the caller environment.
- `bun test src/cli/operator-runtime.test.ts src/cli/registry-operator-gateway.test.ts`
  MUST prove that installed operator commands run in the terminal with the
  daemon's gateway up or down, and that runtime contexts cannot obtain an
  offline operator fallback. Local recovery MUST not initialize real state.
- `bun test src/cli/commands/daemon-restart-supervision.test.ts` MUST prove that
  failed pre-cutover startup preserves the predecessor and that intake stops
  before ownership transfers. Post-cutover recovery MUST verify readiness.
- Rebind tests MUST delay daemon readiness and prove channels have not started;
  missing readiness or a wrong process incarnation MUST fail the update.
- Simulated rebind starts MUST follow the target bundle's observed filesystem
  timestamp, independently of wall-clock precision or skew. Boot observations
  MUST use the same fixture clock as PM2 start times. Replacement tests MUST
  prove the replacement receipt is valid before testing incarnation rejection.
- `bun test src/cli/update-run.test.ts src/cli/commands/update-detach.test.ts`
  MUST prove:
  - the execution decision (handoff inside the tree, markers before the tree
    check);
  - run ids validated before use as paths;
  - a detached environment without runtime context and with an absolute state
    directory; a relative `RAVI_STATE_DIR` anchored at the daemon's cwd (not
    the caller's) for the environment and the run directory, and refused when
    that cwd is unknown;
  - an unreadable PM2 that refuses with `UPDATE_FAILED` before anything is
    detached, installed or stopped, a usage error that still comes first, and
    a worker that counts a failed read during its wait as still inside;
  - every `ravi` registration tested for ancestry; an unreadable, looping or
    too deep ancestry refused in strict mode; the `/proc/<pid>/stat` parser,
    and on Linux the parent read from `/proc` with no `ps` in `PATH`;
  - the saved channel read from the run's resolved state directory (relative
    `RAVI_STATE_DIR` included) and passed to the worker;
  - messages written to `result.json` (worker failure, failed worker launch)
    redacted like the CLI's output;
  - a caller inside the tree that installs nothing and returns the run;
  - refusal when the child cannot start, including a launch failure reported
    as an `error` event by the real spawn (missing executable or working
    directory);
  - a usage error reported to the caller;
  - a child that starts the worker and exits;
  - a worker still inside the tree that refuses and records the result;
  - a worker that removes its run markers before installing, PM2
    registrations that clear them, and an inline update with an inherited run
    id that leaves that run's result alone;
  - a supervisor that refuses before reading its request, also when it cannot
    read PM2, with the reason in `supervisor-refused.json`.
- `bun test src/update-preflight.test.ts` MUST prove:
  - numeric release order, ignoring a prerelease suffix or a `v` prefix;
  - the release that last prepared the state, read from its readiness markers,
    and null without a database or markers;
  - the waypoint refusal for a pre-fence state from a release older than
    3.261113.2 or without markers, naming the waypoint 3.261113.3 and giving no
    `ravi update --version` step to an installed Ravi, and no refusal for
    a fenced state or one prepared by 3.261113.2 or later, and checkout steps
    for a source checkout (quoted path, `fetch --tags`, `daemon restart -m`);
  - a supervisor that refuses such a state before any stop, records the
    refusal, and consumes its request and budget variables;
  - the stability window: success when the same processes stay online,
    failure on a new PID or start time or a runtime that stops converging, slow
    PM2 reads counted inside the window, a window bounded by the CLI's
    deadline, and no window when the CLI declares no budget;
  - the window wired into the real rebind (fake PM2 and clock): held for its
    length, failed by a daemon or runner restart or a daemon leaving ready,
    ended by the CLI's deadline, and skipped for a CLI that declares no budget
    (3.261113.2 waits 30 s); the supervisor entry passing that plan to the
    rebind;
  - a refusal read back only when recorded since the supervisor started, and
    its code kept only when it looks like one.
- `bun test src/update-snapshot.test.ts` MUST prove:
  - a plan that needs only the margin with clones, the full size without them,
    and a refusal before any stop when that does not fit, counting earlier
    snapshots as freed space only without clones (an earlier clone counts for
    nothing), and the room a store on another disk needs for its restore;
  - a snapshot that keeps committed WAL frames, a restore that brings the
    previous rows back, moves the target's files and the stores it created to
    `candidate/`, and refuses a second restore;
  - nothing moved when a snapshot file is missing, only the latest snapshot
    kept, and clones where the filesystem has them;
  - store ownership refused while a process holds the daemon's schema lock and
    granted once it is gone;
  - a restore that stops: no store missing, `restore.json` with every move
    and whether it was done, and commands that finish it when run as written;
  - a store on another disk staged next to it first: a staging failure moves
    nothing, and the restore then goes through with its files aside next to
    the store.
- `bun test src/update-rollback.test.ts` MUST prove:
  - a plan only from a proven previous release in the same global install,
    and none without a receipt, to the same release or from a checkout
    ("rolls back to the release the daemon proved it was running, in the same
    global install", "does not roll back without a proven previous release, to
    the same release, or from a checkout");
  - the previous release's CLI environment without target routing or runtime
    context ("gives the previous release's CLI no target routing and no
    runtime context");
  - a bun or npm global install refused before any stop, restore, install or
    snapshot, with no snapshot planned. "Nothing called" (no subprocess, no
    planning) is proven only for the injected executor and rebind, in both
    methods; the operator's entry may read PM2 (`pm2 jlist`) before it
    refuses, and its tests use the Bun layout, not an npm one: by
    `rollBackUpdate` (no commands, nothing called), by the update's rebind
    (`UPDATE_PREVIOUS_RELEASE_UNAVAILABLE`), by `ravi update --rollback` in its
    preview, its run and its supervisor (`UPDATE_NPM_UNSUPPORTED`), and by the
    waypoint hop, for `bun` and for `npm` each ("refuses a bun or npm global
    install before it stops, restores or installs anything", "refuses an
    update whose rollback would reinstall from npm, before any stop and before
    any snapshot", "plans nothing: the preview of `ravi update --rollback`
    refuses with UPDATE_NPM_UNSUPPORTED", "refuses through the command, in the
    preview and with --execute, without starting the supervisor", "refuses in
    the supervisor, under the lock, before it stops, restores or installs
    anything", "records a bun/npm rollback refused under the lock as the
    supervisor's refusal, with its code", "refuses before installing, stopping
    or starting anything: the waypoint came from npm");
  - a rollback cut short that runs nothing: its commands never tell the
    operator to run `install -g`, and the kept `finish-by-hand.txt` puts a
    version guard (`ravi --version` must print the release named there, and
    Ravi is no longer served from npm) before the first start: the previous
    release's with the copy intact and after a restore, the target's with no
    copy, the exact version in the file and, in the message, the guard's prefix and
    position ("refuses before any stop when
    a copy of the snapshot is gone, in the preview and under the lock", "puts
    the version guard before the first start in the kept commands, with the
    copy intact and after a restore");
  - a supervisor with a rollback plan on a signed GitHub release, the rollback
    itself replaced by a stub: it stops both before starting the target,
    snapshots, rolls back and records `rolled-back` when the target never gets
    ready, records `converged` and keeps the snapshot otherwise, records
    `rollback-failed` when the rollback throws, refuses `UPDATE_SNAPSHOT_SPACE`
    before any PM2 mutation, and tells its automatic rollback that the update
    already stopped the processes ("stops both before the target starts,
    snapshots, and rolls back when the target never gets ready", "records a
    rollback that throws as rollback-failed, with where to look", "records a
    converged update and keeps its snapshot", "does not start the target
    without the snapshot, on any pass: the release that wrote the state comes
    back", "refuses before any stop when the snapshot does not fit", "tells its
    automatic rollback that the update already stopped the processes", "says PM2
    confirmed no removal by the update when the predecessors left PM2 on their
    own after its last check", "names only the daemon when no runner was
    registered, as the update removed only the daemon").
- `bun test src/cli/commands/github-distribution.test.ts` MUST prove the steps
  of the way back on a signed GitHub release, with the real store, snapshot
  and retained package and PM2, the process table and the clock simulated:
  - the rollback from either channel, offline, from the retained package, with
    the exact subprocess list and the snapshot's files back ("retains the
    latest channel on failure and interruption, then switches and restores
    offline", and the same for next); a target PM2 starts again under the same
    registration removed, and under a new one refused ("removes a target PM2
    restarts under the same registration during the rollback, and refuses a new
    registration"); both registrations checked before the first removal and
    each again before its own ("checks both registrations before the first
    removal and each again before its own");
  - nothing restored and nothing started while a removed process is alive
    ("waits for a removed process that is still alive and then stops, with the
    state untouched and nothing started"), and nothing restored when PM2
    refuses the removal ("refuses to restore while the target's PM2 entry
    cannot be removed, and starts nothing");
  - a restored daemon that never reaches `ready`, a restored daemon replaced
    by a new pid inside the stability window and one that leaves `ready`
    inside it, each failing the rollback with the pointer still on the target
    ("fails when the restored daemon never reaches ready, and names the daemon
    start and the logs", "fails when the restored daemon is replaced (a new
    pid) inside the stability window", "fails when the restored daemon leaves
    ready inside the stability window");
  - an error thrown inside a step ending as a failure of that step ("ends an
    error thrown inside a step as a failure of that step, never as a thrown
    error").
- Historical, with no test (they described the store-less way back of a bun or
  npm install, which is refused now, and no GitHub fixture reproduces them):
  the manual restore commands that move the live WAL and shared memory aside
  before a snapshot file comes back, and commands for a restore that stopped
  handed over before an install and a start; the text a failed rollback of a
  signed GitHub release hands the operator and the one a cut rollback of it
  gives (no test reads either); the daemon of a release older than the schema phase records
  (3.261109.1) counting by its boot receipt and the window alone (every GitHub
  fixture here is newer, so the phase is always read).
- `bun test src/update-rollback.test.ts` MUST also prove the waypoint: the rule
  (the waypoint 3.261113.3, never 3.261113.2, only for a pre-fence state
  prepared by an older release than 3.261113.2 or none); the hop function that
  is refused at once (it came from npm: nothing installed, stopped or started);
  `waypointPreparedState` answering not prepared for an empty state directory
  (the markers-and-boot-record rule beyond that has no test); in the supervisor, an update
  that would go through the waypoint refused before any stop and before the
  hop, for a daemon with a boot record, without one, and with
  `--running-release`, with the Portuguese reason, the RUNBOOK reference, no
  `ravi update --version` instruction and no hop or recorded event ("refuses an
  update that would go through the waypoint, before any stop: the operator
  takes it by hand"; `update-preflight.test.ts` reads the English builder
  `waypointRequiredMessage` only; the Portuguese steps of the real refusal,
  `waypointByHandMessage` (`managed-runtime-rebind.ts:546` passes
  `manualOnly`), have no test that reads them, a named follow-up); out of reach until the waypoint's redesign (backlog), and
  so not required of this release: the hop's supervisor path, its second pass,
  and the judgement of a daemon with no boot record from PM2's record or
  `--running-release` (whose only consumer is that path; the flag is accepted
  and has no effect); the processes checked again before any stop (a PM2
  restart refused as `UPDATE_RUNTIME_CHANGED` before the snapshot: "refuses
  before the snapshot when PM2 starts the daemon again between the update's
  first read and its stop"; the record through the supervisor's entry and the
  second read are not proven by a test of their own); a pre-PM2 service found on disk, absent only when the
  filesystem says so and present when its path cannot be inspected ("finds a
  service file, says absent only when the filesystem says so, and fails closed
  otherwise"); an update that can roll back refused with
  `UPDATE_LEGACY_SERVICE`, nothing stopped, when it plans and again just before
  it stops ("refuses an update that can roll back, before any stop, while a
  pre-PM2 service is present", "checks the pre-PM2 service again just before
  the stop, with nothing removed");
  `ravi update --rollback` refused with that code, nothing removed, in the
  command's plan, through the command and by its supervisor's plan, recorded
  as the supervisor's refusal ("refuses before any stop while a pre-PM2
  service is present", "refuses with UPDATE_LEGACY_SERVICE as its code, in the
  plan and through the command", "publishes UPDATE_LEGACY_SERVICE at the
  moments the command plans: preview and run", "records a pre-PM2 service
  found by the rollback's supervisor as its refusal, with its code"; the
  refusal as the rollback itself begins has no named test here: it is reached
  only after the GitHub identity checks); an automatic rollback stopped by the
  service, which
  removes nothing, names only the removals PM2 confirmed or says it confirmed
  none, and, for any number of them, says the new release's processes may be
  online and to check status and escalate, never that Ravi is down ("tells its
  automatic rollback that the update already stopped the processes", "names
  only the daemon when no runner was registered, as the update removed only the
  daemon", "says PM2 confirmed no removal by the update when the predecessors
  left PM2 on their own after its last check"); these checks are best effort: the PM2 reads (up to about 2 min
  with retry) run after the last check;
  the supervisor's entry leaving the package directory before it runs, only
  for a supervisor request, the CLI entry running the supervisor only through
  it ("update supervisor working directory"); and the state directory kept:
  absolute from a CLI of this release, a relative one anchored where the
  supervisor started, and the same update lock held by two processes for a
  relative state directory under the package directory ("update supervisor
  state directory"); an older CLI's relative state directory is a known limit
  (SPEC), not checked here.
- `bun test src/pm2.test.ts` MUST also prove the strict PM2 read: a failed read
  tried once more after its delay, a display read tried once and showing no
  processes, the reason in its error (PM2's last error line, no answer in
  time, more than the output limit), the limits it runs with (30 s strict,
  10 s display, 64 MiB), a read from a working directory that was removed, a
  list over 1 MiB, and the directory it reads from (the home directory, or `/`
  when there is none or it is missing) ("strict PM2 read",
  "stableWorkingDirectory", "describePm2ReadFailure", "pm2JlistOptions").
- `bun test src/update-rollback.test.ts` MUST also prove `ravi update
  --rollback` where it still refuses or records, with nothing stopped: no
  snapshot, an already restored one and a daemon on another release ("refuses
  with nothing stopped when it cannot go back from here"); a missing snapshot copy refused in the preview
  and again under the lock ("refuses before any stop when a copy of the
  snapshot is gone, in the preview and under the lock"); a cut-short rollback
  reported with its commands one per line, redacted nowhere, kept in
  `finish-by-hand.txt` only by a run with `--execute` ("prints commands that
  survive the CLI's redactor, and writes them only with --execute");
  `UPDATE_IN_PROGRESS` instead of those commands while another process holds
  the update lock, probed without creating anything where no update ever ran
  ("answers UPDATE_IN_PROGRESS while a supervisor runs, not the commands for a
  cut rollback", "probes the update lock without creating anything where no
  update ever ran"); the request sent as schema 2 ("sends a rollback as schema
  2, which a supervisor from before --rollback refuses instead of rebinding").
  The operator-plan branch of `ravi update --rollback` never returns a plan
  today (a managed GitHub install is recovered by the other protocol, a bun or
  npm install is refused), so the proofs of its success path are not required.
- Historical, with no test (the success path of the operator plan, dead by the
  CLI, to be removed in a PR of its own): the plan back from the last update's
  target; a daemon on another release or a command from another release's
  install; the preview by default and the run through the supervisor with one
  absolute state directory and the previewed snapshot; the supervisor rolling
  back only the previewed snapshot and recording the outcome; the update lock
  held for it; a closed terminal not cutting the rollback (a detached
  process, SIGHUP to the command's process group); a result that cannot be
  written not failing a rollback that ran; the refusal inside the daemon's
  tree and the usage errors; the schema phase line at 3.261109.1.
- `bun test src/update-preflight.test.ts` MUST also prove a second supervisor
  refused with `UPDATE_IN_PROGRESS`, before its rebind, while another process
  holds the update lock, and running once that process is gone.
- `bun test src/update-from-turn.test.ts` MUST prove the update from a turn:
  the operator's own direct chat and relay pass; a contact (known or new), a
  heartbeat, a cron, a trigger, another agent, the operator in a group and an
  unresolved turn are refused with `UPDATE_NOT_OPERATOR` and hand nothing off;
  a turn without a session is refused with `UPDATE_ORIGIN_UNKNOWN`; the
  handoff records `origin` and starts a worker without the turn's context;
  `--rollback` is refused; the outcome (succeeded, failed, unknown after 2 h)
  reaches the session that asked at least once (stable message id), is retried after a failed hand-off,
  and terminal runs are left alone.
- `bun test src/cli/root-commands-runtime-gate.test.ts` MUST prove that
  `ravi update` in a runtime context goes to `ravi daemon update` through the
  gateway and that `ravi update --rollback` is refused with `CLI_ONLY_COMMAND`.
- `bun test src/update-from-turn.test.ts` MUST also prove the review
  follow-ups of #1099: the outcome goes to the session with the recorded key
  under its current name after a rename, and to the recorded name when the key
  is unknown; a second request while a turn's run has no result is refused
  with `UPDATE_IN_PROGRESS` before anything is written or started, and starts
  once that run has a result; recorded text reaches the Inform on one line and
  within the limit.
- `bun test src/pm2.test.ts` MUST prove `mergePathEntries` and `buildPm2Env`
  for the carried PATH: inherited entries are appended after the caller's, never
  reordered or repeated, relative and empty entries are skipped, nothing to add
  returns the PATH untouched, and `parsePm2Processes` reads `pm2_env.PATH` only
  when PM2 recorded one.
- `bun test src/pm2.test.ts src/update-preflight.test.ts` MUST also prove the
  known tool directories: `globalBunBinOf` recognises only the bun global
  install layout, `knownRuntimeBinDirs` keeps absolute directories that exist,
  and an update whose target package sits under `<home>/install/global/...`
  starts the daemon and the runner with `<home>/bin` after the caller's PATH even
  when no predecessor recorded it. Dropping the append MUST fail them.
- `bun test src/cli/commands/daemon.test.ts` MUST prove that the restart that
  adopts a pre-fence database starts the daemon with the PATH the removed one
  had, read before the remove.
- `bun test src/update-preflight.test.ts` MUST prove, with a fake PM2, that an
  update run with an SSH-shaped PATH starts the daemon and the runner with the
  bun bin their predecessors had, each with its own predecessor's PATH, and
  with the caller's PATH unchanged when no PATH was recorded. Starting the
  daemon or the runner without the inherited PATH MUST fail it.
- `bun test src/cli/commands/channels.test.ts src/cli/commands/daemon.test.ts`
  MUST prove the same for `ravi channels restart` (recreated runner) and
  `ravi daemon restart` (standby started beside the predecessor), through the
  real CLI and a fake `pm2` that records the PATH of each `start`.

## Refused daemon stop

In the isolated supervisor fixture, change only the last runner sample. Exercise a stopped runner, a new PID or PM2 registration, a different bundle and duplicate registrations. None may reach save. Change the daemon during launch and fail the PM2 lookup separately. A failed save must leave an intake recovery intent. A successful restoration after an adoption handoff must clear its own intent. Keep the serving daemon and report update failure.

## Runner delete confirmed by a failing read (B30)

Stop-first path: let the read that confirms the runner's delete throw once, or let PM2 report a failure after removing it: intake comes back under the predecessor. Keep the reads failing: nothing is started and the `update-refused` intent is kept. Coordinated path: the successor already runs, so the intent is kept and intake is not restarted (`update.test.ts` › the four `… (B30)` cases, `stop-first:` and `coordinated:`).

- `bun test src/cli/commands/update-refusal-message.test.ts` MUST prove the notice
  of an already active GitHub release when no catalog was fetched (the variant
  after an accepted fetch is proven in `src/distribution/catalog-fetch.test.ts`,
  "what ravi update says when nothing is newer"): a channel selection says no
  newer release is imported, with the import step and the checks ("update notice: channel
  selection already active says no newer release is imported, with the
  verified import step"); `--version` equal to the active one, with a newer head
  imported, names that head and never says nothing newer is imported ("update
  notice: --version equal to the active one while a newer release is imported
  names that release and never says nothing newer is imported"); with the head
  equal to the active one it says no newer release is imported; and nothing is
  said after a switch ("update notice: silent when the selected release is not
  the active one").
