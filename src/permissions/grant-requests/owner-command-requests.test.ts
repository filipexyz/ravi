import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { buildAppsIndexSignPlan } from "../../apps/store/sign-owner-command.js";
import { ed25519PublicKeyFromPrivatePem, verifyDetachedSignature } from "../../apps/store/trust.js";
import { runtimeIdentity } from "../../bridge/auth.js";
import { buildBridgeEnrollPlan, buildBridgeRevokePlan } from "../../bridge/owner-commands.js";
import { bridgeStateDir, getBridgeStore } from "../../bridge/store.js";
import { addContactTag } from "../../contacts.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { describeOwnerPlan } from "./describe-app.js";
import {
  GRANT_REQUEST_TTL_MS,
  decideGrantRequest,
  requestGrant,
  type GrantRequestServiceDependencies,
} from "./service.js";
import type { GrantApprovalChannelAdapter, OwnerCommandGrantPlan, ReachableContact } from "./types.js";

let stateDir: string;
let nowMs = 1_000_000;
const oldCwd = process.cwd();
const oldStateDir = process.env.RAVI_STATE_DIR;

function fakeAdapter(reachable: ReachableContact[]): GrantApprovalChannelAdapter & { delivered: string[] } {
  const delivered: string[] = [];
  return {
    channel: "chan-a",
    delivered,
    listReachableContacts: () => reachable,
    deliver: async ({ contactId }) => {
      delivered.push(contactId);
      return { ref: { messageId: `m-${delivered.length}` } };
    },
  };
}

function deps(adapters: GrantApprovalChannelAdapter[]): GrantRequestServiceDependencies {
  return { now: () => nowMs, adapters: () => adapters, ttlMs: GRANT_REQUEST_TTL_MS };
}

