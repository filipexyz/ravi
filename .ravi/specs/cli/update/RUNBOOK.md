# Package update and managed runtime reconciliation / RUNBOOK

1. Run `ravi update --next`, `ravi update --stable`, or
   `ravi update --version <version>` for the intended release.
2. The command restarts the managed siblings that were online. Allow a brief
   native channel intake interruption during reconciliation.
3. Inspect `ravi daemon status --json` and `ravi channels status --json`.
   Running versions come from boot receipts; disk versions are separate.
4. On reconciliation failure, inspect the named process and follow its
   explicit restart command. Do not infer success from package installation.
5. A stopped runner stays stopped. When native channels are enabled, follow
   the warning with `ravi channels start` if intake should be active.

A PM2 manager/client version warning on `jlist` stdout does not invalidate the
following JSON and does not require `pm2 update` as a Ravi prerequisite.
Diagnose a state guard refusal separately: a missing default manager PID file
uses live parent verification as documented by `quality/state-boundary`.
Do not revert the inert-stdin launcher or fabricate boot receipts to grant
access; neither is the guard's authority.

The daemon uses `/bin/sh` with a constant inert-stdin command, with the exact
Bun executable supplied separately in the launch environment. No generated
launcher inside the replaceable package is required. Package paths containing
`bun`, whitespace or quotes cannot select PM2's Bun container or change the
daemon's arguments. Direct PM2 registration preserves the separate standby
process required for supervised replacement. Service registration clears session and gateway
context even when the PM2 manager inherited those values earlier.

Installed operator commands use the authenticated local gateway for stateful
work. Recovery/status commands remain available without a running gateway and
without initializing the real database. Source commands still require explicit
isolated state; a runtime context has no operator fallback.

During coordinated replacement, the predecessor remains available until the
successor reaches the ownership barrier. Native intake stops before ownership
transfers, and resumes only after exact-release readiness. Older daemons without
the ownership protocol require a stop-first upgrade. A failed migration
authorizes no database or package downgrade by hand: the update's own rollback
(below) restores both together from its snapshot.

## A recreated process cannot find a tool

The daemon or the runner answers `command not found` or ENOENT for a tool that
works in a login shell (`omni`, `claude`, `pm2`): read the PATH the process
actually has, `tr '\0' '\n' < /proc/$(pm2 pid ravi)/environ | grep ^PATH=` (or
`pm2 jlist` and `pm2_env.PATH`), and compare it with `bash -lc 'echo $PATH'`.
A PATH without `~/.bun/bin` means the process was started from a
non-interactive shell by a release that did not carry the predecessor's PATH.
A process that is already running is not fixed retroactively; its next update or
restart appends the bun global install's `bin` by itself. Until then, link the tool
into a directory it has (`ln -s "$(bash -lc 'command -v omni')" /usr/local/bin/omni`,
no restart) or restart it from a login shell (`bash -lc 'ravi daemon restart -m "..."'`).

## Detached runs

- Run inside the daemon's process tree, `ravi update` answers at once with
  `mode: "handoff"`, a `runId`, and the paths of the log and the result. The
  session that asked may be interrupted when the daemon restarts. Read the
  outcome in the returned `resultPath` and the detail in `logPath`
  (`<state>/updates/<runId>/`, where `<state>` is `RAVI_STATE_DIR`, `~/.ravi` by
  default).
- `UPDATE_DETACH_FAILED` means nothing was installed or stopped. Run
  `ravi update` from a terminal. With a relative `RAVI_STATE_DIR` the refusal
  can also mean the daemon's cwd could not be read: set an absolute
  `RAVI_STATE_DIR`.
- `UPDATE_FAILED` with "Could not read PM2 runtime status or the process
  ancestry" means Ravi could not tell whether the caller runs inside the
  daemon's process tree, so nothing ran. Check `pm2 jlist` and retry.
- An older CLI that reports "PM2 did not converge" while both processes still
  run the previous release, with `<state>/updates/supervisor-refused.json`
  present, hit the supervisor's refusal inside the daemon tree (or a PM2 it
  could not read; the file says which). Nothing was stopped. Run `ravi update`
  again: the CLI it installed detaches first.

