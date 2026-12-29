# Ravi Native Tools Checks

## Automated Checks

```bash
bun test src/runtime/native-tools.test.ts src/runtime/provider-contract.test.ts src/mcp/names.test.ts
bun test src/runtime/codex-provider.test.ts src/runtime/claude-provider.test.ts src/runtime/runtime-request-context.test.ts src/apps/restricted-turn.test.ts
bun test src/apps/router.test.ts
```

## Assertions

- `filterNativeDynamicTools` MUST keep only the set, in the set's order; Claude and Codex MUST NOT be shown a tool outside the set, whatever the caller lists.
- A full-access turn MUST list only tools of the set, while `listDynamicTools` lists more.
- A turn with `use:tool:media_send` MUST list `media_send` (`media` is an open group; the list reads the tool permission and the scope, not the command's action permission, which the call checks); `execute:group:media` without the tool permission, or nothing, MUST list none.
- `pages_ship` and `apps_run` MUST be listed with `args` as a list of strings, while `listDynamicTools` keeps it a string; Claude and Codex MUST pass `args` absent, one value, and several values with one containing a space to the command unchanged, and MUST refuse a text or a list with a non-string without calling it (`native-tools.test.ts`, "a positional that takes several values reaches the command whole", "refuses a list argument that is not a list of strings…").
- A first read that fails when the request is built MUST start with no tool, and the next read MUST be used normally (`native-tools.test.ts`, "starts the request with no tool when the first read fails…").
- In `runtime-request-builder.crash-recovery.test.ts`, hold the query and key constant. Check MCP discovery and calls before and after renewal following a stored revocation, at the expiry of a relay without renewal, after row deletion, after a stored grant reduction and on a local stop. Require zero further host reads and executions. Exercise the real handler with a responding app hook and require no second hook invocation after revocation.
- In CI replace registry resolution with the local snapshot for `b11-native-registry`, `b11-native-expiry`, `b11-native-missing` and `b11-native-hook`. Remove the capability comparison for `b11-native-grants` and the local stop check for `b10-native-revoked`. Require the intended assertion to fail for each mutant and pass after restoration.
- An `apps_run` call parked in an await while the next turn rewrites the record MUST still run with the caller's context id, actor, capabilities and origin (`native-tools.test.ts`, "apps_run parked in an await…").
- A native call that throws MUST answer the closed sentence without the error's text in Codex (`codexDynamicToolErrorResult`) and in Claude's `ravi` server, and a timed-out call MUST say it may have run (`native-tools.test.ts`, "a native call that throws gets the same closed sentence…").
- A held Codex turn without the shell permission, or without a readable context, MUST NOT take a command out of the sandbox; one with `use:tool:Bash` may (`native-tools.test.ts`, "refuses the escalation…").
- A forked Codex thread MUST record a signature no list matches (`native-tools.test.ts`, "records no list for a forked thread…").
- `guardNativeToolCalls` MUST refuse a tool outside the current list, and MUST refuse a name it ran in an earlier turn once the list no longer has it.
- The Claude `ravi` server MUST list the turn's tools, run a listed one and refuse one that left the list.
- The `ravi` server MUST be attached to a query only when the turn lists a tool.
- The `ravi` server's limit MUST be strictly above every host tool limit, `apps_run` included; a call the host timed out MUST answer that it may have run and must be checked before a retry, and any other error MUST keep the closed answer without its message (`native-tools.test.ts`, "gives Claude Code a server limit strictly above every host tool limit", "answers a call the host timed out…", "keeps the closed answer…").
- Codex MUST open a thread with `dynamicTools: null` when the turn has no tool, and two lists with the same names MUST have the same signature.
- Claude and Codex MUST declare `dynamicTools: { mode: "host", set: "native" }`.
- A held contact turn without shell and with the right permissions MUST send a file (`media_send`, a readable file of the session workspace, `execute: true`, to the turn's chat) and publish a Page (`pages_ship`, with a title and a body) through the native tool in Claude (the `ravi` server) and in Codex (the thread's list and the turn's handler), running the real commands with only the delivery and the Console simulated: one delivery of that file to that chat, one publish with that title and content. A send without `execute` MUST deliver nothing and a ship without a title MUST be refused before any upload. A tool it was not granted MUST be refused (`native-tools.test.ts`).
- A turn marked `RAVI_TURN_NO_SHELL` MUST get `Bash` in Claude's `disallowedTools` and `features.shell_tool` / `features.unified_exec` off in Codex; a turn with the shell MUST get neither (`native-tools.test.ts`).
- The daemon MUST mark a stranger and a chat-grant contact without shell, and MUST NOT mark the owner's next turn or a contact with `use:tool:Bash` (`runtime-request-context.test.ts`).
- A person without shell MUST have no shell exception in the Bash decision or the tool gate, trusted app and literal `ravi` CLI call included (`restricted-turn.test.ts`).
- `apps run` MUST look an app up only in the tool context's `turnCwd`, never in a `cwd` a gateway caller declared, also when `tools invoke` re-stamps it as transport "tool" (`router.test.ts`, "a gateway call never discovers apps under the cwd its caller declares; only the turn's host workspace does").
- A hook-changed native input that fails the list check, is not an object or names a tool with no listed schema MUST be refused before the command runs (`native-tools.test.ts`, "args an app hook replaces pass the same list check again…", "the check of a hook-changed input refuses what it cannot check…").
- A tool call MUST get back what a CLI app printed, with or without `--json` (`router.test.ts`, "a tool call gets back what a CLI operation printed…").
- A held human-bridge turn's `apps_run` MUST get no trusted-app exception (`restricted-turn.test.ts`, "a held human-bridge turn's native apps_run gets no trusted-app exception…").
