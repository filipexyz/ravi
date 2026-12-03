import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVAL_TEST_SLACK_OWNER_PHONE, seedApprovalContact } from "../../approval/test-support.js";
import { addContactTag } from "../../contacts.js";
import { getAppManifest } from "../../apps/service.js";
import { readReceipt } from "../../apps/store/receipts.js";
import { isAppTrusted } from "../../apps/trust.js";
import { setPermissionAuditPublisherForTest } from "../../permissions/denials.js";
import {
  decideGrantRequest,
  registerGrantApprovalAdapter,
  resetGrantApprovalAdaptersForTest,
} from "../../permissions/grant-requests/service.js";
import { getGrantRequest } from "../../permissions/grant-requests/store.js";
import { dbCreateAgent } from "../../router/router-db.js";
import { buildRouteTable } from "../../sdk/gateway/route-table.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext } from "../context.js";
import { getRegistry } from "../registry-snapshot.js";
import { AppsCommands } from "./apps.js";
import { AppsStoreCommands } from "./apps-store.js";

let stateDir: string;
const oldCwd = process.cwd();
const oldStateDir = process.env.RAVI_STATE_DIR;

function manifest(id: string) {
  return {
    schema: "ravi.app/v1",
    id,
    name: "NBA query",
    version: "1.0.0",
    description: "Fixture",
    interfaces: { cli: { command: "ravi pages", json: true } },
    context: { allow: [] },
    operations: {
      [`${id}.read`]: { interface: "cli", command: "ravi pages published --json {args}", mutating: false },
    },
    permissions: { required: [], optional: [], mutating: [] },
    sandbox: { callableFromRestrictedTurns: true },
  };
}

function writeApp(dir: string, id: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ravi.app.json"), `${JSON.stringify(manifest(id), null, 2)}\n`);
}

/** A turn of the NBA agent, as the gateway runs it. */
async function inTurn<T>(fn: () => T): Promise<Awaited<T>> {
  return await runWithContext({ transport: "gateway", agentId: "nba", sessionName: "nba-dm" }, fn);
}

describe("apps trust and install are no longer CLI-only", () => {
  it("both are gateway routes, so the SDK and every turn reach them", () => {
    const registry = getRegistry();
    const table = buildRouteTable(registry);
    for (const name of [
      "apps.trust",
      "apps.install",
      "apps.allow",
      "apps.update",
      "apps.rollback",
      "apps.untrust",
      "apps.uninstall",
      "apps.revoke",
    ]) {
      const command = registry.commands.find((entry) => entry.fullName === name);
      expect(command?.cliOnly).not.toBe(true);
      expect(command?.returns).toBeDefined();
    }
    expect(table.byPath.has("/api/v1/apps/trust")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/install")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/untrust")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/uninstall")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/revoke")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/allow")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/update")).toBe(true);
    expect(table.byPath.has("/api/v1/apps/rollback")).toBe(true);
    // The SDK says --agent is required for revoke and allow, as the handlers do.
    for (const name of ["apps.revoke", "apps.allow"]) {
      expect(registry.commands.find((entry) => entry.fullName === name)?.requiredAnyOfOptions).toEqual(["agent"]);
    }
  });
});

