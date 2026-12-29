---
id: runtime/native-tools
title: "Ravi Native Tools In Claude And Codex"
kind: capability
domain: runtime
capability: native-tools
tags:
  - runtime
  - tools
  - permissions
  - claude
  - codex
applies_to:
  - src/runtime/native-tools.ts
  - src/runtime/host-services.ts
  - src/runtime/runtime-request-builder.ts
  - src/runtime/claude-provider.ts
  - src/runtime/codex-provider.ts
  - src/runtime/runtime-host-attachments.ts
  - src/runtime/host-mcp-server-names.ts
  - src/runtime/runtime-request-context.ts
  - src/bash/hook.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Ravi Native Tools In Claude And Codex

## Intent

A turn without shell can still send a file, publish a Page or run an app when the person it answers may do so. Claude and Codex get a short, fixed set of Ravi commands as their own tools, and each turn sees only the tools its own authority may use.

Source of the rule: the operator, Slack DM, 28/12/2026 12:20:28Z: "liberando as ferramentas do ravi nativamente? … ferramentas do ravi não devem nem aparecer na lista de ferramentas se não tiver a permissão".

## Rules

- The set is `RAVI_NATIVE_TOOL_NAMES`: `media_send`, `pages_ship`, `apps_run`. The rest of the CLI registry (about a thousand commands) MUST NOT be advertised to Claude or Codex.
- A provider that advertises the set declares `dynamicTools: { mode: "host", set: "native" }`. Pi keeps `set: "all"` (the default).
- The list of a turn is `hostServices.listNativeDynamicTools()`: the tools of the set that pass `canAdvertiseRuntimeDynamicTool` on the turn's context record, which the host refreshes in place before each turn. A tool the turn may not use MUST NOT be listed.
- The provider MUST read the list again for every turn (`RuntimeStartRequest.listDynamicTools`); `dynamicTools` is only the first turn's list.
- Every call runs through `guardNativeToolCalls`: a tool outside the current turn's list is refused with a sentence the model can read, before the host. A listed tool runs through `hostServices.executeDynamicTool`, which authorizes it again with the turn's authority (app hooks, permission, skill gate, and the tool's own time limit: 60 s, 120 s for `apps_run`, in `src/runtime/dynamic-tool-timeout.ts`).
- The `ravi` server of a Claude query declares a per-call limit strictly above the largest host tool limit (`raviNativeMcpRuntimeTimeoutMs()`: `DYNAMIC_TOOL_MAX_TIMEOUT_MS` plus a 30 s margin), so the host's timeout answers before Claude Code's. A call the host timed out (`DynamicToolTimeoutError`) answers that the tool took longer than its limit, was not cancelled and may have run, and that its effect must be checked before calling it again. Any other error keeps the closed answer, `<tool> failed inside Ravi, so it was not completed.`, without the error's message.
- Claude: the tools are an in-process MCP server named `ravi`, attached to a query only when the turn lists at least one tool. `tools/list` and `tools/call` read the turn's list on every request. `ravi` is a host server name (`HOST_MCP_SERVER_NAMES`): the tool gate treats `mcp__ravi__*` as a host server, because the authorization happens at call time.
- Codex: the tools go in `dynamicTools` of `thread/start` and `thread/resume` (null when the turn has none). Codex keeps the tools a thread was opened with, so a turn whose list differs from the open thread's respawns the app-server and reopens the thread with its own list before `turn/start`.
- A list that cannot be read advertises no tool and refuses every call.
- A turn without shell does not see the shell. The daemon marks a confined turn whose `confinedShellDenial` refuses the shell with `RAVI_TURN_NO_SHELL` (managed per turn, cleared for the next one). Claude adds `Bash` to `disallowedTools`; Codex switches `features.shell_tool` and `features.unified_exec` off. There is no shell exception for that turn (no literal `ravi` call, no trusted app call): Ravi is reached through the native tools only.

## Not Part Of This Contract

- Which turns have shell. That is the shell guard's rule (`confinedShellDenial`: `use:tool:Bash` or break-glass, spec `permissions/agent-identity`); this contract only hides the shell where that rule refuses it.
- File confinement. `media_send` and `pages_ship` already read files with the authority of the caller (a held person reads only the session workspace).
