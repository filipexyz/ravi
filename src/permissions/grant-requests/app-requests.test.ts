import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_TEST_LEAD_PHONE,
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { addContactTag } from "../../contacts.js";
import { buildAppAllowPlan, buildAppInstallPlan, buildAppTrustPlan } from "../../apps/owner-request.js";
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
        agentId: "nba",
        agentLabel: "nba",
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
  });
});
