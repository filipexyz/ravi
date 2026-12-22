// The golden of the automation and delegation checks (PR 1e-1 of the permission source): five places ask "does this
// capability set, or this issued context, allow that?" with a direct call to the capability matcher:
//   - `assertShellAutomationAuthorized` (a shell cron job or trigger needs execute:executable:* or admin:system:*),
//   - `capabilitySetCovers` (the delegation algebra: an explicit set covers every required capability, a tool group by
//     its members),
//   - `scopeCronShellCapabilities` (which commands of the cron-shell allowlist the job's agent may run),
//   - `issueRuntimeContext` (a child context gets only what its parent holds; an identity delegation needs the parent's
//     admin:system:*),
//   - `isScopeEnforced` (scope is not enforced for a caller holding admin:system:*).
// Taken from the code as it is, before those checks move behind the source, and kept byte for byte by the change that
// moves them. A byte of difference is a person who could and cannot, or the reverse: stop and read it, never edit the
// fixture to fit. Every question is asked under three provider chains, because the answer of a check over an explicit
// set or an issued context must not depend on a chain it never reads.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { scopeCronShellCapabilities } from "../../cron/shell-context.js";
import { dbDeleteSetting, dbSetSetting, dbUpdateAgent } from "../../router/router-db.js";
import type { ContextCapability, ContextRecord } from "../../router/router-db.js";
import { issueRuntimeContext } from "../../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { capabilitySetCovers } from "../delegation.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
import { isScopeEnforced } from "../scope.js";
import { assertShellAutomationAuthorized } from "../shell-automation.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "automation-delegation-decisions.golden.json");

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "golden",
});

/** The capability sets a context can hold, from none to wildcards and a deny that wins. */
const SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "none", capabilities: [] },
  { name: "execute-any", capabilities: [cap("execute", "executable", "*")] },
  { name: "execute-sleep", capabilities: [cap("execute", "executable", "sleep")] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  { name: "tool-only", capabilities: [cap("use", "tool", "Bash")] },
  { name: "cron-only", capabilities: [cap("mutate", "cron", "*"), cap("mutate", "triggers", "*")] },
  {
    name: "execute-any-but-denied",
    capabilities: [cap("execute", "executable", "*"), cap("deny_execute", "executable", "*")],
  },
  { name: "admin-but-denied", capabilities: [cap("admin", "system", "*"), cap("deny_admin", "system", "*")] },
  { name: "toolgroup-and-tools", capabilities: [cap("use", "toolgroup", "*"), cap("use", "tool", "Read")] },
  { name: "all-wildcard", capabilities: [cap("*", "*", "*")] },
];

/** The provider chain is configurable; a check over an explicit set or an issued context must not depend on it. */
const CHAINS: ReadonlyArray<{ name: string; value: string | null }> = [
  { name: "default", value: null },
  { name: "unknown-provider", value: "no-such-provider" },
  { name: "external-authority-only", value: "external-authority" },
];

const REQUIRED: ReadonlyArray<{ name: string; required: ContextCapability[] }> = [
  { name: "empty", required: [] },
  { name: "execute-sleep", required: [cap("execute", "executable", "sleep")] },
  { name: "execute-any", required: [cap("execute", "executable", "*")] },
  { name: "admin-system", required: [cap("admin", "system", "*")] },
  { name: "tool-read", required: [cap("use", "tool", "Read")] },
  { name: "toolgroup-named", required: [cap("use", "toolgroup", "coding")] },
  { name: "toolgroup-star", required: [cap("use", "toolgroup", "*")] },
  { name: "two-capabilities", required: [cap("use", "tool", "Read"), cap("execute", "executable", "sleep")] },
  { name: "incomplete-permission", required: [cap("", "executable", "sleep")] },
  { name: "incomplete-object", required: [cap("execute", "executable", "")] },
];

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-automation-delegation-golden-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function setChain(value: string | null): void {
  if (value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
  else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, value);
}

function record(agentId: string | undefined, capabilities: ContextCapability[]): ContextRecord {
  return {
    contextId: "ctx_golden",
    contextKey: "rctx_golden",
    kind: "agent-runtime",
    ...(agentId ? { agentId } : {}),
    sessionKey: "agent:golden:main",
    sessionName: "golden-main",
    capabilities,
    createdAt: Date.now(),
  } as ContextRecord;
}

