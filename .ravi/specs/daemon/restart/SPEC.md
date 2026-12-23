---
id: daemon/restart
title: Daemon Restart
kind: capability
domain: daemon
capabilities:
  - restart
tags:
  - cli
  - context
applies_to:
  - src/cli/commands/daemon.ts
  - src/slash/commands/restart.ts
  - src/runtime/restart-boot.ts
  - src/runtime/restart-checkpoint.ts
  - src/runtime/planned-update.ts
  - src/runtime/update-epoch.ts
owners:
  - dev
status: active
normative: true
---

# Daemon Restart

## Intent

Restart should be operationally simple while preserving the caller context needed for post-restart notification.

Restart should also preserve work continuity for other sessions that were active when the daemon stopped.

## Invariants

- A daemon reading an outgoing update checkpoint for its own PID during delayed boot MUST leave it for the paired successor. If shutdown times out waiting for the sidecar, capture the readable epoch or an isolated fallback for the snapshot. This fallback MUST NOT modify the contested intent or grant planned recovery.
- Before removing intake, the supervisor MUST verify the daemon registration and acquire its checkpoint. Recheck the registration, PID and start identity before deleting the daemon. Preserve caller intent. Replace a competing update only under the lock with the same predecessor and evidence that its supervisor exited. Refuse ambiguous ownership before cutover.
- If the daemon stop fails after removal of an online runner, the supervisor MUST leave the current daemon intact and recover intake on its verified bundle. Require one online owner, a matching boot receipt and an unchanged registration. Recheck the unique online runner and daemon together in the last sample before saving. Require the same registration, compatible bundle, working directory and boot receipt. After a successful save clear only the intent this supervisor wrote. On failure preserve an existing intent or record a recovery intent and report incomplete recovery. Not part of this contract: an exception thrown by a PM2 read while the runner is removed or during a coordinated cutover before recovery starts. The update then fails with that error and does not restart the runner. On the uncoordinated path, an exception from the daemon removal is logged, the update reports failure and the supervisor attempts the recovery above. An exception thrown by a PM2 read during recovery is logged and not rethrown. The runner can already be started. The supervisor then tries to record a recovery intent and reports incomplete recovery. The launch epoch pairs a checkpoint with its successor. It can persist in PM2 and must not be treated as a secret.
- A shutdown snapshot taken without the checkpoint lock MAY use an isolated epoch if the intent cannot be read. It grants no paired snapshot replay on the successor. Only separately proven orphan recovery remains eligible.

- When the boot cannot acquire the checkpoint lock within 15 seconds, it MUST leave the intent intact, log the failure and skip the whole recovery pass, including orphan and native-task recovery for that boot.

- `ravi daemon restart` MUST always restart when called.
- `-m` / `--message` MUST remain required.
- Restart context SHOULD be captured transparently from the current runtime context.
- Users SHOULD NOT need to pass a manual notify-session flag for normal restarts.
- Except for consumed or held snapshots on a paired forward update (see `daemon/restart/crash-recovery`), daemon boot MUST emit a restart resume event to every non-idle session that had runtime activity or pending work less than 1 hour before restart.
- Daemon boot MUST NOT emit restart resume events to idle sessions or to sessions whose eligible activity is older than 1 hour.
- Restart resume events MUST be delivered as session inputs, not direct channel sends.
- `restart-reason.txt` MUST live in the Ravi state directory (`RAVI_STATE_DIR`, `~/.ravi` by default), for the daemon, the operator CLI and the detached restart worker alike.
- A relative `RAVI_STATE_DIR` MUST be pinned to an absolute path at daemon boot, so every child inherits one directory. A handoff that still inherits a relative value (a daemon that predates the pin) MUST anchor it at the restart target's cwd, where the daemon resolves it, never at the caller's cwd; the caller's reason file, the worker and the successor MUST then use that same directory.
- A boot with no `restart-reason.txt` MUST announce a synthesized `supervised_restart` only when the default agent's main session exists; on a first boot (no reason file, no main session) it MUST emit no restart event.

## Validation

- `bun test src/cli/commands/daemon.test.ts`

## Known Failure Modes

- Restart gets scheduled instead of restarting when called.
- Notice is delivered to the wrong session.
- Restart wakes stale sessions that were inactive for more than 1 hour.
- Restart fails to resume a non-idle session that was working immediately before daemon stop.
- A fresh install announces a restart nobody asked for, creating the main session and running a turn.
- Known limitation: with a custom `RAVI_STATE_DIR` the first update from a release that wrote `restart-reason.txt` under `~/.ravi` does not see that file, so that stop is not resumed.
