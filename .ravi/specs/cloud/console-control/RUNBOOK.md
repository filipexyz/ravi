# Runbook

## Turn control on or off

- On, at the host terminal: `ravi console control on` (shows the plan), then `ravi console control on --execute`.
  Needs `ravi login` first, an interactive terminal and the Console reachable: the Console assigns each `on` a
  generation, and `on` revokes the previous control on this host before asking. Only one `on` runs at a time on a host.
- `on` failed with `CONTROL_SUPERSEDED`: another `on` for this installation won at the Console. Nothing is live here.
- `on` failed with `CONTROL_NOT_ACTIVATED`: the Console could not be reached, an `off` cancelled it, or the file could
  not be written (the message says which). Nothing is live; run `on --execute` again.
- `on` failed and says the credential prepared here could not be revoked (`credentialRevoked: false`): run
  `ravi console control off`, which revokes every control root.
- `on` failed with "Another `ravi console control on` is running": a second `on` waited 5 s for the first. Let the first
  finish, then check `status`.
- Off: `ravi console control off`. Takes effect at the next call; a call already dispatched finishes.
- State: `ravi console control status --json` shows `enabled`, `generation`, `expiresAt`, `issuedBy` and `loginMatches`.

## Control turned itself off

- `expiresAt` in the past: the credential lives 6 hours and the relay renews it while the daemon runs; it lapsed (daemon
  stopped longer, or relay down). Run `on --execute` again.
- `loginMatches: false`: a logout or another login ended it; run `on --execute` again with the right login.
- Daemon log, event `console.relay.ended`: the Console answered that this generation was replaced or ended (an `on`
  elsewhere for this installation, or an `off`); the relay ended it here. Run `on --execute` again if this host should
  have control.
- A refusal `CONSOLE_CONTROL_REFUSED`: the command is not on the short list (`src/console-control/eligibility.ts`).
  Run it at the host terminal instead.

## See what the Console ran

- Daemon log, event `console.relay.call`: call id, Console member, command path, status, control context id.
- Daemon log, event `console.relay.dropped`: a call that arrived after `off`, a new `on` or a login change (not run).
- Gateway audit: calls run with the control context id shown by `status`.

## Something looks wrong

- Run `ravi console control off` first. Then read the daemon log for `console.relay.call` and `console.relay.error`.
- Control is read-only: the Console changed nothing while it was on, so `off` leaves nothing to undo.
