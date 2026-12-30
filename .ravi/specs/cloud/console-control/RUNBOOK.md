# Runbook

## Turn control on or off

- On, at the host terminal: `ravi console control on` (shows the plan), then `ravi console control on --execute`.
  Needs `ravi login` first and an interactive terminal.
- Off: `ravi console control off`. Takes effect at the next call; a call already dispatched finishes.
- State: `ravi console control status --json` shows `enabled`, `expiresAt`, `issuedBy` and `loginMatches`.

## Control turned itself off

- `expiresAt` in the past: the credential lives 6 hours and the relay renews it while the daemon runs; it lapsed (daemon
  stopped longer, or relay down). Run `on --execute` again.
- `loginMatches: false`: a logout or another login ended it; run `on --execute` again with the right login.
- A refusal `CONSOLE_CONTROL_REFUSED`: the command is not on the allowlist (`src/console-control/classification.json`).
  Run it at the host terminal instead.

## See what the Console ran

- Daemon log, event `console.relay.call`: call id, Console member, command path, status, control context id.
- Daemon log, event `console.relay.dropped`: a call that arrived after `off`, a new `on` or a login change (not run).
- Gateway audit: calls run with the control context id shown by `status`.

## Something looks wrong

- Run `ravi console control off` first. Then read the daemon log for `console.relay.call` and `console.relay.error`.
- What the Console did while control was on (agents, crons, routes) stays after `off`, like any operator change.
