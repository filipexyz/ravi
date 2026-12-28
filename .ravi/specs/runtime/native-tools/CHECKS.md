# Ravi Native Tools Checks

## Automated Checks

```bash
bun test src/runtime/native-tools.test.ts src/runtime/provider-contract.test.ts src/mcp/names.test.ts
bun test src/runtime/codex-provider.test.ts src/runtime/claude-provider.test.ts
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
