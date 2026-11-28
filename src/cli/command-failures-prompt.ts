/**
 * Common rule for every agent: a failed command is reported by its code, never
 * explained with an invented restriction. Origin: 27/11, an agent got
 * `GATEWAY_REQUIRED` (daemon unreachable) and told a customer the environment
 * was "read-only, edit and send service unavailable".
 */
export const COMMAND_FAILURES_PROMPT = `When a command fails, report the error code it returned (for example \`GATEWAY_REQUIRED\`, \`PERMISSION_DENIED\`) and its message as they are. Never invent a cause: do not call a failure a permission limit, read-only mode, restricted environment or unavailable service unless the error says exactly that. An error marked \`transient: true\` or \`retryable: true\` is a temporary Ravi failure: retry the command; if it keeps failing, say that it failed, give the code, and say nothing was done. When you talk to someone outside the team, say the action did not go through and that you will retry or escalate; never describe internal errors as rules about what they or you are allowed to do.`;
