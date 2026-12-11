# Package update and managed runtime reconciliation / CHECKS

- `bun test src/cli/commands/update.test.ts` MUST pass.
- A source-update fixture with two online siblings MUST invoke the rebind
  supervisor, replace both PIDs and verify new boot receipts before success.
- This fixture MUST also converge with the actual PM2 7.1.1/7.1.2 version
  warning preceding every `jlist` result. Parser/consumer regressions MUST
  cover status, runtime target, channel settings and channel liveness.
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
    3.261113.2 or without markers, with the exact commands of the waypoint
    3.261113.3, and no refusal for
    a fenced state or one prepared by 3.261113.2 or later, and checkout steps
    instead of `--version` for a source checkout (quoted path, `fetch --tags`,
    `daemon restart -m`);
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
    and none without a receipt, to the same release or from a checkout;
  - the previous release's CLI environment without target routing or runtime
    context;
  - a rollback that stops the target, restores under the locks, reinstalls the
    exact previous release and starts the daemon, then the runner, through its
    CLI; the manual commands when the reinstall fails; nothing restored while
    a stopped process is alive, with exact commands that move the live WAL and
    shared memory aside before a snapshot file comes back;
  - a release older than the schema phase records proven by its receipt and
    the window;
  - a restored daemon that never reaches `ready` (with its boot receipt) and a
    process that restarts in the stability window failing the rollback; an
    error inside a step ending as a failure of that step; the commands of a
    restore that stopped handed over before the install and start;
  - a supervisor with a rollback plan that stops both before starting the
    target, snapshots, rolls back and records `rolled-back` when the target
    never gets ready, records `converged` and keeps the snapshot otherwise,
    records `rollback-failed` when the rollback itself throws, and refuses
    `UPDATE_SNAPSHOT_SPACE` before any PM2 mutation.
