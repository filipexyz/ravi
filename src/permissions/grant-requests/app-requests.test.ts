import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_TEST_LEAD_PHONE,
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { listActiveAppHooks } from "../../apps/hooks/activation.js";
import { enableAppHook, listAppHookBindings } from "../../apps/hooks/bindings.js";
import { addContactTag } from "../../contacts.js";
import {
  AppRequestPlanError,
  buildAppAllowPlan,
  buildAppInstallPlan,
  buildAppRollbackPlan,
  buildAppTrustPlan,
  buildOfficialAppPlan,
  OFFICIAL_REQUESTS_PENDING_MAX,
} from "../../apps/owner-request.js";
import { addBlock, buildIndex, signFile, writeKeysFile } from "../../apps/store/index-build.js";
import {
  commitChange,
  commitRollback,
  planRollback,
  prepareLocalInstall,
  prepareOfficialInstall,
  pruneStagedChanges,
  requestStagingRoot,
  STAGED_REQUEST_MAX,
  STAGED_REQUEST_TTL_MS,
  setExposure,
  type StoreOperationContext,
  uninstallApp,
} from "../../apps/store/install.js";
import { ed25519PublicKeyFromPrivatePem } from "../../apps/store/trust.js";
import { AppStoreError } from "../../apps/store/types.js";
import { dbCreateAgent } from "../../router/router-db.js";
import { setAppStoreSourceForTest } from "./apply-app.js";
import { getAppManifest } from "../../apps/service.js";
import { readReceipt } from "../../apps/store/receipts.js";
import { isAppTrusted, trustedManifestSha256 } from "../../apps/trust.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { describeAppPlan, shown } from "./describe-app.js";
import { trustApp } from "../../apps/trust.js";
import {
  GRANT_REQUEST_TTL_MS,
  GrantRequestError,
  decideGrantRequest,
  requestGrant,
  type GrantRequestServiceDependencies,
} from "./service.js";
import { getGrantRequest } from "./store.js";
import type { GrantApprovalChannelAdapter, GrantRequestPlan, ReachableContact } from "./types.js";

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

function manifest(id: string, extra: Record<string, unknown> = {}) {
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
    ...extra,
  };
}

/** A rollback plan whose grants change, as the store would describe it. */
function buildAppRollbackPlanFixture(): import("./types.js").AppInstallGrantPlan {
  return {
    profile: "app-install",
    origin: "rollback",
    appId: "blog",
    appLabel: "Blog",
    sourceDir: "/store/packages/blog/0.1.0",
    version: "0.1.0",
    treeHash: "a".repeat(64),
    appClass: "compose",
    allowCode: false,
    from: { version: "0.1.1", treeHash: "b".repeat(64) },
    grantsAdded: [],
    grantsRemoved: ["operation blog.extra"],
    exposureDropped: ["nba"],
    allowAgents: [],
    trust: false,
  };
}

function writeApp(dir: string, body: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ravi.app.json"), `${JSON.stringify(body, null, 2)}\n`);
}