## Waypoint

- A host whose state a release older than 3.261113.2 prepared goes through
  3.261113.3 by itself when the update can roll back (a global install whose
  daemon wrote a boot receipt, 3.261104.2 on). It takes two installs and two
  boots; `supervisor.log` shows each step. A CLI older than this change stops
  waiting before that ends: read the outcome in
  `<state>/updates/supervisor-result.json` before acting (only once its `at` is
  later than the update's start: the file keeps the previous update's result
  until this one records its own), and do not restart anything while the
  update runs.
- An update never rolls back by itself. Whatever fails after its first stop
  (the waypoint, the snapshot, a stop part way, the target) ends as
  `UPDATE_FAILED` with "does not roll back by itself": the update changed
  nothing more after that point. Follow "An update that halted" below.
- A runner that was stopped ran while the waypoint took its boot record, and
  could process queued inbound and outbound messages meanwhile; the result's
  warnings say so.
- `failed` with "PM2 shows no daemon online: nothing runs now": the waypoint
  prepared the state but no daemon is up. Run `ravi daemon start` (the
  installed package is the target, which adopts that state), check it with
  `ravi daemon status`, then run the update again.
- `failed` with "its channel runner (pid N) did not exit": PM2 no longer lists
  that process. Confirm it is gone (`ps -p N` lists none) before running the
  update again; the next update would not see it.
- `failed` with "could not be installed again": 3.261113.3 runs on the state it
  prepared, which is a valid release of its own. Run the commands the result
  names, the install first (the package directory may hold no runnable bundle),
  when the registry answers.
- After the waypoint and the update to the target, two snapshots are kept until
  the next update. The one taken before the waypoint, of the release that wrote
  the state, is the way back an update that halted after the waypoint records.
  The second pass's own, of 3.261113.3's state, is the newest: after a
  converged update, `ravi update --rollback` uses it and brings 3.261113.3
  back (a valid release on the state it prepared), not the release from before
  the update. To go back to that release afterwards, restore the snapshot taken
  before the waypoint by hand; its directory is in the `converged` result.
- `UPDATE_FAILED` with "PM2 no longer ran the waypoint's processes": between
  the waypoint and the update to the target, PM2 started the daemon again (from
  the target just installed, say) or its release could not be verified. That
  update stopped nothing; the message lists what PM2 runs. Check it with
  `pm2 jlist` and `ravi daemon status`, then run the update again.
- `UPDATE_FAILED` has several causes, each named by its message (below, and
  the supervisor's refusals); read the message, not only the code.
- `UPDATE_FAILED` with "could not stop the running processes ... Nothing was
  stopped": PM2 refused the first removal (its answer is in the message). The
  release that ran keeps running from memory, but the installed package is
  already the target: a PM2 restart now would start the target on a state with
  no snapshot. Check it with `ravi daemon status`, fix what PM2 says, then run
  the update again.
- `UPDATE_FAILED` with "not a process this update checked ... it was left
  alone": PM2 started a Ravi process again (or another process took its name)
  between the update's checks and the stop. Nothing was stopped by the update;
  check what runs (`pm2 jlist`, `ravi daemon status`), then run it again.
- `UPDATE_FAILED` with "its channel runner ... could not be removed": after the
  waypoint, the runner that was stopped before the update still runs and may
  process queued messages. Run `ravi channels stop`, then the update again.
- `UPDATE_FAILED` with "This update cannot roll back": the message says what
  did not finish, PM2's last answer and what PM2 lists. Start what is missing
  (`ravi daemon start`, `ravi channels start`) before running it again; with
  two daemons listed, remove the one the message names as not stopped.
- `UPDATE_FAILED` with "could not stop the running processes ... after it had
  stopped ravi-channels": the stop failed part way and the update halted there,
  with the runner (or what it names) already removed. Follow "An update that
  halted".
- "Unable to read the managed PM2 processes (<reason>)": the supervisor read
  PM2 twice, 30 s each, and failed. The reason says whether `pm2 jlist` did not
  answer, printed more than 64 MiB, or exited with an error (its last line).
  Run `pm2 jlist` from the home directory to see the same thing. A rollback
  that cannot read PM2 at its stop removes nothing: it never removes by name.
- `UPDATE_PREVIOUS_RELEASE_UNAVAILABLE`: the release the update would roll back
  to is not in the registry the installer reads (or it did not answer), so the
  update stopped nothing. The message names that registry (without any
  credential; the credential went only to its own host). On a 401 or 403 it
  names which credential went along: give the registry's host one the check
  reads (`_authToken`, `_auth` or `username` with `_password` in `~/.npmrc`,
  the token or user and password of bun's install registry, or
  `user:password@` in the address). When the
  release came from `--running-release`, check that value; otherwise run the
  update again once the registry has it.
- `UPDATE_RUNTIME_CHANGED`: PM2 started Ravi again while the update checked
  the registry, so the update stopped nothing and took no snapshot (a process
  started now runs the installed package). Run `ravi daemon status`, then the
  same `ravi update` again.
- `UPDATE_LEGACY_SERVICE`: the state needs the waypoint, whose `ravi daemon
  start` stops and deletes a pre-PM2 service (the launchd agent or the systemd
  unit the message names). Nothing was stopped. Remove that service yourself
  (or confirm it is unused and delete the file), then run the update again.
- `UPDATE_WAYPOINT_REQUIRED`: the update could not take the waypoint by itself
  (a source checkout, a running release not older than the waypoint, or a
  daemon with no boot record whose release it could not tell). Nothing was
  stopped. When it asks for `--running-release`, PM2's record is not the
  daemon's: if you know the release the daemon was started with (the one
  installed before this update), run the same `ravi update` with
  `--running-release <release>`; otherwise run the commands it names.
