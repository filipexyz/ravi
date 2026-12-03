# App Hooks on the Turn / RUNBOOK

- See what is on: `ravi apps hooks list [--agent <id>] --json`.
- Switch on (terminal): `ravi apps hooks on <app> --agent <id> [--hook tool-before] --execute`. From a turn the same
  command asks the owner.
- Switch off at once (terminal, or a prompt hook from anywhere): `ravi apps hooks off <app> [--agent <id>]`. A
  tool-before hook from a turn: `--hook tool-before` asks the owner.
- What a hook did on a turn: `ravi sessions trace <session> --only apps --json`; a failure carries the code and cause.
- A hook that keeps timing out slows every turn of the agent by its `timeoutMs`; switch it off, then fix the app.
- A tool call refused with `[app <app>] ...`: read `apps.tool_hook` in the trace for the decision and the input before
  and after. A changed input refused by the guards means the app widened the call; fix the app, not the grant.
- A `toolAfter` hook never slows a turn (the runtime does not wait for it); a hook that keeps failing shows as
  `apps.tool_after` events with `failed` status in the trace. Its output is not kept: read the app's own log.
- To see what a `toolAfter` hook is told, run the app's hook command by hand with a request like the spec's (stdin).