describe("app install and trust approved by the owner in the channel", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  let otherAdmin: ReturnType<typeof seedApprovalContact>;
  let lead: ReturnType<typeof seedApprovalContact>;
  let adapter: ReturnType<typeof fakeAdapter>;
  let env: NodeJS.ProcessEnv;
  const requester = { agentId: "nba", sessionName: "nba-dm", channel: "whatsapp" };
  const as = (phone: string) => ({ channel: "whatsapp", senderId: phone });

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-app-requests-");
    process.chdir(stateDir);
    process.env.RAVI_STATE_DIR = stateDir;
    env = { ...process.env, RAVI_STATE_DIR: stateDir };
    setPermissionAuditPublisherForTest(async () => {});
    nowMs = 1_000_000;
    owner = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Owner", tags: ["permission.admin"] });
    addContactTag(owner.id, "permission-owner");
    otherAdmin = seedApprovalContact({
      phone: APPROVAL_TEST_SUPERADMIN_PHONE,
      name: "Admin",
      tags: ["permission.admin"],
    });
    lead = seedApprovalContact({ phone: APPROVAL_TEST_LEAD_PHONE, name: "Lead", tags: ["lead"] });
    dbCreateAgent({ id: "nba", cwd: stateDir });
    dbCreateAgent({ id: "sales", cwd: stateDir });
    adapter = fakeAdapter([
      { contactId: owner.id, address: {} },
      { contactId: otherAdmin.id, address: {} },
      { contactId: lead.id, address: {} },
    ]);
  });

  afterEach(async () => {
    process.chdir(oldCwd);
    if (oldStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = oldStateDir;
    setPermissionAuditPublisherForTest();
    setAppStoreSourceForTest();
    await cleanupIsolatedRaviState(stateDir);
  });

  const decide = (requestId: string, phone: string, deliveredTo: string, decision: "approve" | "reject" = "approve") =>
    decideGrantRequest({ requestId, decision, actor: as(phone), deliveredTo }, deps([adapter]));

  describe("trust", () => {
    let manifestPath: string;
    beforeEach(() => {
      manifestPath = join(stateDir, "src/apps/nba/ravi.app.json");
      writeApp(join(stateDir, "src/apps/nba"), manifest("nba"));
    });

    it("asks only the owner, and their approval trusts that exact manifest", async () => {
      const plan = buildAppTrustPlan("nba", env);
      expect(plan.manifestPath).toBe(getAppManifest("nba", { env }).path);
      expect(plan.trustedBeforeSha256).toBeNull();
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(request.grantorContactIds).toEqual([owner.id]);
      expect(adapter.delivered).toEqual([owner.id]);
      expect(isAppTrusted(getAppManifest("nba", { env }), env)).toBe(false);

      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      expect(decided.kind).toBe("decided");
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      expect(isAppTrusted(getAppManifest("nba", { env }), env)).toBe(true);
      expect(trustedManifestSha256("nba", env)).toBe(plan.manifestSha256);
    });

    it("tells the owner which operations contacts may call once trusted, and which change state", () => {
      writeApp(
        join(stateDir, "src/apps/nba"),
        manifest("nba", {
          operations: {
            "nba.read": { interface: "cli", command: "ravi pages published --json {args}", mutating: false },
            "nba.write": {
              interface: "cli",
              command: "ravi pages ship --json {args}",
              mutating: true,
              permission: "nba:write",
            },
          },
          permissions: { required: [], optional: ["nba:write"], mutating: ["nba:write"] },
        }),
      );
      const plan = buildAppTrustPlan("nba", env);
      expect(plan.operations).toEqual([
        { id: "nba.read", mutating: false },
        { id: "nba.write", mutating: true },
      ]);
      const pt = describeAppPlan(plan, "nba", "pt").lines.join("\n");
      expect(pt).toContain("Operações liberadas: nba.read, nba.write (muda estado).");
    });

    it("a failure to write the trust keeps its own cause, not 'the manifest changed'", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      const trustDir = join(stateDir, "app-trust");
      mkdirSync(trustDir, { recursive: true });
      chmodSync(trustDir, 0o500);
      try {
        const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
        if (decided.kind !== "decided") throw new Error("not decided");
        expect(decided.request.outcome).toBe("failed");
        expect(decided.request.reason).not.toContain("changed after the request");
        expect(decided.request.reason).toMatch(/EACCES|permission denied/i);
      } finally {
        chmodSync(trustDir, 0o700);
      }
    });

    it("never writes a trust for a manifest other than the approved sha", () => {
      const record = getAppManifest("nba", { env });
      expect(() => trustApp(record, env, undefined, "0".repeat(64))).toThrow(/not the approved one/);
      expect(trustedManifestSha256("nba", env)).toBeNull();
    });

    it("refuses an admin who is not the owner, and anyone the prompt was not sent to", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      const admin = decide(request.id, APPROVAL_TEST_SUPERADMIN_PHONE, otherAdmin.id);
      expect(admin).toMatchObject({ kind: "refused", reason: "not_grantor" });
      const lead = decide(request.id, APPROVAL_TEST_LEAD_PHONE, owner.id);
      expect(lead.kind).toBe("refused");
      // The owner answering a prompt that was delivered to someone else does not count either.
      const wrongPrompt = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, otherAdmin.id);
      expect(wrongPrompt.kind).toBe("refused");
      expect(isAppTrusted(getAppManifest("nba", { env }), env)).toBe(false);
      expect(getGrantRequest(request.id)?.status).toBe("pending");
    });

    it("an unknown sender (an agent has no verified platform identity) never decides", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      const agent = decideGrantRequest(
        {
          requestId: request.id,
          decision: "approve",
          actor: { channel: "whatsapp", senderId: "agent:nba" },
          deliveredTo: owner.id,
        },
        deps([adapter]),
      );
      expect(agent.kind).toBe("refused");
      expect(isAppTrusted(getAppManifest("nba", { env }), env)).toBe(false);
    });

    it("applies nothing when the manifest changed after the request, and says why", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      writeApp(join(stateDir, "src/apps/nba"), manifest("nba", { description: "Changed after the ask" }));
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.status).toBe("failed");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("changed after the request");
      expect(trustedManifestSha256("nba", env)).toBeNull();
      expect(manifestPath).toContain("nba");
    });

    it("is used once: a second answer is refused, and an expired request applies nothing", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      expect(decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id).kind).toBe("decided");
      expect(decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id)).toMatchObject({
        kind: "refused",
        reason: "already_decided",
      });

      writeApp(join(stateDir, "src/apps/nba"), manifest("nba", { description: "v2" }));
      const second = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      nowMs += GRANT_REQUEST_TTL_MS + 1;
      expect(decide(second.request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id)).toMatchObject({
        kind: "refused",
        reason: "expired",
      });
      expect(isAppTrusted(getAppManifest("nba", { env }), env)).toBe(false);
    });

    it("after a no, the same app is not asked again for 30 minutes", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      expect(decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id, "reject").kind).toBe("decided");
      const again = requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      await expect(again).rejects.toBeInstanceOf(GrantRequestError);
      await expect(again).rejects.toMatchObject({ code: "recently_rejected" });
    });

    it("a trusted manifest is already held: nobody is asked", async () => {
      const { request } = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      const again = requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      await expect(again).rejects.toMatchObject({ code: "already_held" });
    });

    it("an app trust plan is never the same request as another plan profile", async () => {
      const trust = await requestGrant({ plan: buildAppTrustPlan("nba", env), requester }, deps([adapter]));
      const sandbox: GrantRequestPlan = {
        profile: "agent-contact-sandbox",
        // An agent row that does not exist here: its sandbox is not already "agent", so nothing is held.
        agentId: "nba-other",
        agentLabel: "nba-other",
        beforeContactSandbox: "restricted",
      };
      const other = await requestGrant({ plan: sandbox, requester }, deps([adapter]));
      expect(other.reused).toBe(false);
      expect(other.request.id).not.toBe(trust.request.id);
    });
  });

  it("shown() keeps one plain line: no control or markup characters, capped", () => {
    expect(shown("a\nb\tc")).toBe("a b c");
    expect(shown("*x*_y_`z`<a>|b[c]#d\\e~f")).not.toMatch(/[*_`<>|[\]#\\~]/);
    expect(shown("x".repeat(500)).length).toBeLessThanOrEqual(120);
  });

  describe("install from a folder", () => {
    let folder: string;
    beforeEach(() => {
      folder = join(stateDir, "incoming/nba-query-app");
      writeApp(folder, manifest("nba"));
    });

    it("an install with trust of a folder already installed trusts only the approved manifest", async () => {
      // Install it first without trust, so the approved plan takes the "already installed" branch.
      const first = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      const firstRequest = await requestGrant({ plan: first, requester }, deps([adapter]));
      decide(firstRequest.request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      expect(readReceipt("nba", env)?.treeHash).toBe(first.treeHash);

      const plan = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: [] }, env);
      expect(plan.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      // The installed manifest is edited after the ask: the approval must not trust it.
      writeFileSync(
        getAppManifest("nba", { env }).path,
        `${JSON.stringify(manifest("nba", { description: "edited" }))}\n`,
      );
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("changed after the request");
      expect(trustedManifestSha256("nba", env)).toBeNull();
    }, 30_000);

    it("installs, shows it to the named agent and trusts it, all in one owner approval", async () => {
      const plan = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: ["nba"] }, env);
      expect(plan.from).toBeNull();
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(request.grantorContactIds).toEqual([owner.id]);
      expect(readReceipt("nba", env)).toBeNull();

      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      const receipt = readReceipt("nba", env);
      expect(receipt?.treeHash).toBe(plan.treeHash);
      expect(receipt?.exposedTo).toEqual(["nba"]);
      expect(isAppTrusted(getAppManifest("nba", { env }), env)).toBe(true);
    }, 30_000);

    it("applies nothing when the folder changed after the request", async () => {
      const plan = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: [] }, env);
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      writeApp(folder, manifest("nba", { description: "swapped after the ask" }));
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("changed after the request");
      expect(readReceipt("nba", env)).toBeNull();
      expect(trustedManifestSha256("nba", env)).toBeNull();
    });

    it("an install and a trust of the same app are different requests, and so are two installs that differ", async () => {
      const install = await requestGrant(
        {
          plan: buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env),
          requester,
        },
        deps([adapter]),
      );
      const trust: GrantRequestPlan = {
        profile: "app-trust",
        appId: "nba",
        appLabel: "NBA query",
        manifestPath: join(folder, "ravi.app.json"),
        manifestSha256: "a".repeat(64),
        trustedBeforeSha256: null,
      };
      const trustRequest = await requestGrant({ plan: trust, requester }, deps([adapter]));
      expect(trustRequest.reused).toBe(false);
      expect(trustRequest.request.id).not.toBe(install.request.id);
      const withTrust = await requestGrant(
        {
          plan: buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: [] }, env),
          requester,
        },
        deps([adapter]),
      );
      expect(withTrust.reused).toBe(false);
      const same = await requestGrant(
        {
          plan: buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env),
          requester,
        },
        deps([adapter]),
      );
      expect(same.reused).toBe(true);
      expect(same.request.id).toBe(install.request.id);
    }, 30_000);

    it("after a no to trusting an app, installing it with trust is not asked either (no insisting by another route)", async () => {
      const trust: GrantRequestPlan = {
        profile: "app-trust",
        appId: "nba",
        appLabel: "NBA query",
        manifestPath: join(folder, "ravi.app.json"),
        manifestSha256: "a".repeat(64),
        trustedBeforeSha256: null,
      };
      const { request } = await requestGrant({ plan: trust, requester }, deps([adapter]));
      expect(decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id, "reject").kind).toBe("decided");
      const install = requestGrant(
        {
          plan: buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: [] }, env),
          requester,
        },
        deps([adapter]),
      );
      await expect(install).rejects.toMatchObject({ code: "recently_rejected" });
    }, 30_000);

    it("refuses a folder path with a line break before asking anyone (it would forge a line on the owner's card)", () => {
      expect(() =>
        buildAppInstallPlan(
          { sourceDir: `${folder}\nNo new agent sees it.`, allowCode: false, trust: true, allowAgents: [] },
          env,
        ),
      ).toThrow(expect.objectContaining({ code: "APP_SOURCE_INVALID" }));
      expect(adapter.delivered).toEqual([]);
    });

    it("shows a folder name with markup as one plain line, marked as given by the agent", () => {
      const hostile = join(stateDir, "incoming/x*bold*_it_`code`<@U1>|y");
      writeApp(hostile, manifest("nba"));
      const plan = buildAppInstallPlan({ sourceDir: hostile, allowCode: false, trust: true, allowAgents: [] }, env);
      for (const language of ["pt", "en"] as const) {
        const line = describeAppPlan(plan, "nba", language).lines.find((entry) => entry.includes("incoming"));
        expect(line).toBeDefined();
        expect(line).not.toMatch(/[*_`<>|\n]/);
        expect(line).toContain(language === "pt" ? "informada pelo agente" : "given by the agent");
      }
    });

    it("refuses a relative folder before asking anyone", () => {
      expect(() =>
        buildAppInstallPlan(
          { sourceDir: "incoming/nba-query-app", allowCode: false, trust: true, allowAgents: [] },
          env,
        ),
      ).toThrow(/absolute/);
      expect(adapter.delivered).toEqual([]);
    });

    it("a plan whose manifest sha is not the folder's installs nothing (checked before any write)", async () => {
      const real = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: ["nba"] }, env);
      const plan = { ...real, manifestSha256: "0".repeat(64) };
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("nothing was installed or trusted");
      expect(readReceipt("nba", env)).toBeNull();
      expect(trustedManifestSha256("nba", env)).toBeNull();
    }, 30_000);

    it("a trust that fails after the install says the app was installed but not trusted", async () => {
      const plan = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: [] }, env);
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      const trustDir = join(stateDir, "app-trust");
      mkdirSync(trustDir, { recursive: true });
      chmodSync(trustDir, 0o500);
      try {
        const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
        if (decided.kind !== "decided") throw new Error("not decided");
        expect(decided.request.outcome).toBe("failed");
        expect(decided.request.reason).toContain("was installed but not trusted");
        expect(decided.request.reason).toMatch(/EACCES|permission denied/i);
        expect(readReceipt("nba", env)?.treeHash).toBe(plan.treeHash);
      } finally {
        chmodSync(trustDir, 0o700);
      }
    }, 30_000);

    it("tells the owner what the app gains, and that it is trusted for restricted turns", () => {
      const plan = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: true, allowAgents: ["nba"] }, env);
      const pt = describeAppPlan(plan, "nba", "pt");
      expect(pt.lines.join("\n")).toContain("operation nba.read");
      expect(pt.lines.join("\n")).toContain("turnos restritos");
      expect(pt.lines.join("\n")).toContain("Fica visível para: nba");
      const en = describeAppPlan(plan, "nba", "en");
      expect(en.title).toBe("App install requested");
    });

    it("names every credential provider the app declares ahead of its capped grants, and says when they go", () => {
      const operations = Object.fromEntries(
        Array.from({ length: 14 }, (_, index) => [
          `nba.read-${index}`,
          { interface: "cli", command: "ravi pages published --json {args}", mutating: false },
        ]),
      );
      // The card lists a dozen entries: more providers than that, and more operations too.
      const providers = Array.from({ length: 13 }, (_, index) => `p${String(index + 1).padStart(2, "0")}`);
      const credentials = Object.fromEntries(
        providers.map((provider) => [provider, { actions: { "nba.read-0": ["items.list"] } }]),
      );
      const named = providers.map((provider) => `credential provider ${provider}`).join(", ");
      writeApp(folder, manifest("nba", { operations, credentials }));
      const install = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      expect(install.credentialProviders).toEqual({ added: providers, removed: [] });
      expect(install.grantsAdded.some((entry) => entry.startsWith("credential provider"))).toBe(false);
      // Only the other grants are capped: twelve of them, then how many the card leaves out.
      const capped = `${install.grantsAdded.slice(0, 12).join(", ")} (+${install.grantsAdded.length - 12})`;
      expect(describeAppPlan(install, "nba", "pt").lines).toContain(
        `Passa a poder: ${named}, ${capped}. Deixa de poder: nada.`,
      );
      expect(describeAppPlan(install, "nba", "en").lines).toContain(`Gains: ${named}, ${capped}. Loses: nothing.`);

      commitChange(prepareLocalInstall(folder, { allowCode: false }, { env }), { env });
      writeApp(folder, manifest("nba", { version: "1.0.1", operations }));
      const update = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      expect(update.credentialProviders).toEqual({ added: [], removed: providers });
      expect(update.grantsAdded).toEqual([]);
      expect(update.grantsRemoved).toEqual([]);
      expect(describeAppPlan(update, "nba", "pt").lines).toContain(
        `Passa a poder: nada novo. Deixa de poder: ${named}.`,
      );
      expect(describeAppPlan(update, "nba", "en").lines).toContain(`Gains: nothing new. Loses: ${named}.`);
    });

    it("names each provider whole, underscores kept and never cut, and as code when an underscore could pair", () => {
      const long = `p${"a".repeat(69)}`;
      const providers = ["my.provider", long, "google_ads", "legacy_"];
      const credentials = Object.fromEntries(
        providers.map((provider) => [provider, { actions: { "nba.read": ["items.list"] } }]),
      );
      writeApp(folder, manifest("nba", { credentials }));
      const install = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      expect(install.credentialProviders).toEqual({
        added: ["google_ads", "legacy_", "my.provider", long],
        removed: [],
      });
      const named = [
        "credential provider google_ads",
        "credential provider `legacy_`",
        "credential provider my.provider",
        `credential provider ${long}`,
      ].join(", ");
      expect(describeAppPlan(install, "nba", "pt").lines).toContain(
        `Passa a poder: ${named}, operation nba.read. Deixa de poder: nada.`,
      );
      expect(describeAppPlan(install, "nba", "en").lines).toContain(
        `Gains: ${named}, operation nba.read. Loses: nothing.`,
      );
    });

    it("review of #1426 B1: a folder update that only adds a credential provider names the agent that loses the app", async () => {
      commitChange(prepareLocalInstall(folder, { allowCode: false }, { env }), { env });
      const installed = readReceipt("nba", env);
      if (!installed) throw new Error("not installed");
      setExposure("nba", "nba", true, { env, expectedTreeHash: installed.treeHash });
      expect(readReceipt("nba", env)?.exposedTo).toEqual(["nba"]);

      // Same operations; only the first credential provider is new.
      writeApp(
        folder,
        manifest("nba", { version: "1.0.1", credentials: { youtube: { actions: { "nba.read": ["videos.list"] } } } }),
      );
      const update = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      expect(update.grantsAdded).toEqual([]);
      expect(update.credentialProviders).toEqual({ added: ["youtube"], removed: [] });
      expect(update.exposureDropped).toEqual(["nba"]);
      expect(describeAppPlan(update, "nba", "pt").lines).toContain(
        "As permissões mudam: todo agente que vê o app deixa de vê-lo até um novo pedido (no pedido: nba).",
      );

      const { request } = await requestGrant({ plan: update, requester }, deps([adapter]));
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      const after = readReceipt("nba", env);
      expect(after?.version).toBe("1.0.1");
      expect(after?.exposedTo).toEqual([]);
    });

    it("CodeRabbit on #1575: a rollback that clears the exposure also drops the agent's switched-on hooks", () => {
      commitChange(prepareLocalInstall(folder, { allowCode: false }, { env }), { env });
      writeApp(
        folder,
        manifest("nba", { version: "1.0.1", credentials: { youtube: { actions: { "nba.read": ["videos.list"] } } } }),
      );
      commitChange(prepareLocalInstall(folder, { allowCode: false }, { env }), { env });
      const current = readReceipt("nba", env);
      if (!current) throw new Error("not installed");
      setExposure("nba", "nba", true, { env, expectedTreeHash: current.treeHash });
      enableAppHook({
        appId: "nba",
        agentId: "nba",
        hook: "prompt",
        enabledBy: "test",
        manifestSha256: "a".repeat(64),
        command: "ravi pages published --json",
      });
      expect(listAppHookBindings({ appId: "nba", agentId: "nba" })).toHaveLength(1);

      // 1.0.0 has no credential provider: the grants differ, so the rollback clears the exposure.
      const back = commitRollback(planRollback("nba", { env }), { env });
      expect(back.version).toBe("1.0.0");
      expect(back.exposedTo).toEqual([]);
      expect(listAppHookBindings({ appId: "nba", agentId: "nba" })).toEqual([]);
    });
  });
  describe("allow an installed app to one agent", () => {
    let plan: ReturnType<typeof buildAppAllowPlan>;
    beforeEach(async () => {
      const folder = join(stateDir, "incoming/nba-query-app");
      writeApp(folder, manifest("nba"));
      const install = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      const { request } = await requestGrant({ plan: install, requester }, deps([adapter]));
      decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      expect(readReceipt("nba", env)?.exposedTo).toEqual([]);
      plan = buildAppAllowPlan("nba", "nba", env);
    }, 30_000);

    it("asks only the owner, and their approval shows the app to that agent only", async () => {
      expect(readReceipt("nba", env)?.treeHash).toBe(plan.treeHash);
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(request.grantorContactIds).toEqual([owner.id]);
      expect(readReceipt("nba", env)?.exposedTo).toEqual([]);
      const refused = decide(request.id, APPROVAL_TEST_SUPERADMIN_PHONE, otherAdmin.id);
      expect(refused.kind).not.toBe("decided");
      expect(readReceipt("nba", env)?.exposedTo).toEqual([]);
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      expect(readReceipt("nba", env)?.exposedTo).toEqual(["nba"]);
    });

    it("applies nothing when the installed app changed after the request", async () => {
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      const folder = join(stateDir, "incoming/nba-v2");
      writeApp(folder, manifest("nba", { version: "1.1.0" }));
      const update = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      const updated = await requestGrant({ plan: update, requester }, deps([adapter]));
      decide(updated.request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      expect(readReceipt("nba", env)?.version).toBe("1.1.0");
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("changed after the request");
      expect(readReceipt("nba", env)?.exposedTo).toEqual([]);
    }, 30_000);

    it("a no for one agent does not close the same app for another agent", async () => {
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id, "reject");
      await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toMatchObject({
        code: "recently_rejected",
      });
      const other = buildAppAllowPlan("nba", "sales", env);
      const asked = await requestGrant({ plan: other, requester }, deps([adapter]));
      expect(asked.request.status).toBe("pending");
    });

    it("an agent that already sees this version is held: nobody is asked", async () => {
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      await expect(requestGrant({ plan, requester }, deps([adapter]))).rejects.toMatchObject({ code: "already_held" });
    });

    it("an app that is not installed is refused before anyone is asked", () => {
      expect(() => buildAppAllowPlan("ghost", "nba", env)).toThrow(/not installed/);
    });

    it("tells the owner which agent, version, operations and Ravi commands", () => {
      const pt = describeAppPlan(plan, "nba", "pt");
      expect(pt.title).toBe("Pedido para liberar um app a um agente");
      expect(pt.lines.join("\n")).toContain("o agente nba ver e usar o app");
      expect(pt.lines.join("\n")).toContain("Operações liberadas: nba.read.");
      expect(describeAppPlan(plan, "nba", "en").scope).toBe("Scope: app nba, agent nba");
    });

    it("a turn hook is on the card, and the owner's yes is what puts it on the agent's turns", async () => {
      const folder = join(stateDir, "incoming/hookshop");
      writeApp(
        folder,
        manifest("hookshop", {
          operations: {
            "hookshop.prompt": { interface: "script", script: "hooks/prompt.js", mutating: false },
          },
          hooks: { prompt: { operation: "hookshop.prompt", timeoutMs: 800, order: 5 } },
        }),
      );
      mkdirSync(join(folder, "hooks"), { recursive: true });
      writeFileSync(join(folder, "hooks", "prompt.js"), "function main() { return { blocks: [] }; }\n");
      const install = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      expect(install.appClass).toBe("compose");
      const installed = await requestGrant({ plan: install, requester }, deps([adapter]));
      decide(installed.request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      const allow = buildAppAllowPlan("hookshop", "nba", env);
      expect(allow.hooks?.prompt).toMatch(
        /^hookshop\.prompt: sandbox:hooks\/prompt\.js@sha256:[0-9a-f]{64} \(800 ms, order 5\)$/,
      );
      expect(Object.keys(allow.hooks ?? {})).toEqual(["prompt"]);
      const pt = describeAppPlan(allow, "nba", "pt").lines.join("\n");
      expect(pt).toContain("Este app tem gancho no turno");
      expect(pt).toContain("prompt: hookshop.prompt: sandbox:hooks/prompt.js");
      // The script's sha256 is what the owner approves: the card carries all 64 characters of it.
      const scriptSha = /@sha256:([0-9a-f]{64})/.exec(allow.hooks?.prompt ?? "")?.[1] ?? "";
      expect(scriptSha).toHaveLength(64);
      expect(pt).toContain(scriptSha);
      expect(describeAppPlan(allow, "nba", "en").lines.join("\n")).toContain(scriptSha);
      expect(pt).toContain("ravi apps hooks off hookshop --agent nba");
      expect(describeAppPlan(allow, "nba", "en").lines.join("\n")).toContain("This app has a turn hook");
      // the plain app of the section above has no hook: no hook line on its card
      expect(describeAppPlan(plan, "nba", "pt").lines.join("\n")).not.toContain("gancho no turno");
      const { request } = await requestGrant({ plan: allow, requester }, deps([adapter]));
      expect(readReceipt("hookshop", env)?.exposedTo).toEqual([]);
      decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      expect(readReceipt("hookshop", env)?.exposedTo).toEqual(["nba"]);
      expect(listActiveAppHooks("nba", "prompt", env)).toMatchObject([{ appId: "hookshop", via: "exposure" }]);
    }, 30_000);
  });
  describe("review follow-ups of #1244", () => {
    let plan: ReturnType<typeof buildAppAllowPlan>;
    beforeEach(async () => {
      const folder = join(stateDir, "incoming/nba-1244");
      writeApp(folder, manifest("nba"));
      const install = buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: [] }, env);
      const { request } = await requestGrant({ plan: install, requester }, deps([adapter]));
      decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      plan = buildAppAllowPlan("nba", "sales", env);
    }, 30_000);

    it("N1: an agent that does not exist is refused before anyone is asked (allow and install --allow)", () => {
      expect(() => buildAppAllowPlan("nba", "ghost", env)).toThrow(AppRequestPlanError);
      expect(() => buildAppAllowPlan("nba", "ghost", env)).toThrow(/no agent "ghost"/);
      const folder = join(stateDir, "incoming/nba-1244");
      expect(() =>
        buildAppInstallPlan({ sourceDir: folder, allowCode: false, trust: false, allowAgents: ["ghost"] }, env),
      ).toThrow(/no agent "ghost"/);
      expect(adapter.delivered).toEqual([owner.id]);
    });

    it("N2: the exposure write itself refuses a tree that is not the approved one", () => {
      const receipt = readReceipt("nba", env);
      if (!receipt) throw new Error("not installed");
      expect(() => setExposure("nba", "sales", true, { env, expectedTreeHash: "0".repeat(64) })).toThrow(AppStoreError);
      expect(readReceipt("nba", env)?.exposedTo).toEqual([]);
      expect(setExposure("nba", "sales", true, { env, expectedTreeHash: receipt.treeHash }).changed).toBe(true);
    });

    it("N3: a request with no agent says where it came from", () => {
      const origin = { sessionName: "dm-michael", channel: "whatsapp", contactId: "c0ffee" };
      const pt = describeAppPlan(plan, origin, "pt").lines[0] ?? "";
      expect(pt).toStartWith("Um pedido sem agente (sessão dm-michael, canal whatsapp, contato c0ffee)");
      const en = describeAppPlan(plan, {}, "en").lines[0] ?? "";
      expect(en).toStartWith("A request with no agent (unknown origin)");
      expect(describeAppPlan(plan, { agentId: "nba", sessionName: "x" }, "en").lines[0]).toStartWith("Agent nba");
    });
  });

  describe("official index and rollback, approved by the owner", () => {
    let repo: string;
    let store: StoreOperationContext;
    let clock: Date;
    let signing: { root: string; rootPub: string; publish: string; block: string };

    const pem = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publishRepo = () => {
      buildIndex({ repoDir: repo, now: clock });
      signFile(join(repo, "index.json"), signing.publish);
      if (!existsSync(join(repo, "blocklist.json.sig"))) {
        addBlock({ repoDir: repo, id: "", reason: "", now: clock });
        signFile(join(repo, "blocklist.json"), signing.block);
      }
    };
    const officialApp = (version: string, extra: Record<string, unknown> = {}) => {
      const { sandbox: _sandbox, ...base } = manifest("blog", extra);
      writeApp(join(repo, "apps", "blog"), { ...base, name: "Blog", version });
    };

    beforeEach(() => {
      repo = join(stateDir, "index-repo");
      clock = new Date("2026-11-25T12:00:00Z");
      signing = { root: pem(), rootPub: "", publish: pem(), block: pem() };
      signing.rootPub = ed25519PublicKeyFromPrivatePem(signing.root);
      officialApp("0.1.0");
      writeKeysFile({
        repoDir: repo,
        publish: [ed25519PublicKeyFromPrivatePem(signing.publish)],
        block: [ed25519PublicKeyFromPrivatePem(signing.block)],
        now: clock,
      });
      signFile(join(repo, "keys.json"), signing.root);
      publishRepo();
      const source = { id: "official", baseUrl: "https://apps.test/", rootKeys: [signing.rootPub], minSerial: 0 };
      const fetcher = async (url: string) => {
        const path = join(repo, url.replace("https://apps.test/", ""));
        if (!existsSync(path)) throw new AppStoreError("APP_STORE_FETCH_FAILED", `404 ${url}`);
        return new Uint8Array(readFileSync(path));
      };
      store = { env, source, fetcher, now: () => clock };
      setAppStoreSourceForTest({ source, fetcher, now: () => clock });
    });

    it("an official install is downloaded and verified when asked; the approval installs exactly that copy", async () => {
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: ["nba"], trust: false }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      expect(plan.origin).toBe("official");
      expect(plan.from).toBeNull();
      expect(existsSync(plan.sourceDir)).toBe(true);
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(request.grantorContactIds).toEqual([owner.id]);
      expect(readReceipt("blog", env)).toBeNull();
      const pt = describeAppPlan(plan, "nba", "pt").lines.join("\n");
      expect(pt).toContain("índice oficial assinado");
      expect(pt).not.toContain("informada pelo agente");

      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      const receipt = readReceipt("blog", env);
      expect(receipt?.source).toBe("official");
      expect(receipt?.treeHash).toBe(plan.treeHash);
      expect(receipt?.exposedTo).toEqual(["nba"]);
      // Another pending request may share the copy: it stays until the TTL.
      expect(existsSync(plan.sourceDir)).toBe(true);
    }, 30_000);

    it("review of #1426 B2: an official request made on one Ravi is refused at the owner's yes when Ravi left the version's engines range", async () => {
      officialApp("0.2.0", { engines: { ravi: ">=3.261222.0 <3.261223.0" } });
      publishRepo();
      clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000);
      const source = store.source;
      const fetcher = store.fetcher;
      const plan = await buildOfficialAppPlan(
        { id: "blog", version: "0.2.0", allowAgents: [], trust: false },
        { ...store, raviVersion: "3.261222.4" },
      );
      if ("upToDate" in plan) throw new Error("expected a plan");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));

      // Ravi is updated before the owner answers; the staged copy is the same tree.
      setAppStoreSourceForTest({ source, fetcher, now: () => clock, raviVersion: "3.261228.1" });
      const refused = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (refused.kind !== "decided") throw new Error("not decided");
      expect(refused.request.outcome).toBe("failed");
      expect(refused.request.reason).toContain("needs Ravi >=3.261222.0 <3.261223.0; this is 3.261228.1");
      expect(readReceipt("blog", env)).toBeNull();

      // Control: the same copy accepted on a Ravi inside the range installs.
      setAppStoreSourceForTest({ source, fetcher, now: () => clock, raviVersion: "3.261222.4" });
      const again = await buildOfficialAppPlan(
        { id: "blog", version: "0.2.0", allowAgents: [], trust: false },
        { ...store, raviVersion: "3.261222.4" },
      );
      if ("upToDate" in again) throw new Error("expected a plan");
      const { request: second } = await requestGrant({ plan: again, requester }, deps([adapter]));
      const applied = decide(second.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (applied.kind !== "decided") throw new Error("not decided");
      expect(applied.request.outcome).toBe("applied");
      expect(readReceipt("blog", env)?.version).toBe("0.2.0");
    }, 30_000);

    it("an official plan applies only from the store's staging folder, never from another path", async () => {
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      const elsewhere = join(stateDir, "elsewhere-copy");
      cpSync(plan.sourceDir, elsewhere, { recursive: true });
      const forged = { ...plan, sourceDir: elsewhere };
      const { request } = await requestGrant({ plan: forged, requester }, deps([adapter]));
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("not a staged copy");
      expect(readReceipt("blog", env)).toBeNull();
    }, 30_000);

    it("review of #1247 N3: one agent keeps at most a few official requests waiting; another agent still can ask", async () => {
      // The room check reads open requests at the real clock.
      nowMs = Date.now();
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      const variants = [[], ["nba"], ["sales"], ["nba", "sales"]].slice(0, OFFICIAL_REQUESTS_PENDING_MAX);
      for (const allowAgents of variants) {
        const { reused } = await requestGrant({ plan: { ...plan, allowAgents }, requester }, deps([adapter]));
        expect(reused).toBe(false);
      }
      rmSync(requestStagingRoot(store), { recursive: true, force: true });
      await expect(
        buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false, askedBy: requester }, store),
      ).rejects.toMatchObject({ code: "APP_OFFICIAL_REQUESTS_PENDING" });
      // Refused before downloading or staging anything.
      expect(existsSync(requestStagingRoot(store))).toBe(false);
      const other = await buildOfficialAppPlan(
        { id: "blog", allowAgents: [], trust: false, askedBy: { agentId: "sales" } },
        store,
      );
      expect("upToDate" in other).toBe(false);
    });

    it("review of #1247 N2/N3: staged copies past the TTL or past the cap are pruned, oldest first", () => {
      const root = requestStagingRoot(store);
      const base = clock.getTime();
      const make = (name: string, ageMs: number) => {
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true });
        const at = new Date(base - ageMs);
        utimesSync(dir, at, at);
      };
      // Past the TTL alone, below the cap: only the expired copy goes.
      make("expired", STAGED_REQUEST_TTL_MS + 1000);
      make("fresh", 1000);
      pruneStagedChanges(store);
      expect(readdirSync(root).sort()).toEqual(["fresh"]);
      rmSync(join(root, "fresh"), { recursive: true, force: true });
      make("expired", STAGED_REQUEST_TTL_MS + 1000);
      for (let index = 0; index < STAGED_REQUEST_MAX + 2; index += 1)
        make(`copy-${String(index).padStart(2, "0")}`, (index + 1) * 1000);
      pruneStagedChanges(store);
      const left = readdirSync(root).sort();
      expect(left).not.toContain("expired");
      expect(left).toHaveLength(STAGED_REQUEST_MAX);
      // The two oldest (largest age) went; the newest stay.
      expect(left).toContain("copy-00");
      expect(left).not.toContain(`copy-${String(STAGED_REQUEST_MAX + 1).padStart(2, "0")}`);
    });

    it("review of #1247 N1: two plans that differ only in --now or in who loses the app are different requests", async () => {
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      const first = await requestGrant({ plan, requester }, deps([adapter]));
      const now = await requestGrant({ plan: { ...plan, skipCooldown: true }, requester }, deps([adapter]));
      const dropped = await requestGrant({ plan: { ...plan, exposureDropped: ["nba"] }, requester }, deps([adapter]));
      expect(now.request.id).not.toBe(first.request.id);
      expect(dropped.request.id).not.toBe(first.request.id);
    });

    it("review of #1247 N4: the card says every agent that sees the app loses it, not only the ones listed when asked", () => {
      const plan = buildAppRollbackPlanFixture();
      const pt = describeAppPlan(plan, "nba", "pt").lines.join("\n");
      expect(pt).toContain("todo agente que vê o app deixa de vê-lo até um novo pedido (no pedido: nba)");
      const en = describeAppPlan(plan, "nba", "en").lines.join("\n");
      expect(en).toContain("every agent that sees it stops seeing it until asked again (when asked: nba)");
    });

    it("a dry-run plan stages nothing", async () => {
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false, dryRun: true }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      expect(existsSync(plan.sourceDir)).toBe(false);
    });

    it("an edit of the staged copy after the ask applies nothing", async () => {
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      writeFileSync(join(plan.sourceDir, "ravi.app.json"), "{}\n");
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("changed after the request");
      expect(readReceipt("blog", env)).toBeNull();
    }, 30_000);

    it("a version blocked after the ask applies nothing", async () => {
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      addBlock({ repoDir: repo, id: "blog", version: "0.1.0", reason: "pulled", now: clock });
      signFile(join(repo, "blocklist.json"), signing.block);
      await prepareOfficialInstall("blog", { persist: true }, store).catch((error: unknown) => {
        // Refreshing the source saves the new blocklist; the blocked version itself is refused.
        expect((error as AppStoreError).code).toBeDefined();
      });
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("failed");
      expect(decided.request.reason).toContain("blocked");
      expect(readReceipt("blog", env)).toBeNull();
    }, 30_000);

    it("an update keeps the 24-hour wait, says when it is skipped, and is applied from the staged copy", async () => {
      const first = await prepareOfficialInstall("blog", {}, store);
      commitChange(first, store);
      officialApp("0.1.1", { description: "second" });
      publishRepo();
      await expect(buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store)).rejects.toMatchObject({
        code: "APP_UPDATE_COOLDOWN",
      });
      const plan = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false, skipCooldown: true }, store);
      if ("upToDate" in plan) throw new Error("expected a plan");
      expect(plan.from?.version).toBe("0.1.0");
      expect(plan.skipCooldown).toBe(true);
      expect(describeAppPlan(plan, "nba", "en").lines.join("\n")).toContain("skips the 24-hour wait");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      expect(readReceipt("blog", env)?.version).toBe("0.1.1");
    }, 30_000);

    it("a rollback goes back to the kept copy once the owner approves, and not if the app moved", async () => {
      commitChange(await prepareOfficialInstall("blog", {}, store), store);
      officialApp("0.1.1", { description: "second" });
      publishRepo();
      clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000);
      const update = await buildOfficialAppPlan({ id: "blog", allowAgents: [], trust: false }, store);
      if ("upToDate" in update) throw new Error("expected a plan");
      const updated = await requestGrant({ plan: update, requester }, deps([adapter]));
      decide(updated.request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      expect(readReceipt("blog", env)?.version).toBe("0.1.1");

      const plan = buildAppRollbackPlan("blog", store);
      expect(plan.origin).toBe("rollback");
      expect(plan.version).toBe("0.1.0");
      expect(describeAppPlan(plan, "nba", "pt").title).toBe("Pedido para voltar um app à versão anterior");
      const { request } = await requestGrant({ plan, requester }, deps([adapter]));
      expect(readReceipt("blog", env)?.version).toBe("0.1.1");
      const decided = decide(request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (decided.kind !== "decided") throw new Error("not decided");
      expect(decided.request.outcome).toBe("applied");
      expect(readReceipt("blog", env)?.version).toBe("0.1.0");

      // Asked again (it would go back to 0.1.1), but the app is uninstalled before the approval.
      const again = buildAppRollbackPlan("blog", store);
      const second = await requestGrant({ plan: again, requester }, deps([adapter]));
      uninstallApp("blog", store);
      const refused = decide(second.request.id, APPROVAL_TEST_SLACK_OWNER_PHONE, owner.id);
      if (refused.kind !== "decided") throw new Error("not decided");
      expect(refused.request.outcome).toBe("failed");
      expect(refused.request.reason).toContain("changed after the request");
      expect(readReceipt("blog", env)).toBeNull();
    }, 60_000);
  });
});