- A daemon with no boot record (before 3.261104.2) takes the waypoint by
  itself when PM2 launched it from the install's bundle: its rollback goes to
  the version PM2 recorded. That is weaker than a boot record (no digest of the
  bundle); `supervisor.log` says which evidence the update used.

## An update that halted

The update stopped part way and changed nothing more. The way back is yours to
run, after you look. On a Linux host this procedure has not been rehearsed end to
end yet (see the PR #1418 and the SPEC): the release that carries it stays on
hold for Linux customers until it has.

1. `ravi update --status` (from the terminal, with the `ravi` installed now).
   It prints what the update recorded: where it stopped, what it removed, what
   PM2 listed then, the snapshot to go back to and the commands. Any other
   `ravi` command prints one line pointing here until you have read it. An
   older CLI may have printed only "did not converge" and returned before the
   supervisor ended: the record is in `<state>/updates/supervisor-result.json`
   either way.
2. `pm2 jlist`: compare with what `--status` says PM2 listed. The way back stops
   exactly the Ravi processes the update left (the same pm_id and pid). If PM2
   lists another one (something started it since), find out what before going
   on: the recovery refuses it, and you decide whether that process may be
   stopped.
3. `ravi update --rollback`: the preview. It names the release it goes back to,
   the snapshot (before the waypoint, when one was taken, never the
   waypoint's), and each process it stops (name, pm_id, pid). It needs no
   daemon running. It refuses, stopping nothing, when:
   - the update took no snapshot: nothing new started on the state except what
     PM2 may have started by itself. Check `ravi daemon status`; if the state's
     release is the previous one, install it (`<method> install -g
     ravi.bot@<previous>`) and start it (`ravi daemon start`, then `ravi
     channels start` if the runner was online). Otherwise escalate: do not
     start an older release on a state a newer one may have written;
   - a pre-PM2 service is present (`~/Library/LaunchAgents/sh.ravi.daemon.plist`
     or `/etc/systemd/system/ravi.service`): the previous release's `ravi
     daemon start` would stop and delete it. Remove it yourself (it is your
     call whether it is in use), then preview again;
   - PM2 lists a Ravi process the update did not leave (step 2).
4. `ravi update --rollback --execute`: it stops exactly the processes the
   preview listed (each by its pm_id, checked again right before), restores the
   snapshot under the store locks (what the target and the waypoint wrote goes
   to `candidate/`), installs the previous release, starts it through its own
   CLI (only with nothing left under the names it starts, and no app or
   namespace named `bun`), and holds it for the stability window. It runs in
   the update supervisor: a closed terminal does not cut it. If it fails, the
   step and the commands are in the result (`ravi update --status` again).
5. `ravi daemon status`, then report the failure with
   `<state>/updates/supervisor.log` before trying that target again.

The waypoint's processes may still be online when an update halts after it (in
the Linux lab, a halt while the waypoint started left its daemon up). They keep
serving on the state the waypoint prepared until step 4 stops them; nothing
forces you to go back at once.

## Going back by hand

- `ravi update --rollback` shows the way back to the release before the last
  update: the release it leaves, the one it restores, the snapshot's time,
  the processes it stops and where what was written since then is kept. Add
  `--execute` to do it, from a terminal. After a converged update it works
  only from the release that update installed; after a halted one, from the
  record (above). Only once per snapshot.
- With `--execute` the rollback runs in the update supervisor, which goes on
  if the terminal closes: then read `ravi update --status` before acting.
- `UPDATE_IN_PROGRESS` from `ravi update --rollback`: an update supervisor still
  runs (an update, or a rollback whose command was cut). Do not run anything by
  hand: wait for `<state>/updates/supervisor-result.json`, and follow
  `<state>/updates/supervisor.log` meanwhile.
- `UPDATE_ROLLBACK_UNAVAILABLE`: this run stopped nothing; the message says why
  (no snapshot, already restored, a snapshot copy that is gone, unreadable or
  not its size, a source checkout, a daemon on another release, a `ravi` from another
  install than the daemon's, a pre-PM2 service, a process the halted update did
  not leave, or a caller inside the daemon's tree). For a `ravi` from another
  install or a caller in the daemon's tree, run `ravi update --rollback` from a
  terminal with the `ravi` of the daemon's install. It says Ravi is not running
  under PM2 only when no supervisor holds the update lock: then an earlier
  rollback was cut after its stop. Run the commands it gives, one per line and
  in order, with nothing started meanwhile. The preview prints them and writes
  nothing; a run with `--execute` (which stops nothing in that case) also keeps
  them in `finish-by-hand.txt` in the snapshot's directory.

## Rollback

- `UPDATE_ROLLED_BACK` (from `ravi update --rollback`): the previous release
  runs again on its state as of the snapshot: its daemon reached `ready` and
  both processes held for the stability window. `<state>/updates/supervisor-result.json`
  names the window that left the live state and where the target's files are
  (`candidateDir`; a store on another disk keeps them next to it, in
  `.ravi-update-candidate-<id>/`). Effects outside the state that the target
  had in that window (a message sent, a cron run) are not undone and may
  happen again under the previous release. Report the failure with
  `<state>/updates/supervisor.log` before trying that target again.
- `UPDATE_ROLLBACK_FAILED` (from `ravi update --rollback`): run the commands in
  the message, in order. The step
  says what the rollback left:
  - `stop`: nothing was restored. The commands stop both processes, move every
    live file of each store aside (WAL and shared memory too), put the
    snapshot files back, then install and start the previous release. Do not
    start the previous release on the current state.
  - `restore`: do not start any release before the restore is finished.
    `restore.json` in the snapshot directory lists every move and whether it
    was done; the commands (`mv -n`, which never replaces a file) finish it,
    then install and start the previous release. When the message says
    nothing was moved, the state is still the target's.
  - `reinstall`, `start`, `verify`: the state is restored. Install and start
    the previous release; `start` and `verify` also name its log.
  - `unknown`: the rollback itself failed. `restore.json` says whether the
    state was restored; read it before running anything.
- A CLI older than this change may report "did not converge" while the
  supervisor still runs or after it halted. Wait for `supervisor-result.json`
  (`ravi update --status`) before acting.
- `UPDATE_SNAPSHOT_SPACE`: nothing was stopped. Free the space the message
  names (the state disk, or the disk of a store that lives elsewhere) and run
  the update again. Do not delete `<state>/updates/snapshots/` while an update
  runs.
- `UPDATE_IN_PROGRESS`: another update supervisor runs on this state; nothing
  was stopped. Wait for its outcome in `supervisor-result.json`, then run the
  update again if it is still needed.
