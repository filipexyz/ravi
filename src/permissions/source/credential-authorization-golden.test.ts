// The golden of the credential broker's capability check: before a connection's secret is read, the caller must hold,
// in BOTH the context it was issued and the live ceiling of its agent, `use credential <provider>:<connection>` and
// `execute <provider> <action>`. Taken from the code as it is (PR 1d-2 of the permission source) and kept byte for byte
// by the change that moves those two checks behind the source. A byte of difference is a key that could be used and
// cannot, or the reverse: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWithContext } from "../../cli/context.js";
import { authorizeCredentialUse } from "../../credentials/authorization.js";
import {
  dbCreateAgent,
  dbDeleteAgent,
  dbDeleteSetting,
  dbSetSetting,
  dbUpdateAgent,
  type ContextCapability,
  type ContextRecord,
} from "../../router/router-db.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
import { getSnapshotPermissionSource } from "./local-snapshot.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "credential-authorization.golden.json");
const AGENT = "cred-golden-agent";
const PROVIDER = "fixtureapi";
const CONNECTION = "fixture";

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
});
const USE = cap("use", "credential", `${PROVIDER}:${CONNECTION}`);
const READ = cap("execute", PROVIDER, "auth.check");
const WRITE = cap("execute", PROVIDER, "chat.postMessage");

/** What a context was issued, and what the live ceiling of the agent holds: the same kinds of sets for both. */
const SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "none", capabilities: [] },
  { name: "use-only", capabilities: [USE] },
  { name: "read-only", capabilities: [READ] },
  { name: "use+read", capabilities: [USE, READ] },
  { name: "use+read+write", capabilities: [USE, READ, WRITE] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  { name: "any-action", capabilities: [USE, cap("execute", PROVIDER, "*")] },
  { name: "denied-read", capabilities: [USE, READ, cap("deny_execute", PROVIDER, "auth.check")] },
];

/** The last one is a half-asked capability (an empty action): the source refuses an incomplete candidate. */
const ACTIONS = ["auth.check", "chat.postMessage", ""];

/** The provider chain is configurable; the two checks over explicit sets must not depend on it. */
const CHAINS: ReadonlyArray<{ name: string; value: string | null }> = [
  { name: "default", value: null },
  { name: "unknown-provider", value: "no-such-provider" },
];

const ENV_KEYS = ["RAVI_CONTEXT_KEY", "RAVI_AGENT_ID", "RAVI_SESSION_KEY", "RAVI_SESSION_NAME"] as const;
const originalEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-credential-authorization-golden-");
  for (const key of ENV_KEYS) delete process.env[key];
  dbCreateAgent({ id: AGENT, cwd: stateDir });
});

afterEach(async () => {
  dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setLiveCeiling(capabilities: ContextCapability[]) {
  dbUpdateAgent(AGENT, { defaults: { runtimePermissions: { profile: "explicit-only", capabilities } } });
}

function issue(capabilities: ContextCapability[], extra: Partial<ContextRecord> = {}): ContextRecord {
  return createRuntimeContext({ kind: "turn-runtime", agentId: AGENT, capabilities, ...extra });
}

/** The code and message the broker raises, or "allowed": what the caller of the broker sees. */
function outcome(context: ContextRecord, action: string): string {
  try {
    runWithContext({ context, contextId: context.contextId, agentId: AGENT, transport: "tool" }, () =>
      authorizeCredentialUse({ provider: PROVIDER, connection: CONNECTION, action }),
    );
    return "allowed";
  } catch (error) {
    // The message too: the two denials of the broker share a code, and which check said no is part of the answer.
    return `${(error as { code?: string }).code ?? `error:${(error as Error).name}`}: ${(error as Error).message}`;
  }
}

describe("credential broker authorization check (golden)", () => {
  it("matches the golden for every issued set, live ceiling, action and provider chain", () => {
    const rows: Record<string, string> = {};
    for (const chain of CHAINS) {
      if (chain.value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
      else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, chain.value);
      for (const ceiling of SETS) {
        setLiveCeiling(ceiling.capabilities);
        for (const issued of SETS) {
          const context = issue(issued.capabilities);
          for (const action of ACTIONS)
            rows[`chain=${chain.name}|issued=${issued.name}|ceiling=${ceiling.name}|action=${action || "<empty>"}`] =
              outcome(context, action);
        }
      }
    }
    dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
    setLiveCeiling([USE, READ]);
    // The callers that must never reach the capability check: an agent that is gone, and an actor that is not a contact.
    rows["caller|agent-gone"] = (() => {
      const context = issue([USE, READ]);
      dbDeleteAgent(AGENT);
      const result = outcome(context, "auth.check");
      dbCreateAgent({ id: AGENT, cwd: stateDir! });
      return result;
    })();
    rows["caller|missing-contact"] = outcome(
      issue([USE, READ], { metadata: { actorResolution: "missing_contact" } }),
      "auth.check",
    );
    if (process.env.UPDATE_GOLDEN === "1") writeFileSync(GOLDEN_PATH, `${JSON.stringify(rows, null, 2)}\n`);
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(rows).toEqual(JSON.parse(readFileSync(GOLDEN_PATH, "utf8")));
  });

  it("refuses an empty action itself, without asking the source and so without counting a failure of the source", () => {
    setLiveCeiling([cap("admin", "system", "*")]);
    const context = issue([cap("admin", "system", "*")]);
    const failuresBefore = getSnapshotPermissionSource().status().failures;
    expect(outcome(context, "")).toBe("authorization_denied: Credential capability denied.");
    expect(getSnapshotPermissionSource().status().failures).toBe(failuresBefore);
  });
});
