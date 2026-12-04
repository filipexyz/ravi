import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { createRuntimeContext, issueRuntimeContext, revokeRuntimeContext } from "../runtime/context-registry.js";
import type { ContextCapability, ContextRecord } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { receiptPath } from "./store/receipts.js";
import {
  flushPermissionAuditEvents,
  listPermissionDenials,
  setPermissionAuditPublisherForTest,
} from "../permissions/denials.js";
import {
  assertCanRunAppOperation,
  assertCanUseApp,
  canExecuteApp,
  canUseApp,
  filterVisibleAppManifests,
} from "./permissions.js";

let stateDir: string | null = null;
let auditEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];

const AGENT_CONTEXT: ToolContext = { agentId: "dev" };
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

function appCapability(permission: string, appId: string): ContextCapability {
  return { permission, objectType: "app", objectId: appId };
}

function contextWith(capabilities: ContextCapability[]): ToolContext {
  const context: ContextRecord = {
    contextId: "ctx_apps_permissions",
    contextKey: "ctx_key_apps_permissions",
    kind: "test-runtime",
    agentId: "dev",
    capabilities,
    metadata: {},
    createdAt: 0,
  };
  return { agentId: "dev", context };
}

/** A context issued with no agent anywhere: not on the tool context and not on the record (the voice device key). */
function contextWithNoAgent(capabilities: ContextCapability[]): ToolContext {
  const { agentId: _recordAgent, ...record } = contextWith(capabilities).context as ContextRecord;
  return { context: record as ContextRecord };
}

