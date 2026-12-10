import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizeGrokAcpPermission } from "../runtime/grok-provider.js";
import { confinedToolDenial, fileToolKind, fileWriteToolTargets } from "./provider-config-paths.js";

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
  symlinkSync(join(outside, "secret.env"), join(workspace, "link.env"));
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

  test("Claude's built-in tools that stay in this turn and touch no file stay usable; the others are refused", () => {
    for (const tool of ["WebSearch", "Skill", "update_plan"]) {
      expect(held(tool, {}), tool).toBeUndefined();
    }
    // Commands outside the shell tool, and work handed to another session or to a later moment.
    for (const tool of [
      "Monitor",
      "EnterWorktree",
      "ExitWorktree",
      "SendMessage",
      "ListAgents",
      "CronCreate",
      "CronDelete",
      "CronList",
      "ScheduleWakeup",
      "RemoteTrigger",
      "TeamCreate",
      "TeamDelete",
      "Workflow",
      // Claude's checklist belongs to the provider session the agent's turns share, and survives compaction.
      "TodoWrite",
      "TaskCreate",
      "TaskUpdate",
      "TaskList",
      "TaskGet",
      // Subagents can run in the background and outlive the turn; so can background shells.
      "Agent",
      "Task",
      "TaskOutput",
      "TaskStop",
      "BashOutput",
      "KillShell",
    ]) {
      expect(held(tool, { to: "main", message: "cat x" }), tool).toBeString();
    }
  });

  test("a glob that climbs with .. after a wildcard reads as the root", () => {
    expect(held("Glob", { pattern: "*/../../../etc/*" })).toBeString();
    expect(held("Glob", { pattern: "src/**/../../x" })).toBeString();
    expect(held("Glob", { pattern: "src/*/x.ts" })).toBeUndefined();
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

  test("a path under a key no table names is still checked: plural keys, nested objects, path-like text", () => {
    const secret = join(outside, "secret.env");
    const shapes: Array<[string, Record<string, unknown>]> = [
      ["ReadFile", { paths: [secret] }],
      ["read_file", { files: [secret] }],
      ["read", { filePaths: [secret] }],
      ["ReadFile", { locations: [{ path: secret, line: 1 }] }],
      ["file_search", { query: `${outside}/*` }],
      ["ReadFile", { request: { target: { name: secret } } }],
      ["list_directory", { options: { dirs: [outside] } }],
    ];
    for (const [tool, input] of shapes) expect(held(tool, input), `${tool} ${JSON.stringify(input)}`).toBeString();
    // A plain name under a plural path key is a path: a link in the workspace that points outside is caught.
    for (const key of ["paths", "files", "filePaths", "targets", "directories", "target_directories", "folders"]) {
      expect(held("ReadFile", { [key]: ["link.env"] }), key).toBeString();
    }
    // The same shapes inside the workspace stay allowed.
    expect(held("ReadFile", { paths: [join(workspace, "notes.txt")] })).toBeUndefined();
    expect(held("ReadFile", { locations: [{ path: join(workspace, "notes.txt"), line: 1 }] })).toBeUndefined();
    // Field names other tools use: plural target directories, a Grep glob aimed outside.
    expect(held("codebase_search", { query: "x", target_directories: [outside] })).toBeString();
    expect(held("Grep", { pattern: "x", glob: `${outside}/*` })).toBeString();
    expect(held("Read", { file_paths: [secret] })).toBeString();
    expect(held("Read", { directories: [outside] })).toBeString();
    // A Glob whose braces stay in the workspace is not read as the root.
    expect(held("Glob", { pattern: "*.{ts,tsx}" })).toBeUndefined();
    expect(held("Glob", { pattern: "src/**/*.{ts,tsx}" })).toBeUndefined();
    expect(held("Glob", { pattern: "{/etc,x}/passwd" })).toBeString();
    expect(held("Glob", { pattern: "{x,../operator}/*" })).toBeString();
    // A content search pattern is matched against text, not opened.
    expect(held("Grep", { pattern: "/api/", path: workspace })).toBeUndefined();
  });

  test("an input nested deeper than the walk, or a glob with too many brace alternatives, reads as the root", () => {
    let nested: Record<string, unknown> = { name: "notes.txt" };
    for (let depth = 0; depth < 12; depth++) nested = { wrap: nested };
    expect(held("ReadFile", nested)).toBeString();
    expect(held("Glob", { pattern: "{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}/*" })).toBeString();
    expect(held("Glob", { pattern: "{a,b}/*.{ts,tsx}" })).toBeUndefined();
  });

  test("write tools under each provider's names take their paths the same way", () => {
    for (const tool of ["WriteFile", "EditFile", "str_replace_editor", "write", "edit"]) {
      expect(fileWriteToolTargets(tool, { file_path: "notes/x.md" }), tool).toEqual(["notes/x.md"]);
    }
  });

  test("write tools take paths from every path field, plural and nested, never from the text they write", () => {
    const secret = join(outside, "x");
    for (const input of [
      { file_paths: [secret] },
      { files: [secret] },
      { edits: [{ file_path: secret, old_string: "a", new_string: "b" }] },
      { target: { path: secret } },
    ]) {
      expect(fileWriteToolTargets("Write", input), JSON.stringify(input)).toContain(secret);
    }
    // A relative name under a plural key is a path too (a link in the workspace is resolved by the check).
    expect(fileWriteToolTargets("Write", { files: ["notes/x.md"] })).toEqual(["notes/x.md"]);
    expect(fileWriteToolTargets("Write", { file_path: "a.md", content: "/etc/passwd is a path in prose" })).toEqual([
      "a.md",
    ]);
    expect(fileWriteToolTargets("Edit", { file_path: "a.md", old_string: "/old", new_string: "~/new" })).toEqual([
      "a.md",
    ]);
    // Edit tools of other providers name the text otherwise: still text, never a path.
    expect(fileWriteToolTargets("edit", { path: "src/a.ts", oldText: "foo", newText: "// new comment" })).toEqual([
      "src/a.ts",
    ]);
    expect(fileWriteToolTargets("edit", { path: "src/a.ts", oldText: "/** a */", newText: "/** doc */" })).toEqual([
      "src/a.ts",
    ]);
    expect(fileWriteToolTargets("WriteFile", { path: "out.txt", data: "/etc/passwd is prose" })).toEqual(["out.txt"]);
    expect(fileWriteToolTargets("WriteFile", { path: "out.txt", body: "/etc/x is prose" })).toEqual(["out.txt"]);
    expect(fileWriteToolTargets("edit", { path: "out.txt", replacement: "~/x" })).toEqual(["out.txt"]);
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
