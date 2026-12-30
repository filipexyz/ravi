# Checks

- `ravi console control on` MUST be refused from an agent turn, a gateway call and a non-interactive process, and MUST need `--execute`: without it nothing is issued, with it one root bound to the login is issued (`src/console-control/command.test.ts`).
- The control file MUST be mode 0600 and the key MUST NOT appear in any answer the relay returns (`src/console-control/relay.test.ts`, "on: the credential is a 0600 local file...").
- With control off, the relay MUST NOT contact the Console ("without control on, the relay never asks the Console").
- `off`, a logout, a different login, a call for another control id and a call older than 120 s MUST each stop the call before dispatch (`relay.test.ts`).
- Every gateway command MUST be classified, and only gateway commands; no allowed command may write (`src/console-control/classification.test.ts`).
- `tools invoke`, `context *` (reads included), `credentials *`, `runtime *`, `permissions *`, `agents permissions`, `agents create`, `contacts allow|link|merge`, `owner claim`, `jobs *`, `sessions send|ask|execute`, `cron add`, `tasks create|dispatch`, and `daemon` other than `status` MUST be refused with `CONSOLE_CONTROL_REFUSED` and not dispatched (`relay.test.ts`, `classification.test.ts`).
- The control key used directly on the gateway MUST get the same refusals, and still run an allowed command (`relay.test.ts`, "the gateway itself holds the control key to the allowlist").
- `off` or another control while the relay waits MUST cut the wait and drop the call with no dispatch and no answer (`relay.test.ts`).
- The link MUST send nothing under another login, before or after a renewal (`console-link.test.ts`).
- `off` MUST revoke every live control root and its children even with the file gone (`relay.test.ts`).
- A body with `cwd` and a binary answer MUST NOT be relayed (`relay.test.ts`).
- The control identity MUST be a remote caller (`callerIsAgentOrRemote`) and never own an operator cron (`relay.test.ts`).
- A nested access check under the control key (no canonical name: group and command) MUST be held to the list (`relay.test.ts`, "a nested access check").
- A call from the future, a non-finite `createdAt` and an answer over 8 MiB MUST NOT be relayed (`relay.test.ts`).
- A failure reading the login or the state while the relay waits MUST cut the wait, and an empty round MUST NOT be followed by another poll sooner than 1 s (`relay.test.ts`).
- `bun test src/console-control/` MUST pass.
- Every allowed read MUST change no database row and no state file through the real gateway under the control key, and a write hidden in an allowed read MUST fail that test (`src/console-control/effects.test.ts`).
- The audit event of a control-key command MUST carry `console-control` provenance and MUST NOT fire a trigger (`effects.test.ts`).
