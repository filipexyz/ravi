// The golden of two corners of the scope gate (PR 1e-2, the follow-ups of the review of 1e-1), taken from the code BEFORE the
// scope gate asked the permission source (`scope.ts` of the parent of #1349):
//   - the AGENT of the scope: a context that carries no agent is judged with the agent of the scope. Only an authority
//     that reads the agent of the context (the external authority, `agent:<id>`) can tell the two apart, so the rows use it
//     with a really signed assertion: "ops" is granted full access, the others are not.
//   - the EMPTY TARGET: a session, an agent or a contact with an empty name. Nobody holds a capability with no object, but the
//     old matcher answered "yes" to a holder of a wildcard.
// Kept row for row by the change, except the empty-target rows, declared below: each moves from yes to no, never the other way.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign as signPayload } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbDeleteSetting, dbSetSetting } from "../../router/router-db.js";
import type { ContextCapability, ContextRecord } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  EXTERNAL_AUTHORITY_ASSERTION_SETTING,
  EXTERNAL_AUTHORITY_PUBKEY_SETTING,
  canonicalize,
  resetExternalAuthorityCacheForTests,
} from "../external-authority-provider.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
import { canAccessSession, canModifySession, canViewAgent, isScopeEnforced } from "../scope.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "scope-decisions.golden.json");

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "golden",
});

let stateDir: string | null = null;
let assertionDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-scope-golden-");
  assertionDir = mkdtempSync(join(tmpdir(), "ravi-scope-golden-assertion-"));
  resetExternalAuthorityCacheForTests();
});

afterEach(async () => {
  resetExternalAuthorityCacheForTests();
  if (assertionDir) rmSync(assertionDir, { recursive: true, force: true });
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function setChain(value: string | null): void {
  if (value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
  else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, value);
}

function signedAssertionFor(agentId: string): string {
  const payload = {
    iss: "https://console.ravi.bot",
    sub: `agent:${agentId}`,
    exp: Math.floor(Date.now() / 1000) + 3600,
    scope: [
      { permission: "admin", objectType: "system", objectId: "*" },
      { permission: "view", objectType: "agent", objectId: "*" },
    ],
  };
  const sig = signPayload(null, Buffer.from(canonicalize(payload)), privateKey).toString("base64");
  const path = join(assertionDir!, `${agentId}.json`);
  writeFileSync(path, JSON.stringify({ ...payload, sig }));
  return path;
}

function record(agentId: string | undefined, capabilities: ContextCapability[]): ContextRecord {
  return {
    contextId: "ctx_scope_golden",
    contextKey: "rctx_scope_golden",
    kind: "agent-runtime",
    ...(agentId ? { agentId } : {}),
    sessionKey: "agent:golden:main",
    sessionName: "golden-main",
    capabilities,
    createdAt: Date.now(),
  } as ContextRecord;
}

function outcome(fn: () => unknown): string {
  try {
    return String(fn());
  } catch (error) {
    const code = (error as { code?: string }).code;
    return `throws:${code ?? "?"}:${error instanceof Error ? error.message : String(error)}`;
  }
}

function sorted(rows: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const EMPTY_TARGET = /\|target=empty\|/;

/**
 * The ONLY answers that change when the scope gate asks the permission source with the target checked first (PR 1e-2): a
 * question about a session, an agent or a contact with an EMPTY name. A holder of a wildcard (`*:*:*`, `admin:system:*`,
 * `access:session:*`) used to be told yes; it is now told no, before the source is asked. Every row moves from yes to no
 * (never the other way) and a row that was no stays no. Every other row is byte for byte the same.
 */
function check(rows: Record<string, unknown>) {
  const next = sorted(rows);
  if (process.env.UPDATE_GOLDEN === "1") {
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(next, null, 2)}\n`);
    return;
  }
  expect(existsSync(GOLDEN_PATH)).toBe(true);
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
  let declared = 0;
  for (const key of Object.keys(golden)) {
    if (!EMPTY_TARGET.test(key)) continue;
    expect(next[key], key).toBe("false");
    delete golden[key];
    delete next[key];
    declared += 1;
  }
  expect(declared).toBeGreaterThan(0);
  expect(next).toEqual(golden);
}

describe("scope gate: the golden of the agent of the scope and of the empty target, before the move", () => {
  it("answers row for row what the gate answered before it asked the permission source", () => {
    const rows: Record<string, unknown> = {};

    // 1. The agent of the scope. Only the external authority tells the agents apart; "ops" is granted, nobody else.
    dbSetSetting(EXTERNAL_AUTHORITY_ASSERTION_SETTING, signedAssertionFor("ops"));
    dbSetSetting(EXTERNAL_AUTHORITY_PUBKEY_SETTING, publicKeyPem);
    setChain("external-authority");
    for (const [label, contextAgent, scopeAgent] of [
      ["no-agent-anywhere", undefined, undefined],
      ["scope-agent-ops", undefined, "ops"],
      ["scope-agent-other", undefined, "other"],
      ["context-agent-ops", "ops", undefined],
      ["context-agent-ops-scope-agent-other", "ops", "other"],
      ["context-agent-other-scope-agent-ops", "other", "ops"],
    ] as const) {
      const ctx = { context: record(contextAgent, []), ...(scopeAgent ? { agentId: scopeAgent } : {}) };
      rows[`agent|${label}|enforced`] = outcome(() => isScopeEnforced(ctx));
      rows[`agent|${label}|view-agent`] = outcome(() => canViewAgent(ctx, "main"));
    }
    setChain(null);
    dbDeleteSetting(EXTERNAL_AUTHORITY_ASSERTION_SETTING);
    dbDeleteSetting(EXTERNAL_AUTHORITY_PUBKEY_SETTING);
    resetExternalAuthorityCacheForTests();

    // 2. The empty target, for every capability set a context can hold, with a complete name beside it as the control.
    const SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
      { name: "none", capabilities: [] },
      { name: "all-wildcard", capabilities: [cap("*", "*", "*")] },
      { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
      { name: "access-session-any", capabilities: [cap("access", "session", "*")] },
      { name: "modify-session-any", capabilities: [cap("modify", "session", "*")] },
      { name: "view-agent-any", capabilities: [cap("view", "agent", "*")] },
      { name: "access-one-session", capabilities: [cap("access", "session", "main")] },
      { name: "admin-but-denied", capabilities: [cap("admin", "system", "*"), cap("deny_access", "session", "*")] },
    ];
    for (const chainName of ["default", "unknown-provider"] as const) {
      setChain(chainName === "default" ? null : "no-such-provider");
      for (const set of SETS) {
        for (const agent of ["ops", undefined] as const) {
          const ctx = { context: record(agent, set.capabilities), ...(agent ? { agentId: agent } : {}) };
          const base = `target|chain=${chainName}|set=${set.name}|agent=${agent ?? "none"}`;
          rows[`${base}|target=empty|access-session`] = outcome(() => canAccessSession(ctx, ""));
          rows[`${base}|target=empty|modify-session`] = outcome(() => canModifySession(ctx, ""));
          rows[`${base}|target=empty|view-agent`] = outcome(() => canViewAgent(ctx, ""));
          rows[`${base}|target=main|access-session`] = outcome(() => canAccessSession(ctx, "main"));
          rows[`${base}|target=main|view-agent`] = outcome(() => canViewAgent(ctx, "main"));
        }
      }
    }
    setChain(null);
    check(rows);
  });
});
