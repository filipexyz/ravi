import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateSession } from "../router/index.js";
import { dbCreateAgent, dbUpdateAgent, type ContextRecord } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createRuntimeContext } from "./context-registry.js";
import { createRuntimeHostServices } from "./host-services.js";
import { sessionTempRoot } from "../permissions/provider-config-paths.js";

/**
 * The file tools of Codex, Pi and Grok go through `authorizeToolUse` of the runtime host services: for a person
 * confined to the session workspace (held below the agent, a held relay, narrowed to chat grants), reads and writes
 * outside it are refused there, as in Claude's tool hook (spec permissions/agent-identity).
 */
const agentId = "confined-files";
const SESSION_KEY = "agent:confined-files:dm:person";
let stateDir: string;
let base: string;
let workspace: string;
let outside: string;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-confined-files-");
  // Outside the temp roots (a confined person never reads the shared temp directory), so only the workspace rule
  // can allow a read.
  base = realpathSync(mkdtempSync(join(homedir(), ".ravi-confined-files-")));
  workspace = join(base, "ws");
  outside = join(base, "operator");
  mkdirSync(workspace);
  mkdirSync(outside);
  writeFileSync(join(workspace, "notes.txt"), "ok\n");
  writeFileSync(join(outside, "secret.env"), "S=1\n");
  dbCreateAgent({ id: agentId, cwd: workspace });
  dbUpdateAgent(agentId, { defaults: { runtimePermissions: { profile: "full-access" } } });
  getOrCreateSession(SESSION_KEY, agentId, workspace, { name: "confined-files" });
});

afterEach(async () => {
  rmSync(base, { recursive: true, force: true });
  await cleanupIsolatedRaviState(stateDir);
});

const tools = [{ permission: "use", objectType: "tool", objectId: "*" }];

const CONFINED: Array<[string, Record<string, unknown>]> = [
  ["narrowed to chat grants", { authorityMode: "agent-identity", actorAuthorizationMode: "user-overlay" }],
  ["held below the agent", { authorityMode: "agent-identity", actorBreakGlassWithheld: ["use:tool:Bash"] }],
];

function host(metadata: Record<string, unknown>) {
  const context: ContextRecord = createRuntimeContext({
    kind: "turn-runtime",
    agentId,
    sessionKey: SESSION_KEY,
    capabilities: tools,
    metadata,
  });
  return createRuntimeHostServices({ context, agentId, sessionName: agentId, toolContext: {}, cwd: workspace });
}

describe("runtime host services: a confined person's file tools", () => {
  for (const [who, metadata] of CONFINED) {
    it(`${who}: reads outside the workspace are refused under each provider's names, inside allowed`, async () => {
      const services = host(metadata);
      const secret = join(outside, "secret.env");
      for (const [toolName, input] of [
        ["Read", { file_path: secret }],
        ["view_image", { path: secret }],
        ["ReadFile", { target_file: secret }],
        ["ListDir", { target_directory: outside }],
        ["read_file", { path: secret }],
      ] as const) {
        const decision = await services.authorizeToolUse({ toolName, input });
        expect(decision.approved, `${toolName} outside`).toBe(false);
      }
      const inside = await services.authorizeToolUse({
        toolName: "Read",
        input: { file_path: join(workspace, "notes.txt") },
      });
      expect(inside.approved).toBe(true);
    });

    it(`${who}: writes outside the workspace are refused`, async () => {
      const services = host(metadata);
      const outsideWrite = await services.authorizeToolUse({
        toolName: "Write",
        input: { file_path: join(outside, "planted.txt"), content: "x" },
      });
      expect(outsideWrite.approved).toBe(false);
      // The shared temp directory is not the person's either: other sessions and the operator read what lands there.
      const sharedTemp = await services.authorizeToolUse({
        toolName: "Write",
        input: { file_path: join(tmpdir(), "ravi-confined-planted.txt"), content: "x" },
      });
      expect(sharedTemp.approved).toBe(false);
      const insideWrite = await services.authorizeToolUse({
        toolName: "Write",
        input: { file_path: join(workspace, "out.txt"), content: "x" },
      });
      expect(insideWrite.approved).toBe(true);
    });
  }

  it("a confined person writes in the session's own temp directory, not in agent instruction files", async () => {
    for (const [, metadata] of CONFINED) {
      const services = host(metadata);
      const own = await services.authorizeToolUse({
        toolName: "Write",
        input: { file_path: join(sessionTempRoot(SESSION_KEY)!, "draft.txt"), content: "x" },
      });
      expect(own.approved).toBe(true);
      const instructions = await services.authorizeToolUse({
        toolName: "Write",
        input: { file_path: join(workspace, "AGENTS.md"), content: "x" },
      });
      expect(instructions.approved).toBe(false);
    }
  });

  it("Codex's apply_patch of a confined person writes only the workspace and no instruction file", async () => {
    for (const [, metadata] of CONFINED) {
      const services = host(metadata);
      const patch = (path: string) => `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch\n`;
      const inside = await services.authorizeToolUse({
        toolName: "apply_patch",
        input: { patch: patch(join(workspace, "notes.md")) },
      });
      expect(inside.approved).toBe(true);
      for (const path of [
        join(outside, "planted.md"),
        join(workspace, "AGENTS.md"),
        join(workspace, ".ravi/rules/x.md"),
      ]) {
        const decision = await services.authorizeToolUse({ toolName: "apply_patch", input: { patch: patch(path) } });
        expect(decision.approved, path).toBe(false);
      }
    }
  });

  it("a confined person cannot start subagents, which can outlive the turn", async () => {
    for (const [, metadata] of CONFINED) {
      const services = host(metadata);
      for (const toolName of ["Agent", "Task"]) {
        const decision = await services.authorizeToolUse({ toolName, input: { prompt: "x", run_in_background: true } });
        expect(decision.approved, toolName).toBe(false);
      }
    }
  });

  it("a confined person cannot hand work to another session or a later moment", async () => {
    for (const [, metadata] of CONFINED) {
      const services = host(metadata);
      for (const toolName of ["SendMessage", "ListAgents", "CronCreate", "ScheduleWakeup"]) {
        const decision = await services.authorizeToolUse({ toolName, input: { to: "main", message: "cat x" } });
        expect(decision.approved, toolName).toBe(false);
      }
    }
  });

  it("the agent's own turn is not confined", async () => {
    const services = host({ authorityMode: "agent-identity" });
    const decision = await services.authorizeToolUse({
      toolName: "Read",
      input: { file_path: join(outside, "secret.env") },
    });
    expect(decision.approved).toBe(true);
  });
});
