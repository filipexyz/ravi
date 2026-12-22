// The golden of the command-line checks that ask "may this snapshot or context do X": `context check` over the
// capabilities of a runtime context, and the agent ceiling the MCP commands read. Taken from the code as it is (PR 1c-2
// of the permission source) and kept byte for byte by the change that moves those checks behind the source. A byte of
// difference is a person who could and cannot, or the reverse: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWithContext } from "../../cli/context.js";
import { ContextCommands } from "../../cli/commands/context.js";
import { agentCeilingAllows } from "../../cli/commands/mcp.js";
import {
  dbCreateAgent,
  dbDeleteSetting,
  dbSetSetting,
  type ContextCapability,
  type ContextRecord,
} from "../../router/router-db.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "gateway-cli-decisions.golden.json");

function cap(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId };
}

const TRIPLES: ReadonlyArray<readonly [string, string, string]> = [
  ["execute", "group", "context"],
  ["execute", "group", "sessions"],
  ["read", "context", "whoami"],
  ["use", "app", "alpha"],
  ["use", "tool", "ToolSearch"],
  ["mutate", "sessions", "thread-configure"],
  ["admin", "system", "*"],
  ["access", "session", "dev-slack"],
];

const SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "none", capabilities: [] },
  { name: "exact-group-context", capabilities: [cap("execute", "group", "context")] },
  { name: "any-group", capabilities: [cap("execute", "group", "*")] },
  { name: "whoami", capabilities: [cap("read", "context", "whoami")] },
  { name: "app-wildcard", capabilities: [cap("use", "app", "*")] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  {
    name: "admin-but-denied-sessions",
    capabilities: [cap("admin", "system", "*"), cap("deny_execute", "group", "sessions")],
  },
  { name: "thread-configure", capabilities: [cap("mutate", "sessions", "thread-configure")] },
];

const CONTEXT_ENV_KEYS = [
  "RAVI_CONTEXT_KEY",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_AGENT_ID",
  "RAVI_CHANNEL",
  "RAVI_ACCOUNT_ID",
  "RAVI_CHAT_ID",
] as const;
const originalEnv = new Map<string, string | undefined>(CONTEXT_ENV_KEYS.map((key) => [key, process.env[key]]));
let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-gateway-cli-golden-");
  for (const key of CONTEXT_ENV_KEYS) delete process.env[key];
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
  for (const key of CONTEXT_ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function contextRecord(capabilities: ContextCapability[], agentId: string | undefined = "ceil-agent"): ContextRecord {
  return {
    contextId: "ctx_gateway_cli_golden",
    contextKey: "ctx_key_gateway_cli_golden",
    kind: "test-runtime",
    ...(agentId ? { agentId } : {}),
    capabilities,
    metadata: {},
    createdAt: 0,
  } as ContextRecord;
}

function checkRow(context: ContextRecord, agentId: string | undefined, triple: readonly [string, string, string]) {
  const [permission, objectType, objectId] = triple;
  const originalLog = console.log;
  console.log = () => {};
  try {
    return (
      runWithContext({ ...(agentId ? { agentId } : {}), context }, () =>
        new ContextCommands().check(permission, objectType, objectId, true),
      ) as { allowed: boolean }
    ).allowed;
  } finally {
    console.log = originalLog;
  }
}

function contextCheckRows(prefix: string, withAgent: boolean): Record<string, boolean> {
  const rows: Record<string, boolean> = {};
  const name = withAgent ? "context-check" : "context-check-no-agent";
  for (const set of SETS)
    for (const triple of TRIPLES) {
      const context = contextRecord(set.capabilities, withAgent ? "ceil-agent" : undefined);
      rows[`${prefix}${name}|${set.name}|${triple.join(":")}`] = checkRow(
        context,
        withAgent ? "ceil-agent" : undefined,
        triple,
      );
    }
  return rows;
}

function agentCeilingRows(prefix: string): Record<string, boolean> {
  const rows: Record<string, boolean> = {};
  for (const agentId of ["ceil-agent", "main", "no-such-agent"])
    for (const [permission, objectType, objectId] of TRIPLES)
      rows[`${prefix}agent-ceiling|${agentId}|${permission}:${objectType}:${objectId}`] = agentCeilingAllows(
        agentId,
        permission,
        objectType,
        objectId,
      );
  return rows;
}

/**
 * The provider chain is configurable (`permissions.provider_ids`). A chain that names a provider that does not exist, or
 * leaves `context-capabilities` out, must answer NO (fail closed), never "allowed": the rows under a non-default chain
 * are what keeps a migration from reading the snapshot directly and skipping the chain.
 */
const CHAINS: ReadonlyArray<{ name: string; value: string | null }> = [
  { name: "default", value: null },
  { name: "unknown-provider", value: "no-such-provider" },
  { name: "external-authority-only", value: "external-authority" },
  { name: "known-then-unknown", value: "operator-control,context-capabilities,no-such-provider" },
];

describe("command-line checks that ask the permission source (golden)", () => {
  it("matches the golden for every capability set, capability asked and configured provider chain", () => {
    dbCreateAgent({ id: "ceil-agent", cwd: "/tmp/ceil-agent" });
    const rows: Record<string, boolean> = {};
    for (const chain of CHAINS) {
      if (chain.value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
      else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, chain.value);
      // The rows of the default chain keep the names they were first taken with.
      const prefix = chain.name === "default" ? "" : `chain=${chain.name}|`;
      Object.assign(rows, contextCheckRows(prefix, true), agentCeilingRows(prefix));
      if (chain.name === "default" || chain.name === "unknown-provider")
        Object.assign(rows, contextCheckRows(prefix, false));
    }
    dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
    if (process.env.UPDATE_GOLDEN === "1") writeFileSync(GOLDEN_PATH, `${JSON.stringify(rows, null, 2)}\n`);
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(rows).toEqual(JSON.parse(readFileSync(GOLDEN_PATH, "utf8")));
  });
});