describe("operator commands a turn asks the owner to run", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  let otherAdmin: ReturnType<typeof seedApprovalContact>;
  let adapter: ReturnType<typeof fakeAdapter>;
  const requester = { agentId: "nba", sessionName: "nba-dm", channel: "whatsapp" };
  const as = (phone: string) => ({ channel: "whatsapp", senderId: phone });
  const decide = (requestId: string, phone: string, deliveredTo: string) =>
    decideGrantRequest({ requestId, decision: "approve", actor: as(phone), deliveredTo }, deps([adapter]));
  const approve = (requestId: string) => {
    const decided = decide(requestId, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
    if (decided.kind !== "decided") throw new Error(`not decided: ${decided.kind}`);
    return decided.request;
  };

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-owner-commands-");
    process.chdir(stateDir);
    process.env.RAVI_STATE_DIR = stateDir;
    setPermissionAuditPublisherForTest(async () => {});
    nowMs = 1_000_000;
    owner = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Owner", tags: ["permission.admin"] });
    addContactTag(owner.id, "permission-owner");
    otherAdmin = seedApprovalContact({
      phone: APPROVAL_TEST_SUPERADMIN_PHONE,
      name: "Admin",
      tags: ["permission.admin"],
    });
    adapter = fakeAdapter([
      { contactId: owner.id, address: {} },
      { contactId: otherAdmin.id, address: {} },
    ]);
  });

  afterEach(async () => {
    getBridgeStore().close();
    process.chdir(oldCwd);
    if (oldStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = oldStateDir;
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
  });

  describe("bridge enroll and revoke", () => {
    let file: string;
    let enrollment: Record<string, unknown>;
    beforeEach(() => {
      mkdirSync(bridgeStateDir(), { recursive: true });
      const identity = runtimeIdentity(bridgeStateDir());
      enrollment = {
        id: randomUUID(),
        orgId: randomUUID(),
        installationId: randomUUID(),
        runtimeId: identity.runtimeId,
        issuer: "https://console.test",
        issuerPublicKey: identity.publicKey,
        issuerKeyId: "test",
        epoch: 1,
        active: true,
      };
      file = join(stateDir, "enrollment.json");
      writeFileSync(file, JSON.stringify(enrollment));
    });

    it("asks only the owner; their approval pins exactly that document", async () => {
      const plan = buildBridgeEnrollPlan(file);
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(request.grantorContactIds).toEqual([owner.id]);
      expect(getBridgeStore().enrollment(String(enrollment.id))).toBeNull();
      expect(decide(request.id, APPROVAL_TEST_SUPERADMIN_PHONE, otherAdmin.id).kind).not.toBe("decided");
      const decided = approve(request.id);
      expect(decided.outcome).toBe("applied");
      expect(getBridgeStore().enrollment(String(enrollment.id))).toMatchObject({ epoch: 1, active: true });
      await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toMatchObject({
        code: "already_held",
      });
    });

    it("applies nothing when the file changed after the request", async () => {
      const { request } = await requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter]));
      writeFileSync(file, JSON.stringify({ ...enrollment, issuer: "https://other.test" }));
      const decided = approve(request.id);
      expect(decided.outcome).toBe("failed");
      expect(decided.reason).toContain("changed after the request");
      expect(getBridgeStore().enrollment(String(enrollment.id))).toBeNull();
    });

    it("refuses an enrollment for another runtime before anyone is asked", () => {
      writeFileSync(file, JSON.stringify({ ...enrollment, runtimeId: randomUUID() }));
      expect(() => buildBridgeEnrollPlan(file)).toThrow(/another runtime/);
      expect(adapter.delivered).toEqual([]);
    });

    it("tells the owner who asks, which authority and that the file came from the agent", () => {
      const pt = describeOwnerPlan(buildBridgeEnrollPlan(file), requester, "pt");
      expect(pt.title).toBe("Pedido para ligar a ponte humana do Console");
      expect(pt.lines.join("\n")).toContain("O agente nba pede para registrar a autoridade do Console");
      expect(pt.lines.join("\n")).toContain("Arquivo (informado pelo agente)");
    });

    it("revoke: the owner's approval disables it; an enrollment that moved after the ask is left alone", async () => {
      const enroll = await requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter]));
      approve(enroll.request.id);
      const revoke = await requestGrant(
        { plan: buildBridgeRevokePlan(String(enrollment.id)), requester },
        deps([adapter]),
      );
      expect(getBridgeStore().enrollment(String(enrollment.id))?.active).toBe(true);
      expect(approve(revoke.request.id).outcome).toBe("applied");
      expect(getBridgeStore().enrollment(String(enrollment.id))).toMatchObject({ active: false, epoch: 2 });

      writeFileSync(file, JSON.stringify({ ...enrollment, epoch: 3 }));
      const again = await requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter]));
      approve(again.request.id);
      const stale = await requestGrant(
        { plan: buildBridgeRevokePlan(String(enrollment.id)), requester },
        deps([adapter]),
      );
      writeFileSync(file, JSON.stringify({ ...enrollment, epoch: 4 }));
      const moved = await requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter]));
      approve(moved.request.id);
      const refused = approve(stale.request.id);
      expect(refused.outcome).toBe("failed");
      expect(refused.reason).toContain("changed after the request");
      expect(getBridgeStore().enrollment(String(enrollment.id))).toMatchObject({ active: true, epoch: 4 });
    });
  });

  describe("apps index sign", () => {
    let indexFile: string;
    let keyPath: string;
    let pem: string;
    beforeEach(() => {
      const repo = join(stateDir, "index-repo");
      mkdirSync(repo, { recursive: true });
      indexFile = join(repo, "index.json");
      writeFileSync(indexFile, '{"serial":1}\n');
      pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      keyPath = join(stateDir, "publish.pem");
      writeFileSync(keyPath, pem);
    });

    it("signs exactly the approved file with the approved key", async () => {
      const plan = buildAppsIndexSignPlan(indexFile, keyPath);
      expect(plan.pins.publicKey).toBe(ed25519PublicKeyFromPrivatePem(pem));
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(existsSync(`${indexFile}.sig`)).toBe(false);
      expect(approve(request.id).outcome).toBe("applied");
      const signature = readFileSync(`${indexFile}.sig`, "utf8").trim();
      expect(verifyDetachedSignature(readFileSync(indexFile), signature, [String(plan.pins.publicKey)])).toBe(true);
      await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toMatchObject({
        code: "already_held",
      });
    });

    it("applies nothing when the file or the key changed after the request", async () => {
      const first = await requestGrant(
        { plan: buildAppsIndexSignPlan(indexFile, keyPath), requester },
        deps([adapter]),
      );
      writeFileSync(indexFile, '{"serial":2}\n');
      const changedFile = approve(first.request.id);
      expect(changedFile.outcome).toBe("failed");
      expect(changedFile.reason).toContain("changed after the request");
      expect(existsSync(`${indexFile}.sig`)).toBe(false);

      nowMs += 31 * 60 * 1000;
      const second = await requestGrant(
        { plan: buildAppsIndexSignPlan(indexFile, keyPath), requester },
        deps([adapter]),
      );
      writeFileSync(
        keyPath,
        generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      );
      const changedKey = approve(second.request.id);
      expect(changedKey.outcome).toBe("failed");
      expect(changedKey.reason).toContain("signing key changed");
      expect(existsSync(`${indexFile}.sig`)).toBe(false);
    });

    it("after a no, the same file is not asked again for 30 minutes; another file still can be", async () => {
      const { request } = await requestGrant(
        { plan: buildAppsIndexSignPlan(indexFile, keyPath), requester },
        deps([adapter]),
      );
      const refused = decideGrantRequest(
        {
          requestId: request.id,
          decision: "reject",
          actor: as(APPROVAL_TEST_SLACK_OWNER_PHONE),
          deliveredTo: owner.id,
        },
        deps([adapter]),
      );
      expect(refused.kind).toBe("decided");
      writeFileSync(indexFile, '{"serial":5}\n');
      await expect(
        requestGrant({ plan: buildAppsIndexSignPlan(indexFile, keyPath), requester }, deps([adapter])),
      ).rejects.toMatchObject({ code: "recently_rejected" });
      const keysFile = join(stateDir, "index-repo", "keys.json");
      writeFileSync(keysFile, "{}\n");
      const other = await requestGrant({ plan: buildAppsIndexSignPlan(keysFile, keyPath), requester }, deps([adapter]));
      expect(other.request.status).toBe("pending");
    });

    it("refuses another file name or a relative path before anyone is asked", () => {
      const other = join(stateDir, "secrets.json");
      writeFileSync(other, "{}");
      expect(() => buildAppsIndexSignPlan(other, keyPath)).toThrow(/Only keys.json, index.json and blocklist.json/);
      expect(() => buildAppsIndexSignPlan("index.json", keyPath)).toThrow(/absolute paths/);
      expect(adapter.delivered).toEqual([]);
    });
  });

  it("a plan for a command this runtime does not know applies nothing", async () => {
    const plan: OwnerCommandGrantPlan = { profile: "owner-command", command: "nope.unknown", target: "x", pins: {} };
    // The registry is consulted when deciding whether the plan is already in place, so the ask itself fails closed.
    await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toThrow(/No owner-approved command/);
    expect(adapter.delivered).toEqual([]);
  });
});