function toolContext(context: ContextRecord | undefined): ToolContext {
  return {
    contextId: context?.contextId ?? "none",
    ...(context?.agentId ? { agentId: context.agentId } : {}),
    sessionKey: "agent:golden:main",
    sessionName: "golden-main",
    ...(context ? { context } : {}),
  } as ToolContext;
}

function outcome(fn: () => unknown): string {
  try {
    const value = fn();
    return typeof value === "boolean" ? String(value) : `ok:${JSON.stringify(value)}`;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : String(error);
    return `throws:${code ?? "?"}:${message}`;
  }
}

function sorted(rows: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The ONLY answers that change when `issueRuntimeContext` asks the source (PR 1e-1), declared one by one. A child
 * context asked for a half-formed capability (an empty permission or object id) that the parent's wildcard would cover
 * used to pass the grant check and then fail in the context's own schema (an internal validation error with no
 * code); it is now refused as `PERMISSION_DENIED` ("Capability not granted by parent context") before anything is
 * asked. Both refuse; the change is the error. The fixture keeps what the old code answered: this list says which rows
 * may differ and how, and any other difference fails the test.
 */
const DECLARED_CHANGES: ReadonlyArray<string> = [
  "issue|chain=default|parent=admin-but-denied|asks=incomplete-object",
  "issue|chain=default|parent=admin-but-denied|asks=incomplete-permission",
  "issue|chain=default|parent=admin-system|asks=incomplete-object",
  "issue|chain=default|parent=admin-system|asks=incomplete-permission",
  "issue|chain=default|parent=execute-any|asks=incomplete-object",
];

/**
 * The delegation algebra asks the permission source since PR 1e-2: a half-asked requirement (an empty permission or object id)
 * that a set holding a wildcard used to "cover" is now covered by nobody. Every one of these rows moves from true to false,
 * toward NO; any other `covers` row is byte for byte the same. Declared with the golden of who may approve, which owns the rule.
 */
const DECLARED_COVERS_CHANGES: ReadonlyArray<string> = [
  "covers|chain=default|set=admin-but-denied|required=incomplete-object",
  "covers|chain=default|set=admin-but-denied|required=incomplete-permission",
  "covers|chain=default|set=admin-system|required=incomplete-object",
  "covers|chain=default|set=admin-system|required=incomplete-permission",
  "covers|chain=default|set=execute-any|required=incomplete-object",
  "covers|chain=external-authority-only|set=admin-but-denied|required=incomplete-object",
  "covers|chain=external-authority-only|set=admin-but-denied|required=incomplete-permission",
  "covers|chain=external-authority-only|set=admin-system|required=incomplete-object",
  "covers|chain=external-authority-only|set=admin-system|required=incomplete-permission",
  "covers|chain=external-authority-only|set=execute-any|required=incomplete-object",
  "covers|chain=unknown-provider|set=admin-but-denied|required=incomplete-object",
  "covers|chain=unknown-provider|set=admin-but-denied|required=incomplete-permission",
  "covers|chain=unknown-provider|set=admin-system|required=incomplete-object",
  "covers|chain=unknown-provider|set=admin-system|required=incomplete-permission",
  "covers|chain=unknown-provider|set=execute-any|required=incomplete-object",
];

