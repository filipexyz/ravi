// The golden of the two agent-side capability decisions that still read a snapshot directly: "does this edit of an
// agent's runtime permissions widen its authority?" (`agents permissions`) and "does the default agent see every agent?"
// (`doctor`). Taken from the code as it is (PR 1c-3 of the permission source) and kept byte for byte by the change that
// moves them behind the source, under the default provider chain AND under a chain that names a provider that does not
// exist (the doctor check is judged by the chain). A byte of difference is an edit that did not need approval and now does,
// or the reverse: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandsRuntimePermissionAuthority } from "../../cli/commands/agents.js";
import { buildAgentVisibilityMigrationCheck } from "../../cli/commands/doctor.js";
import { dbDeleteSetting, dbSetSetting, type ContextCapability } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "agent-ceiling.golden.json");

type Entry = string | { permission: string; objectType: string; objectId: string };
const obj = (permission: string, objectType: string, objectId: string): Entry => ({ permission, objectType, objectId });

const CAPABILITY_SETS: ReadonlyArray<{ name: string; capabilities: Entry[] }> = [
  { name: "none", capabilities: [] },
  { name: "tool-search", capabilities: ["use:tool:ToolSearch"] },
  { name: "tool-search-object", capabilities: [obj("use", "tool", "ToolSearch")] },
  { name: "tool-wildcard", capabilities: [obj("use", "tool", "*")] },
  { name: "sessions-group", capabilities: ["execute:group:sessions"] },
  { name: "tool-search-and-sessions", capabilities: ["use:tool:ToolSearch", "execute:group:sessions"] },
  { name: "admin-system", capabilities: [obj("admin", "system", "*")] },
  {
    name: "tool-search-denied-by-before",
    capabilities: ["use:tool:ToolSearch", obj("deny_use", "tool", "ToolSearch")],
  },
  { name: "malformed-entry", capabilities: ["not a capability"] },
];

const PROFILES: ReadonlyArray<string | undefined> = [undefined, "explicit-only"];

function expandsRows(prefix: string): Record<string, boolean> {
  const rows: Record<string, boolean> = {};
  for (const profile of PROFILES)
    for (const before of CAPABILITY_SETS)
      for (const after of CAPABILITY_SETS)
        rows[`${prefix}expands|${profile ?? "no-profile"}|${before.name}|${after.name}`] =
          expandsRuntimePermissionAuthority(
            { ...(profile ? { profile } : {}), capabilities: before.capabilities } as never,
            { ...(profile ? { profile } : {}), capabilities: after.capabilities } as never,
          );
  rows[`${prefix}expands|before-null|tool-search`] = expandsRuntimePermissionAuthority(null, {
    capabilities: ["use:tool:ToolSearch"],
  } as never);
  rows[`${prefix}expands|after-null`] = expandsRuntimePermissionAuthority(
    { capabilities: ["use:tool:ToolSearch"] } as never,
    null,
  );
  return rows;
}

const AGENTS = [{ id: "main" }, { id: "alpha" }, { id: "beta" }] as never;
const DEFAULT_AGENT_CAPABILITIES: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "sees-every-agent", capabilities: [{ permission: "view", objectType: "agent", objectId: "*" }] },
  { name: "sees-main-only", capabilities: [{ permission: "view", objectType: "agent", objectId: "main" }] },
  {
    name: "sees-alpha-and-main",
    capabilities: [
      { permission: "view", objectType: "agent", objectId: "main" },
      { permission: "view", objectType: "agent", objectId: "alpha" },
    ],
  },
  { name: "admin-system", capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }] },
  {
    name: "sees-all-but-denied-beta",
    capabilities: [
      { permission: "view", objectType: "agent", objectId: "*" },
      { permission: "deny_view", objectType: "agent", objectId: "beta" },
    ],
  },
  { name: "holds-nothing", capabilities: [] },
];

function visibilityRows(prefix: string): Record<string, unknown> {
  const rows: Record<string, unknown> = {};
  for (const set of DEFAULT_AGENT_CAPABILITIES) {
    const check = buildAgentVisibilityMigrationCheck(AGENTS, {
      getDefaultAgentId: () => "main",
      materializeSubjectCapabilities: () => set.capabilities,
    } as never);
    rows[`${prefix}visibility|${set.name}`] = {
      status: check.status,
      invisible: (check.data as { invisible?: string[] } | undefined)?.invisible ?? null,
    };
  }
  return rows;
}

let stateDir: string | null = null;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-agent-ceiling-golden-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("agent-side capability decisions (golden)", () => {
  it("matches the golden under the default chain and under a chain that names a provider that does not exist", () => {
    const rows: Record<string, unknown> = {};
    for (const [chain, value] of [
      ["default", null],
      ["unknown-provider", "no-such-provider"],
      ["external-authority-only", "external-authority"],
    ] as const) {
      if (value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
      else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, value);
      const prefix = chain === "default" ? "" : `chain=${chain}|`;
      // The doctor check is judged by the chain; the edit check by the snapshot alone. Both run under every chain, so
      // moving either to the other kind of question changes a row here (a chain that denies everything would show it).
      Object.assign(rows, visibilityRows(prefix), expandsRows(prefix));
    }
    dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
    if (process.env.UPDATE_GOLDEN === "1") writeFileSync(GOLDEN_PATH, `${JSON.stringify(rows, null, 2)}\n`);
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(rows).toEqual(JSON.parse(readFileSync(GOLDEN_PATH, "utf8")));
  });
});
