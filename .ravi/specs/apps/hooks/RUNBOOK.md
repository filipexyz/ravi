# App Hooks on the Turn / RUNBOOK

- See what is on: `ravi apps hooks list [--agent <id>] --json`.
- Switch on (terminal): `ravi apps hooks on <app> --agent <id> --execute`. From a turn the same command asks the owner.
- Switch off at once: `ravi apps hooks off <app> [--agent <id>]`.
- What a hook did on a turn: `ravi sessions trace <session> --only apps --json`; a failure carries the code and cause.
- A hook that keeps timing out slows every turn of the agent by its `timeoutMs`; switch it off, then fix the app.
