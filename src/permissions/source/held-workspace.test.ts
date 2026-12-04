import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateAgent, dbCreateContext, type ContextRecord } from "../../router/router-db.js";
import {
  APP_SCAN_FILE_LIMIT,
  appLivesInHeldWorkspace,
  HELD_LINEAGE_MAX_DEPTH,
  heldInLineage,
} from "./held-workspace.js";

let dir: string;
let appDir: string;
let workspace: string;
const record = () => ({ path: join(appDir, "ravi.app.json") });
const context = { agentId: "held-ws-agent" };

beforeEach(async () => {
  dir = await createIsolatedRaviState("ravi-held-workspace-");
  workspace = join(dir, "workspace");
  appDir = join(dir, "apps", "sample");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "cli.ts"), "export const x = 1;\n");
  dbCreateAgent({ id: "held-ws-agent", cwd: workspace });
});
afterEach(async () => {
  await cleanupIsolatedRaviState(dir);
});

describe("appLivesInHeldWorkspace fails closed", () => {
  it("accepts an app outside the workspace with a clean tree", () => {
    expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
  });

  it("counts an app folder that does not resolve as inside", () => {
    const gone = { path: join(dir, "apps", "gone", "ravi.app.json") };
    expect(appLivesInHeldWorkspace(gone, context)).toBe(true);
  });

  it("counts a tree of more than the scan limit as reaching the workspace, and the limit itself as clean", () => {
    for (let i = 0; i < APP_SCAN_FILE_LIMIT; i++) writeFileSync(join(appDir, `f${i}.ts`), "export {};\n");
    // cli.ts plus APP_SCAN_FILE_LIMIT files is one over the limit.
    expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
    writeFileSync(join(appDir, "cli.ts"), "");
    rmSync(join(appDir, "f0.ts"));
    expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
  });

  it("counts a tree it cannot read as reaching the workspace", () => {
    const locked = join(appDir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("checks the turn's own cwd along with the agent's", () => {
    expect(appLivesInHeldWorkspace(record(), context, { cwd: workspace })).toBe(false);
    expect(appLivesInHeldWorkspace(record(), context, { cwd: dir })).toBe(true);
  });
});

describe("heldInLineage fails closed", () => {
  const heldMetadata = {
    authorityMode: "delegated",
    actorResolution: "resolved",
    actorAuthorizationMode: "user-overlay",
    userOverlay: "active",
  };
  const denyExec = [{ permission: "deny_execute", objectType: "executable", objectId: "*" }];

  function make(id: string, parent: string | null, held: boolean): ContextRecord {
    return dbCreateContext({
      contextId: id,
      contextKey: `key_${id}`,
      kind: "turn-runtime",
      agentId: "held-ws-agent",
      capabilities: held ? denyExec : [],
      metadata: { ...(held ? heldMetadata : {}), ...(parent ? { parentContextId: parent } : {}) },
      createdAt: Date.now(),
    });
  }

  it("finds the held mark on the context itself and on an ancestor", () => {
    make("ctx_held_root", null, true);
    const child = make("ctx_child", "ctx_held_root", false);
    expect(heldInLineage(make("ctx_self", null, true))).toBe(true);
    expect(heldInLineage(child)).toBe(true);
  });

  it("is false for a chain with no held context", () => {
    make("ctx_plain_root", null, false);
    expect(heldInLineage(make("ctx_plain_child", "ctx_plain_root", false))).toBe(false);
  });

  it("treats a parent whose record is missing as held", () => {
    expect(heldInLineage(make("ctx_orphan", "ctx_not_there", false))).toBe(true);
  });

  it("treats a chain deeper than the limit as held, and one at the limit as not proven held", () => {
    let parent: string | null = null;
    for (let i = 0; i < HELD_LINEAGE_MAX_DEPTH + 1; i++) {
      make(`ctx_deep_${i}`, parent, false);
      parent = `ctx_deep_${i}`;
    }
    const tooDeep = make("ctx_deep_leaf", parent, false);
    expect(heldInLineage(tooDeep)).toBe(true);
    // A chain that ends within the limit is walked to its root and is unheld.
    make("ctx_short_root", null, false);
    expect(heldInLineage(make("ctx_short_leaf", "ctx_short_root", false))).toBe(false);
  });
});