- `bun test src/update-rollback.test.ts` MUST also prove the waypoint: the rule
  (the waypoint 3.261113.3, never 3.261113.2, only for a pre-fence state
  prepared by an older release than 3.261113.2 or none); the hop function that
  installs it, starts both processes through its CLI with no runtime context,
  waits for the prepared state and reinstalls the target, stopping at the step
  that failed (an error inside a step included), waiting for the waypoint's
  daemon to be ready before the runner, and installing outside the package
  directory; the prepared state counted only with the markers and a boot
  record of both processes from the waypoint; in the supervisor, an update
  that would go through the waypoint refused before any stop and before the
  hop, for a daemon with a boot record, without one, and with
  `--running-release`, in Portuguese with the steps by hand ("refuses an
  update that would go through the waypoint, before any stop: the operator
  takes it by hand"); out of reach until the waypoint's redesign (backlog), and
  so not required of this release: the hop's supervisor path, its second pass,
  and the judgement of a daemon with no boot record from PM2's record or
  `--running-release` (whose only consumer is that path; the flag is accepted
  and has no effect); the release a
  rollback would install again probed in the registry before any stop (update
  and `--rollback`) with the installer's credential for that host only
  (`~/.npmrc`'s `_authToken`, `_auth`, `username` with `_password` first, even
  over a bunfig token for the same registry, then bun's install registry token
  or user and password, then `user:password@` taken off the address; another
  host's credential never sent; a 401 or 403 naming the credential, never its
  value; a quoted `~/.npmrc` value read without its quotes; a pathological
  `~/.npmrc` read in linear time; a bunfig escape that is not a character
  refused before any request; every credential value, the Basic header's
  included, taken out of a request error that quotes it), the processes
  checked again after the probe (a PM2 restart refused as
  `UPDATE_RUNTIME_CHANGED`, recorded through the supervisor's entry; a failed
  read tried once more); a pre-PM2 service found on disk, absent only when the
  filesystem says so and present when its path cannot be inspected ("finds a
  service file, says absent only when the filesystem says so, and fails closed
  otherwise"); an update that can roll back refused with
  `UPDATE_LEGACY_SERVICE`, nothing stopped, when it plans and again after its
  registry probe ("refuses an update that can roll back, before any stop,
  while a pre-PM2 service is present", "checks the pre-PM2 service again after
  the registry probe, with nothing removed"); `ravi update --rollback` refused
  with that code, nothing removed, in the command's plan, through the command,
  by its supervisor's plan, after the supervisor's registry probe and as the
  rollback begins, recorded as the supervisor's refusal ("refuses before any
  stop while a pre-PM2 service is present", "refuses with
  UPDATE_LEGACY_SERVICE as its code, in the plan and through the command",
  "records a pre-PM2 service as a refusal the command reports with its code",
  "publishes UPDATE_LEGACY_SERVICE at every moment of the refusal: preview,
  run, and from the supervisor", "records a pre-PM2 service found by the
  rollback's supervisor as its refusal, with its code", "records the refusal
  when the pre-PM2 service appears during the supervisor's registry probe",
  "records the typed refusal when the service appears as the rollback itself
  begins, after every earlier check", "refuses with the typed refusal,
  removing nothing, when `ravi update --rollback` finds the service as its
  rollback begins"); an automatic rollback stopped by the service, which
  removes nothing, names only the removals PM2 confirmed or says it confirmed
  none, and, for any number of them, says the new release's processes may be
  online and to check status and escalate, never that Ravi is down ("says what
  the update removed, and that the new release may be online, when the service
  stops its automatic rollback", "tells its automatic rollback that the update
  already stopped the processes", "names only the daemon when no runner was
  registered, as the update removed only the daemon", "says PM2 confirmed no
  removal by the update when the predecessors left PM2 on their own after its
  last check"); these checks are best effort: the PM2 reads (up to about 2 min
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
  --rollback`: the plan back from the last update's target with its snapshot,
  the refusals before any stop (no snapshot, already restored, a missing
  snapshot copy with zero `pm2 delete`, also in the automatic rollback, a
  daemon on another release, a command from another release's install, a
  rollback request a pre-rollback supervisor refuses), the commands to finish
  by hand when nothing runs next to an unused snapshot, the preview by default and the rollback with
  `--execute` through the supervisor (one absolute state directory, the
  previewed snapshot; a refusal or a failed rollback reported from what it
  recorded), the supervisor rolling back only the previewed snapshot and
  recording the outcome, the update lock held for it (refused while another
  process holds it, free after), a closed terminal after the first stop not
  cutting the rollback (a real detached process, SIGHUP to the command's
  process group), `UPDATE_IN_PROGRESS` instead of the cut-short commands while
  another process holds the update lock (and the cut-short refusal once it is
  free, one command per line and kept in `finish-by-hand.txt`), a result that
  cannot be written not failing a rollback that ran, the refusal inside the
  daemon's tree, and the usage errors
  (a selector with `--rollback`, `--execute` alone); and the schema phase
  line at 3.261109.1, compared as versions.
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
- `bun test src/pm2.test.ts` ("managed .env values never reach PM2") MUST prove
  that no managed key reaches PM2 or its dump with a value, whoever loaded it:
  the filter works by name (the keys the file names now, plus the names in
  `RAVI_ENV_FILE_KEYS`), applied last on the fully composed environment
  (`buildPm2Env` after every override, `pm2ReadEnv` for `pm2 jlist`,
  `pm2 info`, `pm2 save`). Each managed key is blanked whatever its value (a
  blank, because PM2 keeps an omitted key's old value on restart) and its name
  goes along in `RAVI_ENV_FILE_KEYS`; a key the file never named passes; the
  keys Ravi computes (the exception list in SPEC) are never blanked, so start
  and restart keep `RAVI_PM2_EXECUTABLE` even when the file names it. It MUST
  cover a value rotated and a key removed from the file after the process
  loaded it (also with no file left), the `ravi update` supervisor (its own
  environment, the daemon/runner start and its reads), a child that inherits
  the environment, an unreadable file (fails closed in Portuguese before PM2
  runs), and a real PM2 with its own `PM2_HOME` where a value stored by an
  earlier start is gone from `jlist` and `dump.pm2` after
  `restart --update-env` and `save`, and never stored by a fresh start. The
  daemon and the channel runner reload the file themselves with override
  (`src/cli/env.ts`, `src/daemon.ts`). Comparing by value, or ignoring the
  recorded names, MUST fail it.
- `bun test src/runtime/ravi-env-file.test.ts` MUST prove, through the real
  loader (`applyRaviEnvFile`) with and without override, that a repeated key
  ("keeps a repeated key out of PM2") and a key another process rotates or
  removes while this one lives ("keeps a key out of PM2 after another process
  rotates or removes it") stay out of `pm2LaunchEnv` and `pm2ReadEnv`, on the
  loaded environment and on a plain copy; that the recorded names hold no
  value; and that `ravi runtime env set` records the name, so the copy it
  leaves after `unset` is still blanked. A loader or a `set` that stops
  recording the names MUST fail it.
  It MUST also prove ("keeps any key name out of PM2 after the file drops or
  rotates it") that `export TOKEN`, `MY-TOKEN`, `my.token`, `My.Token` and
  `MY TOKEN` are recorded and blanked after the file drops or rotates them,
  and ("never lets the file replace the recorded names") that a file line
  named `RAVI_ENV_FILE_KEYS` never replaces the list, even with override.
  Requiring an identifier pattern again, or dropping the loader's guard on
  that name, MUST fail it.
- `bun test src/pm2.test.ts` ("a child started clean (restart handoff,
  /restart, detached update) keeps the names") MUST prove, for
  `buildRestartHandoffEnv`, `buildSlashRestartEnv` and
  `buildDetachedUpdateEnv`, that a key the file dropped after the parent
  loaded it stays blank and dropped; and ("strips RAVI_* for a child only
  through withoutRaviRuntimeContext") that no other production file strips
  `RAVI_*`, except the listed ones that build no environment. Dropping the
  list at any of the three, or going back to a local `RAVI_*` loop, MUST fail
  it.
- `bun test src/jobs/jobs.test.ts` ("a real job keeps the .env names of what
  it received") MUST run a real job and prove the child holds the loaded value
  and exactly the names of what it received, and that a pm2 call composed
  from that environment blanks the key after the file drops it;
  `bun test src/runtime/host-env.test.ts` MUST prove the same for the
  provider's environment (`buildRuntimeEnv`), and that a name private to the
  daemon is not disclosed. Dropping the names in the job, in the provider or
  in `filterAgentRuntimeBaseEnv` MUST fail them.
- The source scan cannot see an environment prepared in a variable or for a
  `pm2` the code resolves itself, so those spawns are checked by behavior:
  `bun test src/pm2.test.ts` ("the spawns that resolve pm2 themselves hand it
  the filtered environment") runs `runPm2`, `runPm2Quiet` (the one helper the
  CLI's channel commands use) and the daemon's non-blocking `jlist` against a
  fake `pm2` that records only whether the managed key arrived absent, blank
  or with a value; `bun test src/update-preflight.test.ts` ("the update
  supervisor hands PM2 no managed .env value") captures the environment of
  every `pm2` call the supervisor makes. An empty or unfiltered environment at
  any of them MUST fail these.
- `bun test src/pm2.test.ts` ("every pm2 spawn uses the managed .env filter")
  MUST refuse any `spawn`/`spawnSync`/`execSync`/`execFile`/`execFileSync`/`run`
  of `pm2` whose environment is not `pm2ReadEnv`, `pm2JlistOptions` or
  `buildPm2Env` in the call itself. A comment next to a call proves nothing:
  the only other spawns accepted are those in an inventory, per call: each
  entry counts the calls of its kind in its file (the update supervisor's
  `run("pm2", …)` and its command runner, `runPm2` and `runPm2Quiet` in
  `src/pm2.ts`) and names the behavior test that runs them and checks what PM2
  receives. A new call of that kind breaks the count (a third resolved spawn
  appended to `src/pm2.ts` is the negative case), and a file that resolves
  `pm2` itself without an entry fails the scan.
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
