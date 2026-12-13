import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as appHooks from "../apps/hooks/tool-before.js";
import { createBashPermissionHook } from "../bash/hook.js";
import { runWithContext } from "../cli/context.js";
import { ContextCommands } from "../cli/commands/context.js";
import { readPendingGhFollows } from "../hooks/gh-follow-pending.js";
import { resolvePendingPrNumber, runGhFollowMaintenance } from "../hooks/gh-follow-sweep.js";
import { ensureGhWatchFollow } from "../hooks/gh-watch.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbListTriggers } from "../triggers/triggers-db.js";
import { createCodexRuntimeStartRequest } from "./codex-provider.js";
import { createGhCreationObserver } from "./gh-creation-result.js";
import { authorizeGrokAcpPermission, createGrokRuntimeStartRequest } from "./grok-provider.js";
import { createPiRuntimeProvider, type PiRpcEvent, type PiRpcTransport } from "./pi-provider.js";
import { createRuntimeHostServices } from "./host-services.js";
import {
  createPiApprovalHandler,
  createPiPermissionHooksReadyEvent,
  parsePiPermissionUiDecisionValue,
  PI_PERMISSION_UI_TITLE,
  resolvePiExtensionUiResponse,
} from "./pi-tool-permissions.js";

let root: string | null = null;
const command = "gh pr create -R o/r --head topic --fill";
const sessionKey = "publisher-key";
const url = "https://github.com/o/r/pull/73";
beforeEach(async () => {
  root = await createIsolatedRaviState("ravi-gh-call-");
  getOrCreateSession(sessionKey, "main", root, { name: "publisher" });
});
afterEach(async () => {
  await cleanupIsolatedRaviState(root);
  root = null;
});

function fixture(chatId: string) {
  const context = {
    contextId: "fixture",
    contextKey: "fixture",
    kind: "agent-runtime",
    agentId: "main",
    sessionName: "publisher",
    sessionKey,
    createdAt: Date.now(),
    source: { channel: "test", accountId: "test", chatId },
    capabilities: [
      { permission: "use", objectType: "tool", objectId: "Bash" },
      { permission: "execute", objectType: "executable", objectId: "gh" },
    ],
  };
  const host = createRuntimeHostServices({
    agentId: "main",
    context,
    sessionName: "publisher",
    toolContext: {},
    cwd: root!,
  });
  return { context, host };
}
const start = (id: string) => ({ type: "tool.started", toolUse: { name: "Bash", id, input: { command } } }) as const;
const end = (id: string, isError = false) =>
  ({ type: "tool.completed", toolUseId: id, content: url, isError }) as const;

async function verifyFollow() {
  const result = await runGhFollowMaintenance({
    resolvePrNumber: (entry) =>
      resolvePendingPrNumber(entry, async () =>
        JSON.stringify({
          number: 73,
          url,
          state: "OPEN",
          headRefName: "topic",
          headRepositoryOwner: { login: "o" },
          headRepository: { name: "r" },
        }),
      ),
    ensureFollow: (input) => ensureGhWatchFollow(input, { localOnly: true, emitTriggersRefresh: async () => {} }),
    listPrStates: () => new Map([[73, "OPEN"]]),
    emitTriggersRefresh: async () => {},
  });
  expect(result.pendingResolved).toBe(1);
  expect(dbListTriggers()).toMatchObject([
    { name: "gh-follow:o/r#73", replySession: "publisher", replySource: { chatId: "second" } },
  ]);
  expect(readPendingGhFollows()).toEqual([]);
}

