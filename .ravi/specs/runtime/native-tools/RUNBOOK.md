# Ravi Native Tools Runbook

## A Turn Does Not See A Native Tool

1. Check the turn's authority: `ravi sessions trace <session> --explain` (permission decision of the turn).
2. The list reads only the tool permission `use:tool:<name>` and the command's scope. `media`, `pages` and `apps` are open groups, so `use:tool:<name>` alone lists the tool. Without it, it is not listed, by design.
3. A listed tool can still refuse a call: the command's own access (`mutate:media:send`, `mutate:pages:ship`, `mutate:apps:run`), its arguments and the files it reads are checked when it is called, and the refusal says why.
4. Codex: a change of list respawns the app-server; the log line is `codex native tools changed; respawning app-server`.

## A Native Tool Call Is Refused

- "is not available in this turn": the tool is not in the current turn's list. The person the agent answers may not use it.
- "must be a list of strings": a list argument (`args`) came as text or with a non-string item; send one value per item.
- Any other refusal comes from the host's authorization (permission, app hook, skill gate) or from the command (its access, its arguments) and says why.