describe("app permission gate", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-app-permissions-test-");
    auditEvents = [];
    setPermissionAuditPublisherForTest(async (topic, data) => {
      auditEvents.push({ topic, data });
    });
    for (const key of CONTEXT_ENV_KEYS) delete process.env[key];
  });

  afterEach(async () => {
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    for (const key of CONTEXT_ENV_KEYS) {
      const value = originalContextEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("allows everything for a direct operator with no agent principal", () => {
    expect(canUseApp("apps")).toBe(true);
    expect(canExecuteApp("apps")).toBe(true);
  });

  it("hides a store app from an agent that holds a wildcard grant, and not from a context with no agent", () => {
    // An install receipt that cannot be read fails closed: the app stays hidden from agents (spec apps/store).
    const path = receiptPath("blog");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not a receipt");
    const wildcard = [appCapability("use", "*"), appCapability("execute", "*")];
    runWithContext(contextWith(wildcard), () => {
      expect(canUseApp("blog")).toBe(false);
      expect(canExecuteApp("blog")).toBe(false);
      // An app that is not a store app is not hidden by it.
      expect(canUseApp("alpha")).toBe(true);
    });
    // The gate is about which AGENT an app is exposed to: a context issued with no agent has none to be exposed to and
    // is judged by what it carries, as before.
    runWithContext(contextWithNoAgent(wildcard), () => {
      expect(canUseApp("blog")).toBe(true);
    });
  });

  it("a context issued with no agent (the voice device key) gets the apps it carries, not every app", () => {
    runWithContext(contextWithNoAgent([appCapability("use", "alpha")]), () => {
      expect(canUseApp("alpha")).toBe(true);
      expect(canUseApp("beta")).toBe(false);
      expect(canExecuteApp("alpha")).toBe(false);
      expect(filterVisibleAppManifests([{ id: "alpha" }, { id: "beta" }] as never).map((record) => record.id)).toEqual([
        "alpha",
      ]);
    });
    // And with nothing in it, it gets none: before, it was read as the local operator and got them all.
    runWithContext(contextWithNoAgent([]), () => {
      expect(canUseApp("alpha")).toBe(false);
      expect(canExecuteApp("alpha")).toBe(false);
    });
  });

  it("denies an agent with no app grant (fail closed)", () => {
    runWithContext(AGENT_CONTEXT, () => {
      expect(canUseApp("apps")).toBe(false);
      expect(canExecuteApp("apps")).toBe(false);
      expect(() => assertCanUseApp("apps")).toThrow("App not found: apps");
    });
  });

  it("lets the apps app list what its caller can see, not what its own credential holds", () => {
    // `apps.list` runs `ravi apps list` under a child credential that carries only the app's own `context.allow`
    // (`execute:group:apps`), so a per-app `use:app:<id>` check against the child hid every app.
    const parent = createRuntimeContext({
      kind: "test-runtime",
      agentId: "main",
      capabilities: [
        appCapability("use", "alpha"),
        appCapability("use", "apps"),
        { permission: "execute", objectType: "group", objectId: "apps" },
      ],
    });
    const child = issueRuntimeContext({
      parent,
      cliName: "app:apps",
      kind: "app-runtime",
      capabilities: [{ permission: "execute", objectType: "group", objectId: "apps" }],
      inheritCapabilities: false,
      metadata: { appId: "apps", operationId: "apps.list", source: "app-router" },
    });
    runWithContext({ agentId: "main", context: child }, () => {
      expect(canUseApp("alpha")).toBe(true);
      expect(canUseApp("apps")).toBe(true);
      // The caller's own limits still apply: no grant on `beta`, no visibility for the child either.
      expect(canUseApp("beta")).toBe(false);
      expect(canExecuteApp("alpha")).toBe(false);
    });
  });

  it("stops borrowing the parent's discovery once the apps child is revoked", () => {
    const parent = createRuntimeContext({
      kind: "test-runtime",
      agentId: "main",
      capabilities: [appCapability("use", "alpha"), { permission: "execute", objectType: "group", objectId: "apps" }],
    });
    const child = issueRuntimeContext({
      parent,
      cliName: "app:apps",
      kind: "app-runtime",
      capabilities: [{ permission: "execute", objectType: "group", objectId: "apps" }],
      inheritCapabilities: false,
      metadata: { appId: "apps", operationId: "apps.list", source: "app-router" },
    });
    runWithContext({ agentId: "main", context: child }, () => {
      expect(canUseApp("alpha")).toBe(true);
      revokeRuntimeContext(child.contextId, { reason: "test" });
      expect(canUseApp("alpha")).toBe(false);
      expect(() => assertCanRunAppOperation("alpha", "list", false)).toThrow(/requires use on app:alpha/);
    });
  });

  describe("the apps-child rule borrows only `use`, only for the apps app's app-runtime child", () => {
    const groupApps = { permission: "execute", objectType: "group", objectId: "apps" };

    function parentWithBetaAndAlpha() {
      return createRuntimeContext({
        kind: "test-runtime",
        agentId: "main",
        capabilities: [appCapability("use", "beta"), appCapability("execute", "alpha"), groupApps],
      });
    }

    function childOf(parent: ContextRecord, kind: string, appId: string) {
      return issueRuntimeContext({
        parent,
        cliName: `app:${appId}`,
        kind,
        capabilities: [groupApps],
        inheritCapabilities: false,
        metadata: { appId, operationId: `${appId}.run`, source: "app-router" },
      });
    }

    it("does not lend the parent to another app's child", () => {
      const child = childOf(parentWithBetaAndAlpha(), "app-runtime", "other");
      runWithContext({ agentId: "main", context: child }, () => {
        expect(canUseApp("beta")).toBe(false);
      });
    });

    it("does not lend the parent to a non-app-runtime child that names the apps app", () => {
      const child = childOf(parentWithBetaAndAlpha(), "cli-runtime", "apps");
      runWithContext({ agentId: "main", context: child }, () => {
        expect(canUseApp("beta")).toBe(false);
      });
    });

    it("lends `use` to the apps child and never `execute`", () => {
      const child = childOf(parentWithBetaAndAlpha(), "app-runtime", "apps");
      runWithContext({ agentId: "main", context: child }, () => {
        expect(canUseApp("beta")).toBe(true);
        expect(canExecuteApp("alpha")).toBe(false);
      });
    });
  });

  it("separates use from execute", () => {
    runWithContext(contextWith([appCapability("use", "apps")]), () => {
      expect(canUseApp("apps")).toBe(true);
      // use does not imply execute (mutating)
      expect(canExecuteApp("apps")).toBe(false);
    });
  });

  it("grants mutating operations only with execute", () => {
    runWithContext(contextWith([appCapability("execute", "apps")]), () => {
      expect(canExecuteApp("apps")).toBe(true);
      expect(() => assertCanRunAppOperation("apps", "do-thing", true)).not.toThrow();
    });
  });

  it("requires use for non-mutating ops and execute for mutating ops", () => {
    runWithContext(contextWith([appCapability("use", "apps")]), () => {
      expect(() => assertCanRunAppOperation("apps", "list", false)).not.toThrow();
      expect(() => assertCanRunAppOperation("apps", "delete", true)).toThrow(/requires execute on app:apps/);
    });
  });

  it("records and emits app permission denies", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    runWithContext(contextWith([appCapability("use", "apps")]), () => {
      expect(() => assertCanRunAppOperation("apps", "delete", true)).toThrow(/requires execute on app:apps/);
    });
    await flushPermissionAuditEvents();

    expect(auditEvents).toEqual([
      {
        topic: "ravi.audit.denied",
        data: expect.objectContaining({
          type: "scope",
          agentId: "dev",
          denied: "app:apps",
          blockType: "app_permission_missing_grant",
          denialId: expect.any(Number),
          context: expect.objectContaining({
            contextId: "ctx_apps_permissions",
          }),
        }),
      },
    ]);
    expect(listPermissionDenials({ subjectType: "agent", subjectId: "dev", resolved: false })).toContainEqual(
      expect.objectContaining({
        relation: "execute",
        objectType: "app",
        objectId: "apps",
        notifiedAt: expect.any(Number),
      }),
    );
  });

  it("normalizes the app id before checking", () => {
    runWithContext(contextWith([appCapability("use", "music/player")]), () => {
      // mixed case + whitespace resolves to the normalized grant
      expect(canUseApp("  Music/Player ")).toBe(true);
    });
  });

  it("honors a wildcard app grant", () => {
    runWithContext(contextWith([appCapability("use", "*")]), () => {
      expect(canUseApp("apps")).toBe(true);
      expect(canUseApp("music/player")).toBe(true);
    });
  });

  it("filters discovery to visible apps", () => {
    const records = [
      { id: "apps", manifest: { id: "apps" } },
      { id: "secret", manifest: { id: "secret" } },
    ] as any;
    runWithContext(contextWith([appCapability("use", "apps")]), () => {
      const visible = filterVisibleAppManifests(records);
      expect(visible.map((r: { id: string }) => r.id)).toEqual(["apps"]);
    });
  });

  it("enforces against a delegated runtime context snapshot", () => {
    const delegated: ToolContext = {
      agentId: "dev",
      context: {
        contextId: "ctx_d",
        contextKey: "rctx_d",
        kind: "turn-runtime",
        agentId: "dev",
        capabilities: [{ permission: "use", objectType: "app", objectId: "apps" }],
        metadata: { authorityMode: "delegated" },
        createdAt: 0,
      } as any,
    };
    runWithContext(delegated, () => {
      expect(canUseApp("apps")).toBe(true);
      expect(canExecuteApp("apps")).toBe(false);
      expect(canUseApp("secret")).toBe(false);
    });
  });
});
