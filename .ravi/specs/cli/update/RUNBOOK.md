# Package update and managed runtime reconciliation / RUNBOOK

1. Run `ravi update --next`, `ravi update --stable`, or
   `ravi update --version <version>` for the intended release. On an install
   from a GitHub release the update first fetches the signed catalog of the
   channel from GitHub and activates only what it authorizes. It needs a
   catalog already installed: on an install that has none, import the first
   one with `ravi-stage-from-dir.js` (`docs/start/install.mdx`, Update). The
   catalog can be renewed while the active release stays the same. Without internet,
   import the new release with `ravi-stage-from-dir.js` first
   (`docs/start/install.mdx`, Update). A warning that the catalog could not be
   fetched or was refused means nothing changed in the catalog. Only the `next`
   channel has a signed release, so `--stable` is refused there.
2. When the release changes, the command restarts the managed siblings that
   were online; when the active release stays the same, nothing is restarted.
   Allow a brief native channel intake interruption during reconciliation.
3. Inspect `ravi daemon status --json` and `ravi channels status --json`.
   Running versions come from boot receipts; disk versions are separate.
4. On reconciliation failure, inspect the named process and follow its
   explicit restart command. Do not infer success from package installation.
5. A stopped runner stays stopped. When native channels are enabled, follow
   the warning with `ravi channels start` if intake should be active.

The waypoint, registry and hand-rollback steps below were written for the
update of an install from the npm package; which of them also apply to an
install from a GitHub release has not been checked yet.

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

- A host whose state a release older than 3.261113.2 prepared (or a state with
  no readiness markers) must go through 3.261113.3 before a newer release. The
  update does not take that step by itself: if the target failed after it, the
  automatic rollback went back to 3.261113.3, not to the release that ran before
  the update. It refuses with `UPDATE_WAYPOINT_REQUIRED` before anything stops;
  the text depends on the install kind (below). On a Linux host these steps by
  hand have not been rehearsed end to end yet: the release that carries this
  refusal stays on hold for Linux customers until they have.
