# Ravi Native Tools Runbook

## A Turn Does Not See A Native Tool

1. Check the turn's authority: `ravi sessions trace <session> --explain` (permission decision of the turn).
2. The tool needs `use:tool:<name>` and the command's scope (for example `execute:group:media` for `media_send`). Without both, it is not listed, by design.
3. Codex: a change of list respawns the app-server; the log line is `codex native tools changed; respawning app-server`.

## A Native Tool Call Is Refused

- "is not available in this turn": the tool is not in the current turn's list. The person the agent answers may not use it.
- Any other refusal comes from the host's authorization (permission, app hook, skill gate) and says why.
