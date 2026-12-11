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

## Secrets in an old PM2 dump

From this version PM2 never receives a key the managed `.env` names, or that a
Ravi process loaded from it before it changed (except the keys Ravi computes,
listed in SPEC). A registration or a `dump.pm2` written by an earlier version
may still hold the values, including keys already removed from the file. A
restart of only one registration leaves the other one in the same dump, so
clean every Ravi registration of that `PM2_HOME` (default `~/.pm2`; the
namespace does not separate the dump):

Work in the operator's PM2 (`H="${PM2_HOME:-$HOME/.pm2}"`) and only on Ravi's
registrations; never inspect or change another app.

1. Identify Ravi's registrations, without values: `pm2 jlist | jq -r '.[] |
   select(.name == "ravi" or .name == "ravi-channels") | "\(.pm_id) \(.name)
   \(.pm2_env.pm_exec_path)"'`. A registration left by a replaced daemon has
   another name and a Ravi bundle as its script; finding it is the operator's
   call.
2. Before changing anything, write down the key names (never values) to check,
   in a file outside the PM2 home: the names the `.env` holds now; the names in
   `RAVI_ENV_FILE_KEYS` of each Ravi registration (`jq` on
   `.pm2_env.env.RAVI_ENV_FILE_KEYS`, a JSON array); and, for a registration
   older than that list, the names of its stored environment
   (`.pm2_env.env | keys[]`) that the operator recognizes as having come from
   the `.env` (credentials, `ravi runtime env` keys). Leave out the exceptions
   listed in SPEC (`PATH`, `HOME`, `RAVI_STATE_DIR`, `PM2_HOME`, ...): they
   carry a value by contract.
3. From the operator's terminal (a shell that does not export the
   credentials), recreate the Ravi registrations instead of restarting them,
   so none keeps an old environment: `ravi channels stop`, `ravi daemon stop`
   (both remove the registration; either may answer that it was not running),
   then confirm with step 1 that neither `ravi` nor `ravi-channels` is listed
   before `ravi daemon start` and `ravi channels start`. A leftover Ravi
   registration is the operator's decision: identify it by `pm_id`, name and
   script together and stop there. Never remove a registration by number: PM2
   resolves a name before an id, so an app named `0` is removed instead of
   `pm_id` 0.
4. For each name from step 2 (`KEY`), on Ravi's registrations only, this must
   print nothing: `pm2 jlist | jq -r --arg k KEY '.[] | select(.name ==
   "ravi" or .name == "ravi-channels") | select((.pm2_env.env[$k] // "") !=
   "") | .name'`.
5. Run `pm2 save --force` twice: PM2 copies the previous dump to
   `dump.pm2.bak` before writing, and `pm2 resurrect` falls back to the backup.
   Then, for each `KEY`, this must print nothing: `jq -r --arg k KEY '.[] |
   select(.name == "ravi" or .name == "ravi-channels") | select(((.env //
   {})[$k] // .[$k] // "") != "") | .name' "$H/dump.pm2" "$H/dump.pm2.bak"`.
   A leftover Ravi registration kept in step 3 is checked the same way by its
   name.
6. Rotate every credential that was in the old dump, its backup or a
   registration.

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
  the update. It refuses with `UPDATE_WAYPOINT_REQUIRED` before anything stops,
  in Portuguese, with the reason and the steps. On a Linux host these steps by
  hand have not been rehearsed end to end yet: the release that carries this
  refusal stays on hold for Linux customers until they have.
- The steps, from a terminal, one at a time:
  1. Nothing was stopped, but the installed package is already the target: do
     not restart anything before step 2.
  2. `ravi update --version 3.261113.3`. Wait for it to end and read its result.
  3. `ravi daemon status`: both processes must run 3.261113.3. If the daemon is
     not ready yet, wait for it before restarting anything: it adopts the state
     when it starts.
  4. `ravi update --next` (or `--version <target>`).
  For a source checkout the refusal gives the checkout's commands instead:
  `git -C '<checkout>' fetch --tags`, `git -C '<checkout>' switch --detach
  v3.261113.3`, build, `ravi daemon restart -m "waypoint"`, `ravi channels
  restart`, `ravi daemon status`, then the update.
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
- `UPDATE_PREVIOUS_RELEASE_UNAVAILABLE`: the release the update would roll back
  to is not in the registry the installer reads (or it did not answer), so the
  update stopped nothing. The message names that registry (without any
  credential; the credential went only to its own host). On a 401 or 403 it
  names which credential went along: give the registry's host one the check
  reads (`_authToken`, `_auth` or `username` with `_password` in `~/.npmrc`,
  the token or user and password of bun's install registry, or
  `user:password@` in the address). Then run the update again once the
  registry has it. (`--running-release` no longer has any effect: the update
  does not take the waypoint by itself.)
- `UPDATE_RUNTIME_CHANGED`: PM2 started Ravi again while the update checked
  the registry, so the update stopped nothing and took no snapshot (a process
  started now runs the installed package). Run `ravi daemon status`, then the
  same `ravi update` again.

## Going back by hand

- `ravi update --rollback` shows the way back to the release before the last
  update: the release it leaves, the one it restores, the snapshot's time and
  where what was written since then is kept. Add `--execute` to do it, from a
  terminal. It works only from the release that update installed, and only
  once per snapshot.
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
- A CLI older than this change may report "did not converge" while the
  supervisor is still rolling back. Wait for `supervisor-result.json` before
  acting.
- `UPDATE_SNAPSHOT_SPACE`: nothing was stopped. Free the space the message
  names (the state disk, or the disk of a store that lives elsewhere) and run
  the update again. Do not delete `<state>/updates/snapshots/` while an update
  runs.
- `UPDATE_IN_PROGRESS`: another update supervisor runs on this state; nothing
  was stopped. Wait for its outcome in `supervisor-result.json`, then run the
  update again if it is still needed.