describe("from a turn, apps trust and install ask the owner instead of refusing", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  const delivered: string[] = [];

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-apps-owner-request-");
    process.chdir(stateDir);
    process.env.RAVI_STATE_DIR = stateDir;
    setPermissionAuditPublisherForTest(async () => {});
    owner = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Owner", tags: ["permission.admin"] });
    addContactTag(owner.id, "permission-owner");
    dbCreateAgent({ id: "nba", cwd: stateDir });
    delivered.length = 0;
    registerGrantApprovalAdapter({
      channel: "whatsapp",
      listReachableContacts: () => [{ contactId: owner.id, address: {} }],
      deliver: async ({ request }) => {
        delivered.push(request.id);
        return { ref: { messageId: `m-${delivered.length}` } };
      },
    });
  });

  afterEach(async () => {
    resetGrantApprovalAdaptersForTest();
    setPermissionAuditPublisherForTest();
    process.chdir(oldCwd);
    if (oldStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = oldStateDir;
    await cleanupIsolatedRaviState(stateDir);
  });

  const approve = (requestId: string) =>
    decideGrantRequest({
      requestId,
      decision: "approve",
      actor: { channel: "whatsapp", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
      deliveredTo: owner.id,
    });

  it("apps trust: the turn gets a pending request; the owner's 'aprovo' trusts the manifest", async () => {
    writeApp(join(stateDir, "src/apps/nba"), "nba");
    const result = await inTurn(() => new AppsCommands().trust("nba", true, true));
    expect(result).toMatchObject({ status: "pending", profile: "app-trust", app: "nba" });
    if (!("requestId" in result)) throw new Error("expected a pending request");
    expect(delivered).toEqual([result.requestId]);
    expect(isAppTrusted(getAppManifest("nba"))).toBe(false);

    expect(approve(result.requestId).kind).toBe("decided");
    expect(getGrantRequest(result.requestId)).toMatchObject({ status: "approved", outcome: "applied" });
    expect(isAppTrusted(getAppManifest("nba"))).toBe(true);
  });

  it("apps install --from --allow --trust: one owner approval installs, shows and trusts", async () => {
    const folder = join(stateDir, "incoming/nba-query-app");
    writeApp(folder, "nba");
    const result = await inTurn(() =>
      new AppsStoreCommands().install(undefined, undefined, folder, false, "nba", true, true, true),
    );
    expect(result).toMatchObject({ status: "pending", profile: "app-install", app: "nba" });
    if (!result || !("requestId" in result)) throw new Error("expected a pending request");
    expect(readReceipt("nba")).toBeNull();

    expect(approve(result.requestId).kind).toBe("decided");
    expect(getGrantRequest(result.requestId)).toMatchObject({ status: "approved", outcome: "applied" });
    expect(readReceipt("nba")?.exposedTo).toEqual(["nba"]);
    expect(isAppTrusted(getAppManifest("nba"))).toBe(true);
  }, 30_000);

  it("revoke and uninstall only take power away: a turn runs them directly, nobody is asked", async () => {
    const folder = join(stateDir, "incoming/nba-reduce");
    writeApp(folder, "nba");
    await new AppsStoreCommands().install(undefined, undefined, folder, false, "nba", false, true, true);
    expect(readReceipt("nba")?.exposedTo).toEqual(["nba"]);
    const store = new AppsStoreCommands();
    // A turn learns only what it changed, not which agents still see the app.
    expect(await inTurn(() => store.revoke("nba", "nba", true))).toEqual({ id: "nba", agent: "nba", changed: true });
    expect(await inTurn(() => store.uninstall("nba", true))).toMatchObject({ uninstalled: true, id: "nba" });
    expect(readReceipt("nba")).toBeNull();
    expect(delivered).toEqual([]);
  }, 30_000);

  it("apps allow: the turn gets a pending request; the owner's approval shows the app to that agent", async () => {
    const folder = join(stateDir, "incoming/nba-allow");
    writeApp(folder, "nba");
    await new AppsStoreCommands().install(undefined, undefined, folder, false, undefined, false, true, true);
    expect(readReceipt("nba")?.exposedTo).toEqual([]);
    const result = await inTurn(() => new AppsStoreCommands().allow("nba", "nba", true, true));
    expect(result).toMatchObject({ status: "pending", profile: "app-allow", app: "nba" });
    if (!result || !("requestId" in result)) throw new Error("expected a pending request");
    expect(delivered).toEqual([result.requestId]);
    expect(readReceipt("nba")?.exposedTo).toEqual([]);

    expect(approve(result.requestId).kind).toBe("decided");
    expect(getGrantRequest(result.requestId)).toMatchObject({ status: "approved", outcome: "applied" });
    expect(readReceipt("nba")?.exposedTo).toEqual(["nba"]);
  }, 30_000);

  it("from the operator's terminal, apps allow applies directly", async () => {
    const folder = join(stateDir, "incoming/nba-allow-terminal");
    writeApp(folder, "nba");
    await new AppsStoreCommands().install(undefined, undefined, folder, false, undefined, false, true, true);
    const result = await new AppsStoreCommands().allow("nba", "nba", true, true);
    expect(result).toMatchObject({ id: "nba", agent: "nba", changed: true, exposedTo: ["nba"] });
    expect(delivered).toEqual([]);
  }, 30_000);

  it("apps rollback: the turn gets a pending request; the owner's approval goes back to the kept version", async () => {
    const folder = join(stateDir, "incoming/nba-rollback");
    writeApp(folder, "nba");
    const store = new AppsStoreCommands();
    await store.install(undefined, undefined, folder, false, undefined, false, true, true);
    writeFileSync(
      join(folder, "ravi.app.json"),
      `${JSON.stringify({ ...manifest("nba"), version: "1.1.0" }, null, 2)}\n`,
    );
    await store.install(undefined, undefined, folder, false, undefined, false, true, true);
    expect(readReceipt("nba")?.version).toBe("1.1.0");

    const result = await inTurn(() => store.rollback("nba", true, true));
    expect(result).toMatchObject({ status: "pending", profile: "app-install", app: "nba" });
    if (!result || !("requestId" in result)) throw new Error("expected a pending request");
    expect(readReceipt("nba")?.version).toBe("1.1.0");

    expect(approve(result.requestId).kind).toBe("decided");
    expect(getGrantRequest(result.requestId)).toMatchObject({ status: "approved", outcome: "applied" });
    expect(readReceipt("nba")?.version).toBe("1.0.0");
  }, 30_000);

  it("apps update from a turn on an app installed from a folder says so, and nobody is asked", async () => {
    const folder = join(stateDir, "incoming/nba-update");
    writeApp(folder, "nba");
    await new AppsStoreCommands().install(undefined, undefined, folder, false, undefined, false, true, true);
    await expect(
      inTurn(() => new AppsStoreCommands().update("nba", undefined, false, true, true)),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(delivered).toEqual([]);
  }, 30_000);

  it("without --execute a turn sees the plan and who would be asked, and nobody is asked", async () => {
    writeApp(join(stateDir, "src/apps/nba"), "nba");
    await expect(inTurn(() => new AppsCommands().trust("nba", true, false))).rejects.toMatchObject({ exitCode: 3 });
    expect(delivered).toEqual([]);
  });

  it("from the operator's terminal, install --allow --trust applies directly", async () => {
    const folder = join(stateDir, "incoming/nba-terminal");
    writeApp(folder, "nba");
    const result = await new AppsStoreCommands().install(undefined, undefined, folder, false, "nba", true, true, true);
    expect(result).toMatchObject({ installed: true, id: "nba", exposedTo: ["nba"], trusted: true });
    expect(delivered).toEqual([]);
  }, 30_000);
});