- What to do depends on how this Ravi was installed:
  - A **source checkout**: the refusal comes in Portuguese with the checkout's
    own commands, one at a time from a terminal: nothing was stopped but the
    installed package may already be the target, so do not restart anything
    before the waypoint; `git -C '<checkout>' fetch --tags`, `git -C
    '<checkout>' switch --detach v3.261113.3`, build, `ravi daemon restart -m
    "waypoint"`, `ravi channels restart`; `ravi daemon status` must show both
    processes on 3.261113.3 (wait for the daemon to be ready: it adopts the
    state when it starts); then `ravi update --next` (a source
    checkout does not accept `--version`).
  - A **bun or npm global install**: there is no waypoint step to take. `ravi
    update` refuses first with `UPDATE_NPM_UNSUPPORTED` (Ravi is no longer
    updated from npm), before it reads PM2, and `ravi update --version
    3.261113.3` is refused the same way. The way forward is a signed GitHub
    release (`docs/start/install`).
  - A **signed GitHub release install**: the refusal is in English, with
    `UPDATE_WAYPOINT_REQUIRED` ("This state requires a separately authorized
    waypoint before migration. Nothing stopped.") and gives no steps. Do not
    run anything by hand: ask the operator for the separate authorization.
- With a CLI older than this change, give `RAVI_STATE_DIR` as an absolute path:
  a relative one reaches the update supervisor without the directory it was
  meant from.
- `UPDATE_LEGACY_SERVICE`: a pre-PM2 service is present (the launchd agent or
  the systemd unit the message names). The previous release's `ravi daemon
  start`, which a rollback runs, stops and deletes it, so an update that can
  roll back and `ravi update --rollback` refuse before anything stops.
  - When the command refused before any stop (its message says nothing was
    stopped): remove that service yourself (or confirm it is unused and delete
    the file), then run the command again. This is the only case where running
    it again is right.
  - When the update's result is `rollback-failed` at step `stop` because of
    this service, the update had already gone past its removals and its
    automatic rollback did not continue, whatever number of removals the
    message says PM2 confirmed (zero included); the new release's processes may
    be online. Do not run the command again: see what runs with `ravi daemon
    status` and `pm2 jlist`, remove the service yourself, and escalate to the
    operator before starting or stopping any process.
  - The check is best effort: the PM2 reads (up to about 2 min with retry) run
    after the last check, so a service created in that window is not seen.
- "Unable to read the managed PM2 processes (<reason>)": the supervisor read PM2
  twice, 30 s each, and failed. The reason says whether `pm2 jlist` did not
  answer, printed more than 64 MiB, or exited with an error (its last line). Run
  `pm2 jlist` from the home directory to see the same thing. A PM2 that never
  answers holds the command about a minute (two reads of 30 s and a pause of
  1 s) before this error.
- `UPDATE_PREVIOUS_RELEASE_UNAVAILABLE`: this Ravi is a bun/npm global install,
  and the way back from the update would reinstall the previous release from
  npm, where Ravi is no longer published. The update stopped nothing and took
  no snapshot. Reinstall Ravi from a signed GitHub release (see
  `docs/start/install`) and update from there; running the same command again
  gives the same refusal. (`--running-release` no longer has any effect: the
  update does not take the waypoint by itself.)
- `UPDATE_NPM_UNSUPPORTED`: from `ravi update --rollback`, the same install
  kind (`ravi update` itself gives it too, with its own text, for a bun or
  npm global install). The preview, the run and the supervisor's plan under the
  update lock all refuse before any stop, restore, install or snapshot; they may
  read PM2 (`pm2 jlist`) first, stop and restore nothing, and the snapshot is
  untouched. Only the supervisor's own
  refusal holds the update lock while it checks and leaves
  `<state>/updates/supervisor-refused.json`; the preview and the run refuse in
  the CLI and leave neither. Nothing here
  goes back to a previous release by itself: reinstall from a signed GitHub
  release (`docs/start/install`). An interrupted update of a signed GitHub
  release install is recovered from its own retained releases, with no
  registry (`ravi update --rollback` shows `recover-local`).
- `UPDATE_RUNTIME_CHANGED`: PM2 started Ravi again between the update's first
  read of the processes and the point before it would stop them, so the update
  stopped nothing and took no snapshot (a process started now runs the
  installed package). Run `ravi daemon status`, then the same `ravi update`
  again.

## Going back by hand

- `ravi update --rollback` shows the way back to the release before the last
  update: the release it leaves, the one it restores, the snapshot's time and
  where what was written since then is kept. Add `--execute` to do it, from a
  terminal. It works only from the release that update installed (a recoverable signed
  GitHub transaction may go back from either of its two retained releases),
  and only once per snapshot.
- With `--execute` the rollback runs in the update supervisor, which goes on
  if the terminal closes: then read `<state>/updates/supervisor-result.json`
  (and `<state>/updates/supervisor.log`) before acting.
- `UPDATE_IN_PROGRESS` from `ravi update --rollback`: an update supervisor still
  runs (an update, or a rollback whose command was cut). Do not run anything by
  hand: wait for `<state>/updates/supervisor-result.json`, and follow
  `<state>/updates/supervisor.log` meanwhile.
- `UPDATE_ROLLBACK_UNAVAILABLE`: this run stopped nothing; the message says why
  (no snapshot, already restored, a snapshot copy that is gone, unreadable or
  not its size, a source checkout, a daemon on another release, a `ravi` from another
  install than the daemon's, or a caller inside the daemon's tree). For the
  last two, run `ravi update --rollback` from a terminal with the `ravi` of the
  daemon's install. It says Ravi is not running
  under PM2 only when no supervisor holds the update lock: then an earlier
  rollback was cut after its stop, and the state may be half restored. Do not
  run the commands it prints (nor those in `finish-by-hand.txt`): a snapshot
  copy may have changed since they were written, and moving it into the live
  state would put a damaged store in service. Keep the state directory as it
  is (copy it aside), start nothing, and escalate to the operator: an assisted
  recovery is a separate piece of work (backlog).
- `UPDATE_LEGACY_SERVICE`: a pre-PM2 service is present, or one of its paths
  could not be checked. Nothing was stopped. Remove that service yourself (or
  confirm it is unused and delete the file), then run the command again.

## Rollback

- `UPDATE_ROLLED_BACK`: the target did not converge, and the previous release
  runs again on its state as of the snapshot: its daemon reached `ready` and
  both processes held for the stability window. `<state>/updates/supervisor-result.json`
  names the window that left the live state and where the target's files are
  (`candidateDir`; a store on another disk keeps them next to it, in
  `.ravi-update-candidate-<id>/`). Effects outside the state that the target
  had in that window (a message sent, a cron run) are not undone and may
  happen again under the previous release. Report the failure with
  `<state>/updates/supervisor.log` before trying that target again.
- `UPDATE_ROLLBACK_FAILED`: do not run the restore or start commands the
  message prints. A snapshot copy may have changed since the rollback checked
  it, and moving it into the live state would put a damaged store in service.
  Keep the state directory as it is (copy it aside), start nothing, and
  escalate to the operator with the step it names, `restore.json` (in the
  snapshot directory, when it exists) and `<state>/updates/supervisor.log`. An
  assisted recovery is a separate piece of work (backlog).
- `UPDATE_STILL_RUNNING`: the CLI stopped waiting while the supervisor still
  runs, converging or rolling back. Do not start, stop or restart Ravi
  processes. Wait until `<state>/updates/supervisor-result.json` is written
  (read `<state>/updates/supervisor.log` meanwhile), then act on the outcome it
  records, as for the codes here. When the message says the previous release's
  daemon did not report ready yet (the rollback's step `boot`), the rollback is
  done and no runner was started: wait until `ravi daemon status` shows the
  daemon ready, then run `ravi channels start` if the message names it. If the
  daemon never becomes ready, treat it as `UPDATE_ROLLBACK_FAILED`.
- A CLI older than this change (the one that runs the first update to it) may
  report "did not converge" while the supervisor is still rolling back. Wait
  for `supervisor-result.json` before acting.
- `UPDATE_SNAPSHOT_SPACE`: nothing was stopped. Free the space the message
  names (the state disk, or the disk of a store that lives elsewhere) and run
  the update again. Do not delete `<state>/updates/snapshots/` while an update
  runs.
- `UPDATE_IN_PROGRESS`: another update supervisor runs on this state; nothing
  was stopped. Wait for its outcome in `supervisor-result.json`, then run the
  update again if it is still needed.

## Partial stop

On `ravi update: intake recovery unverified`, pause retries. Compare `ravi daemon status --json` and `ravi channels status --json` with the last PM2 process list and boot receipts. Require one online daemon and one online runner using its bundle, working directory and version. Check PM2 registration, PID, start and creation times against the verified sample. Preserve the recovery intent and supervisor logs if any identity or save result is uncertain. Escalate conflicting ownership before restarting anything. A restored runner keeps intake available but the update still failed.
