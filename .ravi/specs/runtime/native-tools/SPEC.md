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

A turn without shell can still send a file, publish a Page or run an app when the person it answers may do so. Claude and Codex get a short, fixed set of Ravi commands as their own tools. Each turn sees only the tools its tool permission and the command's scope allow; what the command itself asks (its action permission, its arguments, the file it reads) is checked when the tool is called, and a call that fails there is refused with the reason.

Source of the rule: the operator, Slack DM, 28/12/2026 12:20:28Z: "liberando as ferramentas do ravi nativamente? … ferramentas do ravi não devem nem aparecer na lista de ferramentas se não tiver a permissão".

## Rules

- The set is `RAVI_NATIVE_TOOL_NAMES`: `media_send`, `pages_ship`, `apps_run`. The rest of the CLI registry (about a thousand commands) MUST NOT be advertised to Claude or Codex.
- A provider that advertises the set declares `dynamicTools: { mode: "host", set: "native" }`. Pi keeps `set: "all"` (the default).
- The list of a turn is `hostServices.listNativeDynamicTools()`: the tools of the set that pass `canAdvertiseRuntimeDynamicTool` (the tool permission `use:tool:<name>` and the command's scope) on the turn's context record, which the host refreshes in place before each turn. A tool without them MUST NOT be listed. The list does not ask the command's own access (for example `mutate:media:send`) or its arguments: those are checked at call time, and a listed tool can still refuse a call with the reason.
- A positional that takes several values (`variadic`: `args` of `pages_ship` and `apps_run`) is listed as a list of strings (`nativeToolSpec`), so each value reaches the command whole. A call whose list argument is not a list of strings is refused before the host (`nativeToolArgumentsRefusal`); a text is never split. The shared catalog (`listDynamicTools`, SDK, OpenAPI) keeps its form.
- Before native discovery or admission, resolve the turn's key through the runtime registry without touching its usage time. A locally stopped turn, an unresolved key (including revocation or expiry), a different context id or a changed capability snapshot MUST yield no tools and refuse new calls before host listing, app hooks or execution. This applies before lease renewal and to relays without renewal. Calls already admitted retain their original snapshot.
- The provider MUST read the list again for every turn (`RuntimeStartRequest.listDynamicTools`); `dynamicTools` is only the first turn's list.
- Every call runs through `guardNativeToolCalls`: a tool outside the current turn's list is refused with a sentence the model can read, before the host. A listed tool runs through `hostServices.executeDynamicTool`, which authorizes it again with the turn's authority (app hooks, permission, skill gate, and the tool's own time limit: 60 s, 120 s for `apps_run`, in `src/runtime/dynamic-tool-timeout.ts`). The CLI path of `apps run` waits up to 600 s (`APPS_RUN_REMOTE_TIMEOUT_MS`); the native `apps_run` answers at 120 s that the operation may have run, and the app keeps running. A held turn's `apps_run` runs only an app the operator trusted for restricted turns (`heldTurnAppRunDenial`, spec `apps/manifest`). The handler looks the app up in the session workspace the host recorded for the turn (`toolContext.turnCwd`), the one that check read; a `cwd` a caller declares (the gateway's `x-ravi-cwd`, `tools invoke` included) never chooses where apps are looked up. A human-bridge turn gets no trusted-app exception. A tool call returns what a CLI app printed as its text, `--json` or not.
- The `ravi` server of a Claude query declares a per-call limit strictly above the largest host tool limit (`raviNativeMcpRuntimeTimeoutMs()`: `DYNAMIC_TOOL_MAX_TIMEOUT_MS` plus a 30 s margin), a nominal margin of 30 s counted from the start of the host's handler; the time a call spends before the handler (app hooks, authorization, skill gate) is not inside that margin. A call the host timed out (`DynamicToolTimeoutError`) answers that the tool took longer than its limit, was not cancelled and may have run, and that its effect must be checked before calling it again. Any other error keeps the closed answer, `<tool> failed inside Ravi, so it was not completed.`, without the error's message.
- An input an app hook changed runs only if it passes the same list check (`hookChangedNativeArgumentsReason`); one that fails it, is not an object or names a tool with no listed schema is refused (`app_hook_changed_input_denied`).
- A call keeps the authority of the turn that made it: `executeDynamicTool` copies the turn's record and tool context when the call starts (`snapshotDynamicToolCallOptions`), and every check and the handler read that copy. The next turn rewrites the live record in place; a call still running then (a host timeout does not cancel it) does not see it.
- A native call that throws gets the same sentence in Claude and Codex (`nativeToolErrorText`): a host timeout may have run; any other error is closed and never carries the error's own text.
- Claude: the tools are an in-process MCP server named `ravi`, attached to a query only when the turn lists at least one tool. `tools/list` and `tools/call` read the turn's list on every request. `ravi` is a host server name (`HOST_MCP_SERVER_NAMES`): the tool gate treats `mcp__ravi__*` as a host server, because the authorization happens at call time.
- Codex: the tools go in `dynamicTools` of `thread/start` and `thread/resume` (null when the turn has none). Codex keeps the tools a thread was opened with, so a turn whose list differs from the open thread's respawns the app-server and reopens the thread with its own list before `turn/start`. `thread/fork` declares no list, so a forked thread records no list signature (`CODEX_FORKED_THREAD_TOOLS_SIGNATURE` matches none) and the next turn reopens it with its own list.
- A list that cannot be read advertises no tool and refuses every call. That holds for the first read too, when the request is built (`readInitialNativeDynamicTools`): the turn starts with no tool and the next read is used normally.
- A turn without shell does not see the shell. The daemon marks a confined turn whose `confinedShellDenial`, read on the turn's context record (`contextCan`), refuses the shell with `RAVI_TURN_NO_SHELL` (managed per turn, cleared for the next one). Claude adds `Bash` to `disallowedTools`; Codex switches `features.shell_tool` and `features.unified_exec` off. There is no shell exception for that turn (no literal `ravi` call, no trusted app call): Ravi is reached through the native tools only. The mark reads the turn's record; the Bash hook reads the agent's live ceiling for a delegated turn (`canWithBashContext`), so the two can differ until the next turn, in either direction: the shell can stay hidden where the hook would now allow it, or stay shown where the hook now refuses it. Showing is not executing: each Bash call still goes through the hook, which reads the live ceiling and refuses it.

## Not Part Of This Contract

- Which turns have shell. That is the shell guard's rule (`confinedShellDenial`: `use:tool:Bash` or break-glass, spec `permissions/agent-identity`); this contract only hides the shell where that rule refuses it.
- File confinement. `media_send` and `pages_ship` already read files with the authority of the caller (a held person reads only the session workspace).