function check(rows: Record<string, unknown>) {
  const next = sorted(rows);
  if (process.env.UPDATE_GOLDEN === "1") {
    // The declared rows are the answers of the code BEFORE the move: a refresh must keep what the fixture already
    // stores for them, or the normal check ("before" is true / throws:?:) could never pass again.
    if (existsSync(GOLDEN_PATH)) {
      const stored = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
      for (const key of [...DECLARED_CHANGES, ...DECLARED_COVERS_CHANGES]) {
        if (key in stored) next[key] = stored[key];
      }
    }
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(sorted(next), null, 2)}\n`);
    return;
  }
  expect(existsSync(GOLDEN_PATH)).toBe(true);
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
  // A declared row: the old code failed in the schema of the context, the new code refuses as PERMISSION_DENIED.
  for (const key of DECLARED_CHANGES) {
    expect(String(golden[key]).startsWith("throws:?:")).toBe(true);
    expect(String(next[key]).startsWith("throws:PERMISSION_DENIED:Capability not granted by parent context:")).toBe(
      true,
    );
    delete golden[key];
    delete next[key];
  }
  for (const key of DECLARED_COVERS_CHANGES) {
    expect(golden[key]).toBe("true");
    expect(next[key]).toBe("false");
    delete golden[key];
    delete next[key];
  }
  expect(next).toEqual(golden);
}

describe("automation and delegation decisions: the golden of the code before they move behind the source", () => {
  it("answers every question the same under every provider chain", () => {
    const rows: Record<string, unknown> = {};

    for (const chain of CHAINS) {
      setChain(chain.value);

      // assertShellAutomationAuthorized: with an agent, without an agent, and with no context at all.
      for (const set of SETS) {
        for (const agent of ["ops", undefined] as const) {
          const context = record(agent, set.capabilities);
          const result = outcome(() =>
            runWithContext(toolContext(context), () => assertShellAutomationAuthorized("cron add")),
          );
          rows[`shell|chain=${chain.name}|set=${set.name}|agent=${agent ?? "none"}`] = result;
        }
      }
      rows[`shell|chain=${chain.name}|no-context`] = outcome(() =>
        runWithContext(toolContext(undefined), () => assertShellAutomationAuthorized("cron add")),
      );

      // capabilitySetCovers: an explicit set against every required list.
      for (const set of SETS) {
        for (const required of REQUIRED) {
          rows[`covers|chain=${chain.name}|set=${set.name}|required=${required.name}`] = outcome(() =>
            capabilitySetCovers(set.capabilities, required.required),
          );
        }
      }

      // scopeCronShellCapabilities: which allowlisted commands the agent may run.
      for (const set of SETS) {
        rows[`cron-shell|chain=${chain.name}|set=${set.name}`] = outcome(() =>
          scopeCronShellCapabilities(set.capabilities).map(
            (entry) => `${entry.permission}:${entry.objectType}:${entry.objectId}`,
          ),
        );
      }

      // issueRuntimeContext: a child gets only what the parent holds; an identity delegation needs admin:system:*.
      for (const set of SETS) {
        for (const asked of REQUIRED) {
          rows[`issue|chain=${chain.name}|parent=${set.name}|asks=${asked.name}`] = outcome(() =>
            issueRuntimeContext({
              parent: record("ops", set.capabilities),
              cliName: "golden",
              capabilities: asked.required,
            }).capabilities.map((entry) => `${entry.permission}:${entry.objectType}:${entry.objectId}`),
          );
        }
        rows[`issue-identity|chain=${chain.name}|parent=${set.name}`] = outcome(
          () =>
            issueRuntimeContext({
              parent: record("ops", set.capabilities),
              cliName: "golden",
              identity: { agentId: "other" },
            }).agentId,
        );
        rows[`issue-identity-blank|chain=${chain.name}|parent=${set.name}`] = outcome(
          () =>
            issueRuntimeContext({
              parent: record("ops", set.capabilities),
              cliName: "golden",
              identity: { agentId: "  " },
            }).agentId,
        );
      }

      // isScopeEnforced: an issued context with and without an agent, and the local operator (no context, no agent).
      for (const set of SETS) {
        for (const agent of ["ops", undefined] as const) {
          rows[`scope|chain=${chain.name}|set=${set.name}|agent=${agent ?? "none"}`] = outcome(() =>
            isScopeEnforced({ context: record(agent, set.capabilities), ...(agent ? { agentId: agent } : {}) }),
          );
        }
        rows[`scope|chain=${chain.name}|set=${set.name}|context-without-agent-and-scope-agent`] = outcome(() =>
          isScopeEnforced({ context: record(undefined, set.capabilities), agentId: "ops" }),
        );
      }
    }

    // The scope of a command can carry an agent the issued context does not: the check merges the context's own agent
    // first and the scope's after. The agent "main" holds the chat-only profile here (a ceiling), so the merge could change the
    // answer for a context that holds more than that ceiling.
    dbUpdateAgent("main", { defaults: { runtimePermissions: { profile: "chat-only" } } });
    for (const chain of CHAINS) {
      setChain(chain.value);
      for (const set of [SETS[0]!, SETS[2]!, SETS[3]!]) {
        for (const [label, contextAgent, scopeAgent] of [
          ["context-agent", "main", undefined],
          ["scope-agent", undefined, "main"],
          ["both-agents", "main", "ops"],
          ["context-agent-over-scope-agent", "ops", "main"],
        ] as const) {
          rows[`scope-agent|chain=${chain.name}|set=${set.name}|${label}`] = outcome(() =>
            isScopeEnforced({
              context: record(contextAgent, set.capabilities),
              ...(scopeAgent ? { agentId: scopeAgent } : {}),
            }),
          );
        }
      }
    }

    setChain(null);
    check(rows);
  });
});
