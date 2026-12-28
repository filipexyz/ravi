# Ravi Native Tools Checks

## Automated Checks

```bash
bun test src/runtime/native-tools.test.ts src/runtime/provider-contract.test.ts src/mcp/names.test.ts
bun test src/runtime/codex-provider.test.ts src/runtime/claude-provider.test.ts src/runtime/runtime-request-context.test.ts src/apps/restricted-turn.test.ts
```

## Assertions

- `filterNativeDynamicTools` keeps only the set, in the set's order.
- A full-access turn lists only tools of the set; `listDynamicTools` lists more.
- A turn with `use:tool:media_send` and `execute:group:media` lists `media_send`; without the group, or without anything, it lists none.
- `guardNativeToolCalls` refuses a tool outside the current list, and refuses a name it ran in an earlier turn once the list no longer has it.
- The Claude `ravi` server lists the turn's tools, runs a listed one and refuses one that left the list.
- The `ravi` server is attached to a query only when the turn lists a tool.
- Codex opens a thread with `dynamicTools: null` when the turn has no tool, and two lists with the same names have the same signature.
- Claude and Codex declare `dynamicTools: { mode: "host", set: "native" }`.
- A held contact turn without shell and with the right permissions sends a file (`media_send`) and publishes a Page (`pages_ship`) through the native tool, in Claude (the `ravi` server) and in Codex (the thread's list and the turn's handler); a tool it was not granted is refused (`native-tools.test.ts`).
- A turn marked `RAVI_TURN_NO_SHELL` gets `Bash` in Claude's `disallowedTools` and `features.shell_tool` / `features.unified_exec` off in Codex; a turn with the shell gets neither (`native-tools.test.ts`).
- The daemon marks a stranger and a chat-grant contact without shell, and does not mark the owner's next turn or a contact with `use:tool:Bash` (`runtime-request-context.test.ts`).
- A person without shell has no shell exception in the Bash decision or the tool gate, trusted app and literal `ravi` CLI call included (`restricted-turn.test.ts`).