for (const adapter of ["Pi", "Codex item", "Codex itemId", "Grok", "Bash"] as const) {
  describe(adapter + " creation authorization", () => {
    const authorize = async (id: string | undefined, chatId: string) => {
      const { host, context } = fixture(chatId);
      if (adapter === "Pi") {
        const result = await resolvePiExtensionUiResponse(
          {
            type: "extension_ui_request",
            method: "confirm",
            title: PI_PERMISSION_UI_TITLE,
            id: "ui-request",
            message: JSON.stringify({ toolName: "bash", toolCallId: id, input: { command } }),
          },
          {
            canUseTool: async (_name, _input, opts) => {
              expect(opts?.callId).toBe(id);
              return { behavior: "allow" };
            },
            approveRuntimeRequest: createPiApprovalHandler(host),
          },
        );
        expect(result?.confirmed).toBe(true);
      } else if (adapter === "Grok") {
        const result = await authorizeGrokAcpPermission(
          {
            id: "permission",
            toolCall: { toolCallId: id, toolName: "run_terminal_cmd", rawInput: { command } },
            options: [{ optionId: "once", kind: "allow_once" }],
          },
          {
            canUseTool: async () => ({ behavior: "allow" }),
            approveRuntimeRequest: createGrokRuntimeStartRequest(host).approveRuntimeRequest,
          },
        );
        expect(result).toMatchObject({ optionId: "once" });
      } else if (adapter === "Bash") {
        const hook = createBashPermissionHook({ getAgentId: () => context.agentId });
        const decision = await runWithContext({ context, source: context.source }, () =>
          hook.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }, id ?? null, {
            signal: new AbortController().signal,
          }),
        );
        expect(decision).toEqual({});
      } else {
        const item = { type: "commandExecution", command, id };
        const result = await createCodexRuntimeStartRequest(host).approveRuntimeRequest!({
          kind: "command_execution",
          method: "item/commandExecution/requestApproval",
          toolName: "Bash",
          input: { command },
          rawRequest: adapter === "Codex item" ? { item } : { command, itemId: id },
        });
        expect(result.approved).toBe(true);
      }
    };
    it("confirms only the retry for the second reply source", async () => {
      const observe = createGhCreationObserver(sessionKey);
      await authorize("a", "first");
      observe(start("a"));
      observe(end("a", true));
      observe(start("b"));
      await authorize("b", "second");
      const before = readPendingGhFollows();
      expect(before).toMatchObject([{ target: { kind: "create", toolUseId: "b" } }]);
      observe(end("a"));
      expect(readPendingGhFollows()).toEqual(before);
      observe(end("b"));
      await verifyFollow();
    });
    it("never treats the approval request ID as a missing invocation ID", async () => {
      await authorize(undefined, "second");
      const before = readPendingGhFollows();
      expect(before).toHaveLength(1);
      expect(before[0]?.target).not.toHaveProperty("toolUseId");
      const observe = createGhCreationObserver(sessionKey);
      observe(start("ui-request"));
      observe(end("ui-request"));
      expect(readPendingGhFollows()).toEqual(before);
    });
  });
}

it("keeps one revision across CLI hook and app-server approval around start", async () => {
  const { context, host } = fixture("second");
  await runWithContext({ context, suppressCliOutput: true }, () =>
    new ContextCommands().codexBashHook(
      false,
      JSON.stringify({ tool_name: "Bash", tool_use_id: "b", tool_input: { command } }),
    ),
  );
  const before = readPendingGhFollows();
  expect(before).toMatchObject([{ target: { toolUseId: "b" } }]);
  const observe = createGhCreationObserver(sessionKey);
  observe(start("b"));
  const result = await createCodexRuntimeStartRequest(host).approveRuntimeRequest!({
    kind: "command_execution",
    method: "item/commandExecution/requestApproval",
    rawRequest: { itemId: "b" },
    input: { command },
  });
  expect(result.approved).toBe(true);
  expect(readPendingGhFollows()).toEqual(before);
  observe(end("b"));
  await verifyFollow();
});

it("tracks the approved Pi rewrite after the original tool start", async () => {
  const { host } = fixture("second");
  const original = "gh pr create --fill";
  const enabled = spyOn(appHooks, "appToolBeforeHooksOn").mockReturnValue(true);
  const rewrite = spyOn(appHooks, "runAppToolBeforeChain").mockResolvedValue({
    kind: "continue",
    modifiedBy: ["fixture"],
    input: { command },
  });
  try {
    const observe = createGhCreationObserver(sessionKey);
    let started = false;
    let revision: string | undefined;
    let approved = false;
    let editSeen = false;
    const transport: PiRpcTransport = {
      start() {},
      async close() {},
      async send(request) {
        return { type: "response", command: request.type, success: true, data: {} };
      },
      async writeMessage(response) {
        expect(editSeen).toBe(true);
        expect(response.id).toBe("dialog");
        const decision = parsePiPermissionUiDecisionValue(response.value);
        expect(decision.allowed).toBe(true);
        expect(decision.command).toContain(command);
        expect(readPendingGhFollows()[0]?.revision).toBe(revision);
        approved = true;
      },
      events: (async function* () {
        yield createPiPermissionHooksReadyEvent("ready") as PiRpcEvent;
        const call = { toolName: "bash", toolCallId: "b" };
        yield { type: "tool_execution_start", ...call, args: { command: original } };
        yield {
          type: "extension_ui_request",
          id: "dialog",
          method: "input",
          title: PI_PERMISSION_UI_TITLE,
          placeholder: JSON.stringify({ version: 1, ...call, input: { command: original } }),
        };
        yield {
          type: "tool_execution_end",
          ...call,
          isError: false,
          result: { content: [{ type: "text", text: url }] },
        };
        yield {
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
        };
      })(),
    };
    const session = createPiRuntimeProvider({ transport }).startSession({
      prompt: (async function* () {
        yield {
          type: "user" as const,
          message: { role: "user" as const, content: "create" },
          session_id: "fixture",
          parent_tool_use_id: null,
        };
      })(),
      model: "openai/gpt-5.5",
      cwd: root!,
      abortController: new AbortController(),
      systemPromptAppend: "",
      canUseTool: async (toolName, input, options) => {
        expect(started).toBe(true);
        const result = await host.authorizeToolUse({ toolName, input, ...options });
        expect(result.approved).toBe(true);
        const before = readPendingGhFollows();
        expect(before).toMatchObject([{ target: { toolUseId: "b" } }]);
        revision = before[0]?.revision;
        expect(revision).toBeTruthy();
        return { behavior: "allow", updatedInput: result.updatedInput };
      },
      approveRuntimeRequest: createPiApprovalHandler(host),
    });
    for await (const event of session.events) {
      if (event.type === "tool.started") {
        expect(event.toolUse).toMatchObject({ id: "b", input: { command: original } });
        started = true;
      }
      if (event.type === "tool.command_rewritten") {
        expect(event).toMatchObject({ toolUseId: "b", originalCommand: original, command });
        expect(editSeen).toBe(false);
        editSeen = true;
      }
      if (event.type === "tool.completed") {
        expect(approved).toBe(true);
        expect(event.toolUseId).toBe("b");
      }
      observe(event);
    }
    expect(approved).toBe(true);
    expect(readPendingGhFollows()).toMatchObject([{ target: { toolUseId: "b", number: 73 } }]);
    await verifyFollow();
  } finally {
    rewrite.mockRestore();
    enabled.mockRestore();
  }
});

