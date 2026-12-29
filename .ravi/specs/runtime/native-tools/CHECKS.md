# Ravi Native Tools Checks

## Automated Checks

```bash
bun test src/runtime/native-tools.test.ts src/runtime/provider-contract.test.ts src/mcp/names.test.ts
bun test src/runtime/codex-provider.test.ts src/runtime/claude-provider.test.ts src/runtime/runtime-request-context.test.ts src/apps/restricted-turn.test.ts
```

## Assertions

- `filterNativeDynamicTools` MUST keep only the set, in the set's order; Claude and Codex MUST NOT be shown a tool outside the set, whatever the caller lists.
- A full-access turn MUST list only tools of the set, while `listDynamicTools` lists more.
- A turn with `use:tool:media_send` MUST list `media_send` (`media` is an open group); `execute:group:media` without the tool permission, or nothing, MUST list none.
- `guardNativeToolCalls` MUST refuse a tool outside the current list, and MUST refuse a name it ran in an earlier turn once the list no longer has it.
- The Claude `ravi` server MUST list the turn's tools, run a listed one and refuse one that left the list.
- The `ravi` server MUST be attached to a query only when the turn lists a tool.
- The `ravi` server's limit MUST be strictly above every host tool limit, `apps_run` included; a call the host timed out MUST answer that it may have run and must be checked before a retry, and any other error MUST keep the closed answer without its message (`native-tools.test.ts`, "gives Claude Code a server limit strictly above every host tool limit", "answers a call the host timed out…", "keeps the closed answer…").
- Codex MUST open a thread with `dynamicTools: null` when the turn has no tool, and two lists with the same names MUST have the same signature.
- Claude and Codex MUST declare `dynamicTools: { mode: "host", set: "native" }`.
- A held contact turn without shell and with the right permissions MUST send a file (`media_send`) and publish a Page (`pages_ship`) through the native tool in Claude (the `ravi` server) and in Codex (the thread's list and the turn's handler); a tool it was not granted MUST be refused (`native-tools.test.ts`).
- A turn marked `RAVI_TURN_NO_SHELL` MUST get `Bash` in Claude's `disallowedTools` and `features.shell_tool` / `features.unified_exec` off in Codex; a turn with the shell MUST get neither (`native-tools.test.ts`).
- The daemon MUST mark a stranger and a chat-grant contact without shell, and MUST NOT mark the owner's next turn or a contact with `use:tool:Bash` (`runtime-request-context.test.ts`).
- A person without shell MUST have no shell exception in the Bash decision or the tool gate, trusted app and literal `ravi` CLI call included (`restricted-turn.test.ts`).
