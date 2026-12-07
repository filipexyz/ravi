import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizeGrokAcpPermission } from "../runtime/grok-provider.js";
import { confinedToolDenial, fileToolKind } from "./provider-config-paths.js";

let base: string;
let workspace: string;
let outside: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "confined-tool-")));
  workspace = join(base, "ws");
  outside = join(base, "operator");
  mkdirSync(workspace);
  mkdirSync(outside);
  writeFileSync(join(workspace, "notes.txt"), "ok\n");
  writeFileSync(join(outside, "secret.env"), "S=1\n");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const held = (toolName: string, toolInput: Record<string, unknown>, breakGlass = false) =>
  confinedToolDenial({
    can: (permission, objectType) => breakGlass && (permission === "admin" || objectType === "executable"),
    agentId: "probe",
    toolName,
    toolInput,
    cwd: workspace,
    sessionKey: "agent:probe:dm:c",
  });

/** Every provider's own names for its file-reading tools, with the input shape it sends. */
const READ_TOOLS_BY_PROVIDER: Record<string, Array<[string, (path: string) => Record<string, unknown>]>> = {
  claude: [
    ["Read", (path) => ({ file_path: path })],
    ["Grep", (path) => ({ pattern: "S", path })],
    ["Glob", (path) => ({ pattern: "*.env", path })],
    ["LSP", (path) => ({ filePath: path })],
  ],
  codex: [["view_image", (path) => ({ path })]],
  pi: [
    ["read", (path) => ({ path })],
    ["ls", (path) => ({ path })],
    ["find", (path) => ({ path, pattern: "*" })],
    ["grep", (path) => ({ path, pattern: "S" })],
  ],
  grok: [
    ["ReadFile", (path) => ({ target_file: path })],
    ["ListDir", (path) => ({ target_directory: path })],
    ["read_file", (path) => ({ path })],
    ["list_directory", (path) => ({ path })],
  ],
};

describe("a confined person's file tools, by provider", () => {
  for (const [provider, tools] of Object.entries(READ_TOOLS_BY_PROVIDER)) {
    for (const [tool, shape] of tools) {
      test(`${provider} ${tool}: outside refused, workspace allowed`, () => {
        expect(fileToolKind(tool)).toBe("read");
        expect(held(tool, shape(join(outside, "secret.env")))).toBeString();
        expect(held(tool, shape(outside))).toBeString();
        expect(held(tool, shape(join(workspace, "notes.txt")))).toBeUndefined();
      });
    }
  }

  test("write tools of every provider are known as writes", () => {
    for (const tool of [
      "Write",
      "Edit",
      "MultiEdit",
      "apply_patch",
      "write",
      "edit",
      "WriteFile",
      "EditFile",
      "str_replace_editor",
    ]) {
      expect(fileToolKind(tool)).toBe("write");
    }
  });

  test("a tool no provider table lists is refused for a confined person", () => {
    expect(held("mystery_tool", { path: join(workspace, "notes.txt") })).toBeString();
    expect(held("ReadMcpResourceTool", {})).toBeString();
  });

  test("shell, MCP and tools that touch no file are decided elsewhere", () => {
    for (const tool of [
      "Bash",
      "shell",
      "exec_command",
      "mcp__x__y",
      "WebSearch",
      "web_search",
      "TodoWrite",
      "update_plan",
    ]) {
      expect(held(tool, {})).toBeUndefined();
    }
  });

  test("a read with no session workspace is refused, not checked against the daemon's directory", () => {
    const denial = confinedToolDenial({
      can: () => false,
      agentId: "probe",
      toolName: "Read",
      toolInput: { file_path: "notes.txt" },
      cwd: undefined,
      sessionKey: "agent:probe:dm:c",
    });
    expect(denial).toBeString();
  });

  test("break-glass lifts it", () => {
    expect(held("ReadFile", { target_file: join(outside, "secret.env") }, true)).toBeUndefined();
    expect(held("mystery_tool", {}, true)).toBeUndefined();
  });
});

describe("Grok asks under several names: none of them reads outside", () => {
  const canUseTool = async (toolName: string, toolInput: Record<string, unknown>) => {
    const denial = held(toolName, toolInput);
    return denial ? { behavior: "deny" as const, reason: denial } : { behavior: "allow" as const };
  };
  const options = [
    { optionId: "allow-once", kind: "allow_once", name: "Allow" },
    { optionId: "reject-once", kind: "reject_once", name: "Reject" },
  ];

  test("a read of the operator's file is rejected", async () => {
    const outcome = await authorizeGrokAcpPermission(
      { toolCall: { kind: "read", rawInput: { path: join(outside, "secret.env") } }, options },
      { canUseTool },
    );
    expect(JSON.stringify(outcome)).toContain("reject");
  });

  test("a listing of the operator's folder is rejected", async () => {
    const outcome = await authorizeGrokAcpPermission(
      { toolCall: { kind: "list", toolName: "ListDir", rawInput: { target_directory: outside } }, options },
      { canUseTool },
    );
    expect(JSON.stringify(outcome)).toContain("reject");
  });

  test("a read in the workspace is allowed", async () => {
    const outcome = await authorizeGrokAcpPermission(
      { toolCall: { kind: "read", rawInput: { path: join(workspace, "notes.txt") } }, options },
      { canUseTool },
    );
    expect(JSON.stringify(outcome)).toContain("allow");
  });
});
