import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVAL_TEST_SLACK_OWNER_PHONE, seedApprovalContact } from "../../approval/test-support.js";
import { ed25519PublicKeyFromPrivatePem, verifyDetachedSignature } from "../../apps/store/trust.js";
import { getBridgeStore } from "../../bridge/store.js";
import { addContactTag } from "../../contacts.js";
import { setPermissionAuditPublisherForTest } from "../../permissions/denials.js";
import {
  decideGrantRequest,
  registerGrantApprovalAdapter,
  resetGrantApprovalAdaptersForTest,
} from "../../permissions/grant-requests/service.js";
import { getGrantRequest } from "../../permissions/grant-requests/store.js";
import { buildRouteTable } from "../../sdk/gateway/route-table.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext } from "../context.js";
import { getRegistry } from "../registry-snapshot.js";
import { AppsIndexCommands } from "./apps-store.js";
import { BridgeCommands } from "./bridge.js";

let stateDir: string;
const oldCwd = process.cwd();
const oldStateDir = process.env.RAVI_STATE_DIR;

async function inTurn<T>(fn: () => T): Promise<Awaited<T>> {
  return await runWithContext({ transport: "gateway", agentId: "nba", sessionName: "nba-dm" }, fn);
}

describe("bridge and apps index sign are no longer CLI-only", () => {
  it("are gateway routes with declared returns, so the SDK and every turn reach them", () => {
    const registry = getRegistry();
    const table = buildRouteTable(registry);
    for (const [name, path] of [
      ["bridge.init", "/api/v1/bridge/init"],
      ["bridge.enroll", "/api/v1/bridge/enroll"],
      ["bridge.revoke", "/api/v1/bridge/revoke"],
      ["apps.index.sign", "/api/v1/apps/index/sign"],
    ] as const) {
      const command = registry.commands.find((entry) => entry.fullName === name);
      expect(command?.cliOnly).not.toBe(true);
      expect(command?.returns).toBeDefined();
      expect(table.byPath.has(path)).toBe(true);
    }
  });
});

describe("from a turn, apps index sign asks the owner instead of refusing", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  const delivered: string[] = [];

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-owner-command-cli-");
    process.chdir(stateDir);
    process.env.RAVI_STATE_DIR = stateDir;
    setPermissionAuditPublisherForTest(async () => {});
    owner = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Owner", tags: ["permission.admin"] });
    addContactTag(owner.id, "permission-owner");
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
    getBridgeStore().close();
    process.chdir(oldCwd);
    if (oldStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = oldStateDir;
    await cleanupIsolatedRaviState(stateDir);
  });

  it("the turn gets a pending request; the owner's approval writes the signature", async () => {
    const repo = join(stateDir, "repo");
    mkdirSync(repo, { recursive: true });
    const file = join(repo, "blocklist.json");
    writeFileSync(file, '{"serial":1}\n');
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const key = join(stateDir, "block.pem");
    writeFileSync(key, pem);

    const result = await inTurn(() => new AppsIndexCommands().sign(file, key, true, true));
    expect(result).toMatchObject({
      status: "pending",
      profile: "owner-command",
      command: "apps.index.sign",
      target: file,
    });
    if (!result || !("requestId" in result)) throw new Error("expected a pending request");
    expect(delivered).toEqual([result.requestId]);
    expect(existsSync(`${file}.sig`)).toBe(false);

    const decided = decideGrantRequest({
      requestId: result.requestId,
      decision: "approve",
      actor: { channel: "whatsapp", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
      deliveredTo: owner.id,
    });
    expect(decided.kind).toBe("decided");
    expect(getGrantRequest(result.requestId)).toMatchObject({ status: "approved", outcome: "applied" });
    const signature = readFileSync(`${file}.sig`, "utf8").trim();
    expect(verifyDetachedSignature(readFileSync(file), signature, [ed25519PublicKeyFromPrivatePem(pem)])).toBe(true);
  });

  it("bridge init runs from a turn and returns the public material only", async () => {
    const result = await inTurn(() => new BridgeCommands().init(true));
    expect(Object.keys(result).sort()).toEqual(["publicKey", "runtimeId", "success"]);
    expect(String(result.publicKey)).toContain("PUBLIC KEY");
    expect(delivered).toEqual([]);
  });
});
