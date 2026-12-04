// The golden of the app checks that ask "may this subject do X": who may use or execute an app, which `context.allow`
// entries a provider asks for that the app requiring it does not hold, and which public `apps run` form a router
// invoker holds. Taken from the code as it is (PR 1c-1 of the permission source) and kept by the change that moves
// those checks behind the source. A difference is a person who could run an app and cannot, or the reverse: stop and
// read it, never edit the fixture to fit. The only rows allowed to differ are the ones `intendedChanges` derives, in this file,
// each with its reason; the fixture itself is never touched.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { existsSync, readFileSync, writeFileSync as writeFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { canAccessApp } from "../../apps/permissions.js";
import { publicRoutingCapability } from "../../apps/router.js";
import { resolveDependencyClosure } from "../../apps/composition.js";
import { discoverAppManifests } from "../../apps/service.js";
import type { ContextCapability, ContextRecord } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "apps-decisions.golden.json");

/**
 * The rows whose answer is meant to change in 1c-1, with the answer after and why. Nothing else may differ.
 *
 * A context issued with no agent (the voice device key) used to be read as the local operator by the app check, which
 * allowed it every app. It is what it carries, as in mail and calendar (#1323) and in the scope checks (#1326): its
 * answer is now the answer of a context with an agent and the same capabilities, row by row.
 */
function intendedChanges(golden: Record<string, unknown>): Record<string, { after: unknown; reason: string }> {
  const changes: Record<string, { after: unknown; reason: string }> = {};
  for (const key of Object.keys(golden)) {
    if (!key.startsWith("access|context-without-agent|")) continue;
    const withAgent = key.replace("access|context-without-agent|", "access|context-with-agent|");
    expect(withAgent in golden).toBe(true);
    if (golden[withAgent] === golden[key]) continue;
    changes[key] = {
      after: golden[withAgent],
      reason: "a context issued with no agent is its own grants, not the local operator",
    };
  }
  return changes;
}

const CAPABILITY_SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "none", capabilities: [] },
  { name: "use-alpha", capabilities: [cap("use", "app", "alpha")] },
  { name: "execute-alpha", capabilities: [cap("execute", "app", "alpha")] },
  { name: "use-any-app", capabilities: [cap("use", "app", "*")] },
  { name: "execute-any-app", capabilities: [cap("execute", "app", "*")] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  { name: "use-and-execute-alpha", capabilities: [cap("use", "app", "alpha"), cap("execute", "app", "alpha")] },
];

function cap(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId };
}

function contextRecord(capabilities: ContextCapability[], agentId: string | undefined): ContextRecord {
  return {
    contextId: "ctx_apps_golden",
    contextKey: "ctx_key_apps_golden",
    kind: "test-runtime",
    ...(agentId ? { agentId } : {}),
    capabilities,
    metadata: {},
    createdAt: 0,
  } as ContextRecord;
}

const SUBJECTS: ReadonlyArray<{ name: string; make: (caps: ContextCapability[]) => ToolContext | null }> = [
  { name: "operator-no-context-no-agent", make: () => null },
  { name: "agent-no-context", make: () => ({ agentId: "dev" }) },
  { name: "context-with-agent", make: (caps) => ({ agentId: "dev", context: contextRecord(caps, "dev") }) },
  // A context issued with no agent (the voice device key): it is its own grants, never the local operator.
  { name: "context-without-agent", make: (caps) => ({ context: contextRecord(caps, undefined) }) as ToolContext },
];

const tempRoots: string[] = [];
const originalCwd = process.cwd();
const originalStateDir = process.env.RAVI_STATE_DIR;
let stateDir: string | null = null;
// The answer of "no context, no agent" depends on the environment the test runs in: a key left in it makes the caller an
// issued context, not the operator. The golden is taken, and checked, with none of them set.
const CONTEXT_ENV_KEYS = [
  "RAVI_CONTEXT_KEY",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_AGENT_ID",
  "RAVI_CHANNEL",
  "RAVI_ACCOUNT_ID",
  "RAVI_CHAT_ID",
] as const;
const originalContextEnv = new Map<string, string | undefined>(CONTEXT_ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-apps-golden-");
  for (const key of CONTEXT_ENV_KEYS) delete process.env[key];
});

