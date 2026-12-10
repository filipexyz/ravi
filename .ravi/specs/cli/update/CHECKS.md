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
  `src/pm2.test.ts` MUST also prove the strict read: a failed read tried once
  more, the reason in its error (exit status and PM2's last error line, not a
  warning before it; no answer in time; more than the output limit), the limits
  it runs with (30 s strict, 10 s display, 64 MiB), a read from a working directory that was
  removed, a list over 1 MiB, and the directory it reads from (the home
  directory, or `/` when there is none or it is missing).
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
  - a rollback (`ravi update --rollback`) that stops the target, restores
    under the locks, reinstalls the exact previous release and starts the
    daemon, then the runner, through its CLI; the manual commands when the
    reinstall fails; nothing restored while a stopped process is alive, with
    exact commands that move the live WAL and shared memory aside before a
    snapshot file comes back; with PM2 unreadable at the stop, nothing removed
    (a snapshot or not; never by name); refused before any stop while a
    pre-PM2 service is present or a halted update is recorded; the
    previous release's CLI    previous release's CLI not run while PM2 lists a `ravi` registration (its
    daemon start) or an app or namespace named `bun` (its runner start);
  - every PM2 mutation verified (`src/pm2.test.ts`): by pm_id, the measured
    incarnation (pid, start, namespace), refused with nothing run on another
    incarnation, on an app or namespace named like the number, on a script path
    that resolves to the number, or on a PM2 it cannot read; done only once the
    entry is gone (delete) or listed stopped (stop);
    collateral named; unknown when PM2 cannot be read after; a start refused on
    a script PM2 would read as another app or namespace, or on a registered
    name; the daemon's adoption stopping the one runner by pm_id and nothing on
    a homonym or several runners, and its resumption starting and removing it
    by pm_id, nothing on a homonym;
  - every removal before the target guarded: a runner PM2 started again
    after the checks left alone (`failed`, nothing stopped); after a waypoint,
    a runner that was stopped kept when the daemon's boot record does not name
    the waypoint (another release or none), kept when its own does not, and a
    refused removal of it recorded; the second pass checking the daemon again
    when it starts; with no rollback plan, a coordinated restart whose
    predecessor PM2 refuses to remove recorded with PM2's answer and what runs,
    a predecessor PM2 started again left alone, and a first removal refused
    recorded with nothing stopped; the restart removing nothing but the entry
    its own start registered (an arrival after the start left alone), and, in
    `src/cli/commands/daemon-restart-supervision.test.ts`, frozen at the first
    ambiguity: no other daemon started after the successor is lost, the
    successor kept when the intake cannot be stopped, the arrivals' cleanup
    stopped at the first removal refused; after a waypoint, a runner that was
    online kept when its boot record is not the waypoint's;
  - an update that halts, never rolling back by itself: the target that never
    gets ready (the snapshot kept, `failed` with the recovery record: phase,
    release, method, snapshot, the processes measured before the stop, what
    was removed, what PM2 listed), a stop that fails part way (refused, thrown,
    or a delete that may have run while PM2 cannot be read: an unknown part,
    never "nothing changed"), the first removal refused (nothing stopped,
    PM2's answer, no snapshot), a snapshot that cannot be taken, the waypoint
    that fails or throws, and the second pass that fails, each recording the
    snapshot taken before the waypoint; the CLI's error for each recorded
    outcome (`supervisorOutcomeFailure`); the installs run from `/` when the
    home directory is gone; a waypoint refused before any stop while a pre-PM2
    service is present; the waypoint's CLI not run while PM2 lists something
    under the name it starts;
  - the halted update recorded for good: the first halt's record and
    snapshot kept, a later attempt only appended; the steps by hand printed by
    `ravi update --status` (without reading PM2) and kept in `RECOVERY.txt`
    (each Ravi process by pm_id with its name and pid, the `mv -n` restore,
    the install and start), with no start of an older release when there is no
    snapshot; every command pointing to it until read and again after a new
    halt; set aside once an update converges; `ravi update --rollback` refusing
    while it is recorded;
  - the supervisor's entry leaving the package directory before the
    supervisor runs, only for a supervisor (not for the empty value its
    children get), and the CLI entry running the supervisor only through it;
  - a release older than the schema phase records proven by its receipt and
    the window;
  - a restored daemon that never reaches `ready` (with its boot receipt) and a
    process that restarts in the stability window failing the rollback; an
    error inside a step ending as a failure of that step; the commands of a
    restore that stopped handed over before the install and start;
  - a supervisor with a rollback plan that stops both before starting the
    target, snapshots, halts when the target never gets ready, records
    `converged` and keeps the snapshot otherwise, and refuses
    `UPDATE_SNAPSHOT_SPACE` before any PM2 mutation.
- `bun test src/update-rollback.test.ts` MUST also prove the waypoint: the rule
  (the waypoint 3.261113.3, never 3.261113.2, only for a pre-fence state
  prepared by an older release than 3.261113.2 or none); the hop that installs it, starts both processes through its CLI with
  no runtime context, waits for the prepared state and reinstalls the target,
  stopping at the step that failed (an error inside a step included), waiting
  for the waypoint's daemon to be ready before the runner, and installing
  outside the package directory; the prepared state counted only with the
  markers and a boot record of both processes from the waypoint; and in the
  supervisor, the waypoint taken by itself then the update to the target; for
  a daemon with no boot record, the release from PM2's record or
  `--running-release` with every guard (launcher, no version, not a release,
  a release that writes receipts, PM2 and the flag disagreeing; a receipt
  decides alone and the flag is reported as not used), the rollback proving it
  by PM2's record (the daemon's version and PID, the runner's package), the
  release a rollback would install again probed in the registry before any
  stop (update and `--rollback`) with the installer's credential for that host
  only (`~/.npmrc`'s `_authToken`, `_auth`, `username` with `_password` first,
  even over a bunfig token for the same registry, then bun's install registry
  token or user and password, then `user:password@` taken off the address;
  another host's credential never sent; a 401 or 403 naming the credential,
  never its value; a quoted `~/.npmrc` value read without its quotes; a
  pathological `~/.npmrc` read in linear time; a bunfig escape that is not a
  character refused before any request; every credential value, the Basic
  header's included, taken out of a request error that quotes it), the processes checked again after the probe (a PM2
  restart refused as `UPDATE_RUNTIME_CHANGED`, recorded through the
  supervisor's entry; a failed read tried once more), and the refusal
  asking for `--running-release` only when that settles it; no
  waypoint without a snapshot (the update halts with nothing started), the
  snapshot taken before the waypoint kept through the second pass, a warning
  when a stopped runner ran for the waypoint, a second pass that returns before
  it began recorded, a waypoint that throws or fails, a target that fails after
  the waypoint, or a second pass whose own snapshot cannot be taken, halting
  with the release and the snapshot from before the update as the way back
  (never the waypoint's), a runner that was stopped staying stopped, a second
  waypoint not taken, a target that cannot be installed again leaving the
  waypoint running, and a refusal before any stop without a rollback or as a
  downgrade.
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
