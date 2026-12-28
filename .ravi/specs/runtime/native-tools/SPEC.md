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
owners:
  - ravi-dev
status: draft
normative: true
---

# Ravi Native Tools In Claude And Codex

## Intent

A turn without shell can still send a file, publish a Page, send a sticker or run an app when the person it answers may do so. Claude and Codex get a short, fixed set of Ravi commands as their own tools, and each turn sees only the tools its own authority may use.

Source of the rule: the operator, Slack DM, 28/12/2026 12:20:28Z: "liberando as ferramentas do ravi nativamente? … ferramentas do ravi não devem nem aparecer na lista de ferramentas se não tiver a permissão".

## Rules

- The set is `RAVI_NATIVE_TOOL_NAMES`: `media_send`, `pages_ship`, `stickers_send`, `apps_run`. The rest of the CLI registry (about a thousand commands) MUST NOT be advertised to Claude or Codex.
- A provider that advertises the set declares `dynamicTools: { mode: "host", set: "native" }`. Pi keeps `set: "all"` (the default).
- The list of a turn is `hostServices.listNativeDynamicTools()`: the tools of the set that pass `canAdvertiseRuntimeDynamicTool` on the turn's context record, which the host refreshes in place before each turn. A tool the turn may not use MUST NOT be listed.
- The provider MUST read the list again for every turn (`RuntimeStartRequest.listDynamicTools`); `dynamicTools` is only the first turn's list.
- Every call runs through `guardNativeToolCalls`: a tool outside the current turn's list is refused with a sentence the model can read, before the host. A listed tool runs through `hostServices.executeDynamicTool`, which authorizes it again with the turn's authority (app hooks, permission, skill gate, 60 s timeout).
- Claude: the tools are an in-process MCP server named `ravi`, attached to a query only when the turn lists at least one tool. `tools/list` and `tools/call` read the turn's list on every request. `ravi` is a host server name (`HOST_MCP_SERVER_NAMES`): the tool gate treats `mcp__ravi__*` as a host server, because the authorization happens at call time.
- Codex: the tools go in `dynamicTools` of `thread/start` and `thread/resume` (null when the turn has none). Codex keeps the tools a thread was opened with, so a turn whose list differs from the open thread's respawns the app-server and reopens the thread with its own list before `turn/start`.
- A list that cannot be read advertises no tool and refuses every call.

## Not Part Of This Contract

- Which turns have shell. That is the shell guard's rule (`use:tool:Bash` and the requester's authority), not this one.
- File confinement. `media_send` and `pages_ship` already read files with the authority of the caller (a held person reads only the session workspace).