afterEach(async () => {
  process.chdir(originalCwd);
  if (originalStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = originalStateDir;
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
  for (const key of CONTEXT_ENV_KEYS) {
    const value = originalContextEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function accessRows(): Record<string, boolean> {
  const rows: Record<string, boolean> = {};
  for (const subject of SUBJECTS)
    for (const set of CAPABILITY_SETS)
      for (const relation of ["use", "execute"] as const)
        for (const appId of ["alpha", "beta"]) {
          const ctx = subject.make(set.capabilities);
          const key = `access|${subject.name}|${set.name}|${relation}|${appId}`;
          rows[key] = ctx ? runWithContext(ctx, () => canAccessApp(appId, relation)) : canAccessApp(appId, relation);
        }
  return rows;
}

function writeApp(root: string, body: Record<string, unknown>): void {
  const id = String(body.id);
  const dir = join(root, "src", "apps", ...id.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ravi.app.json"), JSON.stringify(body, null, 2));
}

function appManifest(id: string, allow: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  const prefix = id.replace(/\//g, ".");
  return {
    schema: "ravi.app/v1",
    id,
    name: id,
    version: "1.0.0",
    description: `${id} fixture`,
    interfaces: { cli: { command: "bun cli.mjs", json: true } },
    context: { allow },
    operations: {
      [`${prefix}.render`]: { interface: "cli", command: "bun cli.mjs render {args}", mutating: false },
    },
    permissions: { required: [], optional: [], mutating: [] },
    health: { checks: [] },
    ...extra,
  };
}

const HOLDER_ALLOW: ReadonlyArray<{ name: string; allow: string[] }> = [
  { name: "holds-nothing", allow: [] },
  { name: "holds-whoami", allow: ["read:context:whoami"] },
  { name: "holds-pages-group", allow: ["execute:group:pages"] },
  { name: "holds-bases-wildcard", allow: ["read:bases:*"] },
  { name: "holds-admin-system", allow: ["admin:system:*"] },
  { name: "holds-whoami-and-bases-show", allow: ["read:context:whoami", "read:bases:show"] },
];
const PROVIDER_ALLOW: ReadonlyArray<{ name: string; allow: string[] }> = [
  { name: "asks-nothing", allow: [] },
  { name: "asks-whoami", allow: ["read:context:whoami"] },
  { name: "asks-pages-group", allow: ["execute:group:pages"] },
  { name: "asks-bases-show", allow: ["read:bases:show"] },
  { name: "asks-bases-and-whoami-and-pages", allow: ["execute:group:pages", "read:context:whoami", "read:bases:show"] },
  { name: "asks-not-a-capability", allow: ["not a capability"] },
];

function compositionRows(): Record<string, unknown> {
  const rows: Record<string, unknown> = {};
  for (const holder of HOLDER_ALLOW)
    for (const provider of PROVIDER_ALLOW) {
      const root = mkdtempSync(join(tmpdir(), "ravi-apps-golden-composition-"));
      tempRoots.push(root);
      mkdirSync(join(root, "src", "apps"), { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "test-repo" }));
      process.env.RAVI_STATE_DIR = join(root, ".state");
      process.chdir(root);
      writeApp(root, appManifest("holder", holder.allow, { requires: { "md-render/html": "^1" } }));
      writeApp(
        root,
        appManifest("md-render", provider.allow, {
          provides: { "md-render/html": { version: "1.0.0", operations: ["md-render.render"] } },
        }),
      );
      const found = new Map(
        discoverAppManifests()
          .filter((record) => record.manifest)
          .map((record) => [record.manifest!.id, record]),
      );
      const closure = resolveDependencyClosure(found.get("holder")!, [...found.values()]);
      rows[`composition|${holder.name}|${provider.name}`] = {
        providers: closure.providers.map((p) => p.manifest!.id),
        unavailable: closure.unavailable.map((u) => ({
          reason: u.reason,
          ...("missing" in u ? { missing: u.missing } : {}),
        })),
      };
    }
  return rows;
}

/** The public `apps run` form an invoker holds. The fixture was taken from the router's own check before it moved. */
function routingRows(): Record<string, string | null> {
  const rows: Record<string, string | null> = {};
  const sets: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
    { name: "none", capabilities: [] },
    { name: "run-form", capabilities: [cap("mutate", "apps", "run")] },
    { name: "run-wildcard", capabilities: [cap("mutate", "apps.run", "*")] },
    { name: "run-group", capabilities: [cap("execute", "group", "apps_run")] },
    { name: "apps-group-only", capabilities: [cap("execute", "group", "apps")] },
    { name: "mutate-any-apps", capabilities: [cap("mutate", "apps", "*")] },
    { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  ];
  for (const set of sets) {
    const invoker = contextRecord(set.capabilities, "dev");
    rows[`routing|${set.name}`] = publicRoutingCapability(invoker) ?? null;
  }
  return rows;
}

function allRows(): Record<string, unknown> {
  return { ...accessRows(), ...compositionRows(), ...routingRows() };
}

describe("app checks that ask the permission source (golden)", () => {
  it("matches the golden for every subject, capability set and app", () => {
    const rows = allRows();
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFile(GOLDEN_PATH, `${JSON.stringify(rows, null, 2)}\n`);
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
    const expected: Record<string, unknown> = { ...golden };
    const changes = intendedChanges(golden);
    expect(Object.keys(changes).length).toBeGreaterThan(0);
    for (const [key, change] of Object.entries(changes)) expected[key] = change.after;
    expect(rows).toEqual(expected);
  });
});
