import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { enableAppHook, isAppHookEnabled } from "../../apps/hooks/bindings.js";
import { buildAppHooksOffPlan, buildAppHooksOnPlan } from "../../apps/hooks/owner-command.js";
import { AppsHooksCommands } from "../../cli/commands/apps-hooks.js";
import { addBlock } from "../../apps/store/index-build.js";
import { APP_INDEX_SCHEMA } from "../../apps/store/types.js";
import { applyAppsIndexSign, buildAppsIndexSignPlan } from "../../apps/store/sign-owner-command.js";
import { ed25519PublicKeyFromPrivatePem, verifyDetachedSignature } from "../../apps/store/trust.js";
import { runtimeIdentity } from "../../bridge/auth.js";
import {
  buildBridgeEnrollPlan,
  buildBridgeInitPlan,
  buildBridgeRevokePlan,
  keyFingerprint,
} from "../../bridge/owner-commands.js";
import { bridgeStateDir, getBridgeStore } from "../../bridge/store.js";
import { addContactTag } from "../../contacts.js";
import { dbCreateAgent } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { describeOwnerPlan } from "./describe-app.js";
import { ownerCommandDefinition } from "./owner-commands.js";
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

    it("review B3: the card shows the authority key's id and fingerprint and the installation; another key shows another fingerprint", () => {
      const real = describeOwnerPlan(buildBridgeEnrollPlan(file), requester, "pt").lines.join("\n");
      const fingerprint = keyFingerprint(String(enrollment.issuerPublicKey));
      expect(real).toContain(`32 hex): ${fingerprint}`);
      expect(real).toContain("id test");
      expect(real).toContain(`Instalação ${enrollment.installationId}`);
      // A forged file with the same issuer and organization but the attacker's key.
      const attacker = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
      writeFileSync(file, JSON.stringify({ ...enrollment, issuerPublicKey: attacker }));
      const forged = describeOwnerPlan(buildBridgeEnrollPlan(file), requester, "pt").lines.join("\n");
      expect(forged).not.toContain(fingerprint);
      expect(forged).toContain(`32 hex): ${keyFingerprint(attacker)}`);
    });

    it("review N4 of #1250: the card says the fingerprint is computed by Ravi and may not be on the Console", () => {
      const card = describeOwnerPlan(buildBridgeEnrollPlan(file), requester, "pt").lines.join("\n");
      expect(card).toContain("Impressão digital calculada pelo Ravi");
      expect(card).toContain("O Console pode não mostrar esse valor");
      expect(card).not.toContain("Confira com a impressão que o Console mostra");
      expect(card).toContain("só exibida");
    });

    it("review N5 of #1250: the exact enrollment already in place answers already_held, from a plan built again", async () => {
      approve((await requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter]))).request.id);
      // A plan built again from the same file, not the one reused.
      await expect(
        requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter])),
      ).rejects.toMatchObject({
        code: "already_held",
      });
      // Same epoch with another field is still refused, with the next step.
      writeFileSync(file, JSON.stringify({ ...enrollment, issuer: "https://other.test" }));
      expect(() => buildBridgeEnrollPlan(file)).toThrow(/higher epoch/);
    });

    it("review N2 of #1251: after a revoke, the same file is refused (it does not turn the bridge back on)", async () => {
      approve((await requestGrant({ plan: buildBridgeEnrollPlan(file), requester }, deps([adapter]))).request.id);
      const revoke = await requestGrant(
        { plan: buildBridgeRevokePlan(String(enrollment.id)), requester },
        deps([adapter]),
      );
      approve(revoke.request.id);
      expect(getBridgeStore().enrollment(String(enrollment.id))).toMatchObject({ active: false, epoch: 2 });
      expect(() => buildBridgeEnrollPlan(file)).toThrow(/higher epoch/);
      expect(getBridgeStore().enrollment(String(enrollment.id))?.active).toBe(false);
    });

    it("review N3: an enrollment with the same id and epoch but another key or organization is not 'already in place'", async () => {
      const plan = buildBridgeEnrollPlan(file);
      approve((await requestGrant({ plan, requester }, deps([adapter]))).request.id);
      const definition = ownerCommandDefinition("bridge.enroll");
      expect(definition.held(plan)).toBe(true);
      expect(definition.held({ ...plan, pins: { ...plan.pins, issuerKeyFingerprint: "0".repeat(32) } })).toBe(false);
      expect(definition.held({ ...plan, pins: { ...plan.pins, orgId: randomUUID() } })).toBe(false);
    });

    it("review N2: from a turn, creating the bridge identity asks the owner; an existing identity is never replaced", async () => {
      const before = runtimeIdentity(bridgeStateDir()).runtimeId;
      const init = buildBridgeInitPlan();
      await expect(requestGrant({ plan: init, requester }, deps([adapter]))).rejects.toMatchObject({
        code: "already_held",
      });
      expect((await ownerCommandDefinition("bridge.init").apply(init)).changed).toBe(false);
      expect(runtimeIdentity(bridgeStateDir()).runtimeId).toBe(before);
      rmSync(join(bridgeStateDir(), "identity.json"));
      const { request } = await requestGrant({ plan: init, requester }, deps([adapter]));
      expect(request.grantorContactIds).toEqual([owner.id]);
      expect(existsSync(join(bridgeStateDir(), "identity.json"))).toBe(false);
      expect(approve(request.id).outcome).toBe("applied");
      expect(existsSync(join(bridgeStateDir(), "identity.json"))).toBe(true);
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
    let repo: string;
    let blocklistFile: string;
    let keyPath: string;
    let pem: string;
    const oldKeysDir = process.env.RAVI_APP_SIGNING_KEYS_DIR;
    const newPem = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    beforeEach(() => {
      repo = join(stateDir, "index-repo");
      mkdirSync(repo, { recursive: true });
      addBlock({
        repoDir: repo,
        id: "bad-app",
        version: "1.0.0",
        reason: "pulled",
        now: new Date("2026-12-01T00:00:00Z"),
      });
      blocklistFile = join(repo, "blocklist.json");
      const keysDir = join(stateDir, "signing-keys");
      mkdirSync(keysDir, { recursive: true });
      process.env.RAVI_APP_SIGNING_KEYS_DIR = keysDir;
      pem = newPem();
      keyPath = join(keysDir, "block.pem");
      writeFileSync(keyPath, pem);
    });

    afterEach(() => {
      if (oldKeysDir === undefined) delete process.env.RAVI_APP_SIGNING_KEYS_DIR;
      else process.env.RAVI_APP_SIGNING_KEYS_DIR = oldKeysDir;
    });

    it("signs exactly the approved file with the approved key, and the card shows what it vouches for", async () => {
      const plan = buildAppsIndexSignPlan(blocklistFile, keyPath);
      expect(plan.pins.publicKey).toBe(ed25519PublicKeyFromPrivatePem(pem));
      const card = describeOwnerPlan(plan, requester, "pt").lines.join("\n");
      expect(card).toContain("blocklist serial");
      expect(card).toContain("bad-app@1.0.0");
      expect(card).toContain(String(plan.pins.sha256));
      expect(card).toContain("do arquivo informado pelo agente");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(existsSync(`${blocklistFile}.sig`)).toBe(false);
      expect(approve(request.id).outcome).toBe("applied");
      const signature = readFileSync(`${blocklistFile}.sig`, "utf8").trim();
      expect(verifyDetachedSignature(readFileSync(blocklistFile), signature, [String(plan.pins.publicKey)])).toBe(true);
      await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toMatchObject({
        code: "already_held",
      });
    });

    it("review N6 of #1250: the card carries a digest of the entries, which changes when only a tree changes", () => {
      const tree = (c: string) => c.repeat(64);
      const first = join(stateDir, "digest-a");
      const second = join(stateDir, "digest-b");
      for (const [dir, hash] of [
        [first, tree("a")],
        [second, tree("b")],
      ] as const) {
        mkdirSync(dir, { recursive: true });
        addBlock({
          repoDir: dir,
          id: "x",
          version: "1.0.0",
          treeHash: hash,
          reason: "",
          now: new Date("2026-12-01T00:00:00Z"),
        });
      }
      const a = buildAppsIndexSignPlan(join(first, "blocklist.json"), keyPath);
      const b = buildAppsIndexSignPlan(join(second, "blocklist.json"), keyPath);
      expect(a.pins.entries).toBe(b.pins.entries);
      expect(a.pins.contentsDigest).not.toBe(b.pins.contentsDigest);
      expect(describeOwnerPlan(a, requester, "pt").lines.join("\n")).toContain(
        `Resumo das entradas (sha256 de id@versão:árvore, 16 hex): ${a.pins.contentsDigest}`,
      );
    });

    it("review N1 of #1251: the index digest also covers each version's class and status and the index source", () => {
      const write = (name: string, change: { klass?: string; status?: string; source?: string }) => {
        const dir = join(stateDir, name);
        mkdirSync(dir, { recursive: true });
        const index = {
          schema: APP_INDEX_SCHEMA,
          source: change.source ?? "official",
          serial: 1,
          issuedAt: "2026-12-01T00:00:00.000Z",
          expires: "2027-12-01T00:00:00.000Z",
          apps: {
            blog: {
              name: "Blog",
              publisher: "ravi",
              versions: [
                {
                  version: "1.0.0",
                  class: change.klass ?? "compose",
                  treeHash: "a".repeat(64),
                  bundle: { path: "bundles/blog-1.0.0.json", sha256: "b".repeat(64), size: 10 },
                  grants: { contextAllow: [], operations: {} },
                  publishedAt: "2026-12-01T00:00:00.000Z",
                  status: change.status ?? "active",
                },
              ],
            },
          },
        };
        writeFileSync(join(dir, "index.json"), JSON.stringify(index));
        return buildAppsIndexSignPlan(join(dir, "index.json"), keyPath);
      };
      const base = write("idx-base", {});
      const yanked = write("idx-yanked", { status: "yanked" });
      const code = write("idx-code", { klass: "code" });
      const other = write("idx-source", { source: "mirror" });
      expect(base.pins.entries).toBe(yanked.pins.entries);
      const digests = new Set([base, yanked, code, other].map((plan) => plan.pins.contentsDigest));
      expect(digests.size).toBe(4);
      expect(describeOwnerPlan(base, requester, "pt").lines.join("\n")).toContain(
        "sha256 da fonte e de id@versão:árvore:classe:estado",
      );
    });

    it("review B2: a file swapped right after the approved bytes were read is not what gets signed", () => {
      const approvedBytes = readFileSync(blocklistFile);
      const plan = buildAppsIndexSignPlan(blocklistFile, keyPath);
      // The reader is the apply's one read; this one lets the agent swap the file right after it.
      const swapping = (path: string) => {
        const data = readFileSync(path);
        writeFileSync(path, '{"forged":true}\n');
        return data;
      };
      expect(applyAppsIndexSign(plan, swapping).changed).toBe(true);
      const signature = readFileSync(`${blocklistFile}.sig`, "utf8").trim();
      const publicKey = ed25519PublicKeyFromPrivatePem(pem);
      expect(verifyDetachedSignature(approvedBytes, signature, [publicKey])).toBe(true);
      expect(verifyDetachedSignature(readFileSync(blocklistFile), signature, [publicKey])).toBe(false);
    });

    it("applies nothing when the file or the key changed after the request", async () => {
      const first = await requestGrant(
        { plan: buildAppsIndexSignPlan(blocklistFile, keyPath), requester },
        deps([adapter]),
      );
      addBlock({ repoDir: repo, id: "worse-app", reason: "pulled", now: new Date("2026-12-01T00:00:00Z") });
      const changedFile = approve(first.request.id);
      expect(changedFile.outcome).toBe("failed");
      expect(changedFile.reason).toContain("changed after the request");
      expect(existsSync(`${blocklistFile}.sig`)).toBe(false);

      nowMs += 31 * 60 * 1000;
      const second = await requestGrant(
        { plan: buildAppsIndexSignPlan(blocklistFile, keyPath), requester },
        deps([adapter]),
      );
      writeFileSync(keyPath, newPem());
      const changedKey = approve(second.request.id);
      expect(changedKey.outcome).toBe("failed");
      expect(changedKey.reason).toContain("signing key changed");
      expect(existsSync(`${blocklistFile}.sig`)).toBe(false);
    });

    it("after a no, the same file is not asked again for 30 minutes; another file still can be", async () => {
      const { request } = await requestGrant(
        { plan: buildAppsIndexSignPlan(blocklistFile, keyPath), requester },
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
      addBlock({ repoDir: repo, id: "other-app", reason: "pulled", now: new Date("2026-12-01T00:00:00Z") });
      await expect(
        requestGrant({ plan: buildAppsIndexSignPlan(blocklistFile, keyPath), requester }, deps([adapter])),
      ).rejects.toMatchObject({ code: "recently_rejected" });
      const otherRepo = join(stateDir, "other-repo");
      mkdirSync(otherRepo, { recursive: true });
      addBlock({ repoDir: otherRepo, id: "x", reason: "", now: new Date("2026-12-01T00:00:00Z") });
      const other = await requestGrant(
        { plan: buildAppsIndexSignPlan(join(otherRepo, "blocklist.json"), keyPath), requester },
        deps([adapter]),
      );
      expect(other.request.status).toBe("pending");
    });

    it("review B1: keys.json, another file name or a relative path is refused before anyone is asked", () => {
      const keysFile = join(repo, "keys.json");
      writeFileSync(keysFile, "{}\n");
      expect(() => buildAppsIndexSignPlan(keysFile, keyPath)).toThrow(/only from the operator's terminal/);
      const other = join(repo, "secrets.json");
      writeFileSync(other, "{}");
      expect(() => buildAppsIndexSignPlan(other, keyPath)).toThrow(/Only index.json and blocklist.json/);
      expect(() => buildAppsIndexSignPlan("blocklist.json", keyPath)).toThrow(/absolute paths/);
      const notBlocklist = join(stateDir, "fake", "blocklist.json");
      mkdirSync(join(stateDir, "fake"), { recursive: true });
      writeFileSync(notBlocklist, '{"anything":1}');
      expect(() => buildAppsIndexSignPlan(notBlocklist, keyPath)).toThrow(/not a valid blocklist/);
      expect(adapter.delivered).toEqual([]);
    });

    it("review N1: a key outside the signing-key folder, or a file that is not a key, is refused without its content", () => {
      const outside = join(stateDir, "outside.pem");
      writeFileSync(outside, pem);
      expect(() => buildAppsIndexSignPlan(blocklistFile, outside)).toThrow(/signing-key folder/);
      const notKey = join(String(process.env.RAVI_APP_SIGNING_KEYS_DIR), "notes.txt");
      writeFileSync(notKey, "secret-token-value");
      let message = "";
      try {
        buildAppsIndexSignPlan(blocklistFile, notKey);
      } catch (error) {
        message = error instanceof Error ? `${error.message} ${JSON.stringify(error)}` : String(error);
      }
      expect(message).toContain("not a readable Ed25519 private key");
      expect(message).not.toContain("secret-token-value");
    });
  });

  it("a plan for a command this runtime does not know applies nothing", async () => {
    const plan: OwnerCommandGrantPlan = { profile: "owner-command", command: "nope.unknown", target: "x", pins: {} };
    // The registry is consulted when deciding whether the plan is already in place, so the ask itself fails closed.
    await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toThrow(/No owner-approved command/);
    expect(adapter.delivered).toEqual([]);
  });

  describe("apps hooks on --hook tool-before", () => {
    function writeToolApp(tools: string[], command = "bun ./tool-hook.ts"): void {
      const dir = join(stateDir, "apps", "toolguard");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "ravi.app.json"),
        JSON.stringify({
          schema: "ravi.app/v1",
          id: "toolguard",
          name: "Tool guard",
          version: "1.0.0",
          description: "test",
          interfaces: { cli: { command } },
          context: { allow: [] },
          permissions: { required: [], optional: [], mutating: [] },
          operations: { "toolguard.hooks.tool-before": { interface: "cli", command } },
          hooks: { toolBefore: { operation: "toolguard.hooks.tool-before", match: { tools } } },
          health: {},
        }),
      );
    }

    beforeEach(() => {
      dbCreateAgent({ id: "nba", cwd: stateDir });
    });

    function switchOnFor(agentId: string): void {
      enableAppHook({
        appId: "toolguard",
        agentId,
        hook: "toolBefore",
        enabledBy: "operator",
        manifestSha256: "sha",
        command: "bun ./tool-hook.ts",
      });
    }

    async function asTurn<T>(run: () => Promise<T>): Promise<T> {
      const saved = process.env.RAVI_SESSION_NAME;
      process.env.RAVI_SESSION_NAME = "nba-dm";
      try {
        return await run();
      } finally {
        if (saved === undefined) delete process.env.RAVI_SESSION_NAME;
        else process.env.RAVI_SESSION_NAME = saved;
      }
    }

    it("switching a tool-before hook off from a turn asks the owner and removes nothing on its own", async () => {
      writeToolApp(["Bash"]);
      switchOnFor("nba");
      const cli = new AppsHooksCommands();
      // Every hook at once: refused with the cause, nothing removed.
      await expect(asTurn(() => cli.off("toolguard", "nba", undefined, true))).rejects.toThrow();
      // The tool-before hook: a request to the owner, whatever its delivery does here; the binding stays on.
      await asTurn(() => cli.off("toolguard", "nba", "tool-before", true)).catch(() => undefined);
      expect(isAppHookEnabled("toolguard", "nba", "toolBefore")).toBe(true);
      // The operator's terminal still switches it off at once.
      expect(await cli.off("toolguard", "nba", "tool-before", true)).toMatchObject({ removed: 1 });
    });

    it("the owner's card says the agent goes back to what the app refused; approving switches off only the agents shown", async () => {
      writeToolApp(["Bash"]);
      dbCreateAgent({ id: "ops", cwd: stateDir });
      switchOnFor("nba");
      const plan = buildAppHooksOffPlan("toolguard");
      expect(plan.pins.agents).toBe("nba");
      const card = describeOwnerPlan(plan, requester, "pt").lines.join("\n");
      expect(card).toContain("desligar o gancho de ferramenta (antes) do app toolguard");
      expect(card).toContain("volta a poder fazer o que o app recusava");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      switchOnFor("ops"); // switched on after the request: the owner never saw it
      expect(approve(request.id).outcome).toBe("applied");
      expect(isAppHookEnabled("toolguard", "nba", "toolBefore")).toBe(false);
      expect(isAppHookEnabled("toolguard", "ops", "toolBefore")).toBe(true);
    });

    it("shows the owner the tools the app will see and that it may change or block them, then switches only toolBefore on", async () => {
      writeToolApp(["Bash", "mcp__crm__*"]);
      const plan = buildAppHooksOnPlan("toolguard", "nba", "toolBefore");
      expect(plan.pins.hook).toBe("toolBefore");
      expect(plan.pins.tools).toBe("Bash,mcp__crm__*");
      const card = describeOwnerPlan(plan, requester, "pt").lines.join("\n");
      expect(card).toContain("app toolguard");
      expect(card).toContain("agente nba");
      expect(card).toContain("Bash, as que começam com mcp__crm__");
      expect(card).toContain("bun ./tool-hook.ts");
      expect(card).toContain(String(plan.pins.manifestSha256));

      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(approve(request.id).outcome).toBe("applied");
      expect(isAppHookEnabled("toolguard", "nba", "toolBefore")).toBe(true);
      expect(isAppHookEnabled("toolguard", "nba", "prompt")).toBe(false);
    });

    it("switches nothing on when the tools the app sees changed after the request", async () => {
      writeToolApp(["Read"]);
      const { request } = await requestGrant(
        { plan: buildAppHooksOnPlan("toolguard", "nba", "toolBefore"), requester },
        deps([adapter]),
      );
      writeToolApp(["*"]);
      const decided = approve(request.id);
      expect(decided.outcome).toBe("failed");
      expect(isAppHookEnabled("toolguard", "nba", "toolBefore")).toBe(false);
    });

    it("refuses a tool-before request for an app that declares no tool-before hook", () => {
      writeToolApp(["Bash"]);
      expect(() => buildAppHooksOnPlan("toolguard", "nba", "prompt")).toThrow();
    });
  });
});