it("carries the app-server execution item through approval, output and persisted follow", async () => {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { createCodexRuntimeProvider } = await import("./codex-provider.js");
  const server = join(root!, "app-server.mjs");
  // Simulate just the transport. The RPC request and execution have different IDs.
  writeFileSync(
    server,
    `#!/usr/bin/env node
import {createInterface} from "node:readline";
const send = message => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...message})+"\\n");
const thread={id:"thread"},turn={id:"turn",status:"inProgress"};
const item={type:"commandExecution",id:"execution",status:"inProgress",command:${JSON.stringify("/bin/zsh -lc '" + command + "'")}};
createInterface({input:process.stdin}).on("line", line=>{
  const msg=JSON.parse(line);
  if(msg.id==="rpc-approval"){
    const ok=msg.result?.decision?.startsWith("accept");
    send({method:"item/completed",params:{threadId:thread.id,turnId:turn.id,item:{...item,status:ok?"completed":"failed",exitCode:ok?0:1,aggregatedOutput:${JSON.stringify(url)}}}});
    send({method:"turn/completed",params:{threadId:thread.id,turn:{...turn,status:"completed"}}});
  }else if(msg.id!=null && msg.method){
    const result=msg.method==="thread/start"?{thread,model:"gpt-5",modelProvider:"openai"}:{data:[],nextCursor:null};
    send({id:msg.id,result});
    if(msg.method==="turn/start"){
      send({method:"thread/started",params:{thread}});
      send({method:"turn/started",params:{threadId:thread.id,turn}});
      const params={threadId:thread.id,turnId:turn.id,item};
      send({method:"item/started",params});
      send({id:"rpc-approval",method:"item/commandExecution/requestApproval",params:{...params,command:${JSON.stringify(command)}}});
    }
  }
});
`,
    { mode: 0o755 },
  );
  const { host } = fixture("second");
  const session = createCodexRuntimeProvider({ command: server, defaultModel: "gpt-5" }).startSession({
    prompt: (async function* () {
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "fixture" },
        session_id: "",
        parent_tool_use_id: null,
      };
    })(),
    model: "gpt-5",
    cwd: root!,
    abortController: new AbortController(),
    systemPromptAppend: "",
    env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio" },
    ...createCodexRuntimeStartRequest(host),
  });
  const observe = createGhCreationObserver(sessionKey);
  const ids = [];
  for await (const event of session.events) {
    if (event.type === "tool.started") ids.push(event.toolUse.id);
    if (event.type === "tool.completed") {
      expect(event.isError).toBe(false);
      ids.push(event.toolUseId);
    }
    observe(event);
  }
  expect(ids).toEqual(["execution", "execution"]);
  expect(readPendingGhFollows()).toMatchObject([{ target: { kind: "create", toolUseId: "execution", number: 73 } }]);
  await verifyFollow();
}, 20000);

it("does not guess when approval and execution identify different items", async () => {
  const { host } = fixture("second");
  await createCodexRuntimeStartRequest(host).approveRuntimeRequest!({
    kind: "command_execution",
    method: "item/commandExecution/requestApproval",
    input: { command },
    rawRequest: { itemId: "one", item: { id: "two" } },
  });
  const queued = readPendingGhFollows();
  expect(queued).toHaveLength(1);
  const observe = createGhCreationObserver(sessionKey);
  for (const id of ["one", "two"]) {
    observe(start(id));
    observe(end(id));
  }
  expect(readPendingGhFollows()).toEqual(queued);
});
