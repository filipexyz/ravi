import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, inArray, like, sql } from "drizzle-orm";

import { handleAsaasWebhook } from "@/server/console/billing/asaas-webhook";
import { setPaymentProviderForTests } from "@/server/console/billing/asaas";
import type { PaymentChargeInput, PaymentProvider } from "@/server/console/billing/payment-provider";
import { db, schema } from "@/server/db";

import { type CloudContext, type CloudDeps, resolveCloudDeps } from "./access";
import { activeAgentKey, CLOUD_ACTIVE_AGENTS_METRIC, runCapsTick } from "./caps";
import { manifestGate } from "./catalog";
import { handleCloudCatalogAdminHttp } from "./catalog-admin";
import { routeCloudAgentsRequest } from "./cli";
import { setCloudCredential } from "./credential";
import { chargeRunCredits } from "./credits";
import type { CloudAgentRow } from "./deploy";
import { deployCloudAgent } from "./deploy";
import { isCloudAgentsError } from "./errors";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "./providers/fake";
import { getCloudRun, startCloudRun, stopCloudRun } from "./runs";
import { createCloudSchedule, runDueCloudSchedules } from "./schedules";
import type { CloudAgent, CloudCatalogEntry, CloudCatalogPack, CloudCredits, CloudManifest, CloudOrgSettings } from "./types";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { testRole } from "@/server/console/authorization/test-helpers";

// F3 against a migrated Console database, the fake provider and a fake payment
// provider: settings, credits through Ravi's gateway key, Pix top-ups posted by
// the payment webhook, monthly caps that pause, the active-agent metric,
// capability manifest approval, the curated catalog and its revenue report.
// Runs only with CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL) pointing at
// that database. Never reaches a real provider.
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const publisherOrgId = randomUUID();
const orgSlug = `cloud-f3-${suffix}`;
const publisherSlug = `cloud-pub-${suffix}`;
const project = { id: randomUUID(), slug: `f3-a-${suffix}` };
const project2 = { id: randomUUID(), slug: `f3-b-${suffix}` };
const publisherProject = { id: randomUUID(), slug: `f3-p-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  viewer: { id: randomUUID(), role: "viewer" },
  operator: { id: randomUUID(), role: "owner" },
} as const;
// Placeholders shaped like Anthropic keys; the fake provider accepts any key.
const ORG_KEY = `sk-ant-fake-${"3".repeat(32)}`;
const GATEWAY_KEY = `sk-ant-gateway-fake-${"4".repeat(24)}`;
const ADMIN_TOKEN = `test-admin-token-${randomBytes(16).toString("hex")}`;
const WEBHOOK_TOKEN = "fake-asaas-token";

const state = new FakeCloudProviderState();
let clock = Date.now();
const env = {
  RAVI_CLOUD_AGENTS_KEY: randomBytes(32).toString("base64"),
  RAVI_MCP_BASE_URL: "https://mcp.test.invalid",
  RAVI_CLOUD_USD_BRL: "5.5",
  RAVI_CLOUD_AGENTS_GATEWAY_ANTHROPIC_KEY: GATEWAY_KEY,
} as unknown as NodeJS.ProcessEnv;
const cloudDeps: CloudDeps = {
  providerFactory: fakeCloudProviderFactory(state),
  now: () => new Date(clock),
  env,
  mintRepositoryToken: async ({ repo }) => ({ url: `https://github.com/${repo}`, token: "fake-installation-token" }),
};

const charges: PaymentChargeInput[] = [];
const fakePayments: PaymentProvider = {
  name: "asaas",
  upsertCustomer: async () => ({ customerId: "cus_fake" }),
  createCharge: async (input) => {
    charges.push(input);
    return { paymentId: `pay_fake_${suffix}_${charges.length}`, status: "pending", invoiceUrl: `https://pay.test.invalid/i/${charges.length}`, paidAt: null };
  },
  findChargeByReference: async () => null,
  getCharge: async (paymentId) => ({ paymentId, status: "pending", invoiceUrl: null, paidAt: null }),
  getInstructions: async () => ({ pixCopyPaste: "00020126fakepix", pixQrCodePng: null, boletoLine: null }),
  cancelCharge: async () => {},
};

function ctx(user: keyof typeof users, deps: CloudDeps = cloudDeps): CloudContext {
  return {
    workspace: { user: { id: users[user].id }, organization: { id: orgId, slug: orgSlug }, membership: { role: testRole(users[user].role) } },
    requestId: `req-${randomUUID()}`,
    surface: "cli",
    deps,
  };
}

async function call(user: keyof typeof users, method: string, path: string, body: unknown = {}, deps?: CloudDeps) {
  const [route, search = ""] = path.split("?");
  const result = await routeCloudAgentsRequest(ctx(user, deps), method, route!.split("/").filter(Boolean), body, new URLSearchParams(search));
  if (result.kind !== "json") throw new Error("expected json");
  return result.payload as Record<string, unknown>;
}

async function errorCode(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (isCloudAgentsError(error)) return error.code;
    throw error;
  }
  return "ok";
}

async function agentRow(agentId: string) {
  const [row] = await db.select().from(schema.cloudAgents).where(eq(schema.cloudAgents.id, agentId)).limit(1);
  return row!;
}

async function runRow(runId: string) {
  const [row] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, runId)).limit(1);
  return row!;
}

/** Ends a running run with a list cost, through a sync. */
async function complete(runId: string, listCostCents: number) {
  const session = state.session((await runRow(runId)).providerSessionId!);
  state.setUsage(session.id, { listCostCents, inputTokens: 10, outputTokens: 10 });
  state.emit(session.id, [
    { kind: "message", role: "agent", text: "Done." },
    { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
  ]);
  clock += 15_000;
  return (await getCloudRun(ctx("dev"), runId)).run;
}

async function inboxFor(userId: string, eventType: string) {
  return db
    .select()
    .from(schema.agentInboxItems)
    .where(and(eq(schema.agentInboxItems.organizationId, orgId), eq(schema.agentInboxItems.targetId, userId), eq(schema.agentInboxItems.eventType, eventType)));
}

async function publish(input: { organizationId: string; projectId: string | null; kind: "agent" | "skill"; slug: string; files: Record<string, string> }) {
  const itemId = randomUUID();
  const versionId = randomUUID();
  const entries = Object.entries(input.files);
  await db.insert(schema.libraryItems).values({
    id: itemId,
    organizationId: input.organizationId,
    projectId: input.projectId,
    kind: input.kind,
    slug: input.slug,
    name: input.slug,
    description: `${input.slug} ${input.kind}`,
  });
  await db.insert(schema.libraryVersions).values({
    id: versionId,
    itemId,
    organizationId: input.organizationId,
    versionNumber: 1,
    status: "published",
    contentHash: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0),
    publishedAt: new Date(),
  });
  await db.insert(schema.libraryFiles).values(
    entries.map(([path, content]) => ({
      versionId,
      path,
      content,
      bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    })),
  );
  await db
    .update(schema.libraryItems)
    .set({ currentVersionId: versionId, currentVersionNumber: 1, publishedAt: new Date() })
    .where(eq(schema.libraryItems.id, itemId));
  return itemId;
}

async function admin(method: "GET" | "POST", path: string, body?: unknown, token = ADMIN_TOKEN) {
  const segments = path.split("?")[0]!.split("/").filter(Boolean);
  const response = await handleCloudCatalogAdminHttp(
    new Request(`https://console.test.invalid/api/internal/admin/cloud-catalog/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    segments,
    () => new Date(clock),
  );
  return { status: response.status, body: (await response.json()) as { status: string; code?: string; result?: Record<string, unknown> } };
}

const tick = () =>
  runCapsTick({ cloudDeps, deps: resolveCloudDeps(cloudDeps), late: () => false, step: async (_fallback, run) => run() });

let previousAdminToken: string | undefined;

describeDb("cloud agents F3 (db, fake providers)", () => {
  beforeAll(async () => {
    previousAdminToken = process.env.RAVI_ADMIN_TOKEN;
    process.env.RAVI_ADMIN_TOKEN = ADMIN_TOKEN;
    setPaymentProviderForTests(fakePayments);
    const all = Object.entries(users);
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: `f3-${suffix}-${label}@example.test`, displayName: label })));
    await db.insert(schema.platformOperators).values({ userId: users.operator.id, source: "env_allowlist" });
    await db.insert(schema.organizations).values([
      { id: orgId, slug: orgSlug, name: "F3 org" },
      { id: publisherOrgId, slug: publisherSlug, name: "Agency" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      ...all.filter(([label]) => label !== "operator").map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role })),
      { organizationId: publisherOrgId, userId: users.operator.id, role: "owner" },
    ]));
    await db.insert(schema.projects).values([
      { id: project.id, organizationId: orgId, slug: project.slug, name: "F3 project" },
      { id: project2.id, organizationId: orgId, slug: project2.slug, name: "F3 second project" },
      { id: publisherProject.id, organizationId: publisherOrgId, slug: publisherProject.slug, name: "Agency project" },
    ]);
    await publish({
      organizationId: orgId,
      projectId: project.id,
      kind: "agent",
      slug: "helper",
      files: { "AGENTS.md": "# Helper\n", "agent.json": JSON.stringify({ model: "sonnet" }) },
    });
    await publish({
      organizationId: orgId,
      projectId: project.id,
      kind: "agent",
      slug: "crm-bot",
      files: {
        "AGENTS.md": "# CRM bot\n",
        "agent.json": JSON.stringify({ cloud: { mcp: { servers: [{ name: "crm", url: "https://crm.example.test/mcp" }] } } }),
      },
    });
    // The installing organization already has a skill of the catalog skill's name.
    await publish({ organizationId: orgId, projectId: null, kind: "skill", slug: "prospecting", files: { "SKILL.md": "# Ours\n" } });
    await publish({ organizationId: publisherOrgId, projectId: null, kind: "skill", slug: "prospecting", files: { "SKILL.md": "# Prospecting\n\nFind leads.\n" } });
    await publish({
      organizationId: publisherOrgId,
      projectId: publisherProject.id,
      kind: "agent",
      slug: "sdr",
      files: { "AGENTS.md": "# SDR\n", "agent.json": JSON.stringify({ model: "sonnet", skills: ["org/prospecting"] }) },
    });
    await publish({
      organizationId: publisherOrgId,
      projectId: null,
      kind: "agent",
      slug: "faq",
      files: { "AGENTS.md": "# FAQ\n", "agent.json": JSON.stringify({ model: "haiku" }) },
    });
    await setCloudCredential(ctx("owner"), { provider: "anthropic", apiKey: ORG_KEY });
  });

  afterAll(async () => {
    setPaymentProviderForTests(undefined);
    if (previousAdminToken === undefined) delete process.env.RAVI_ADMIN_TOKEN;
    else process.env.RAVI_ADMIN_TOKEN = previousAdminToken;
    await db.delete(schema.billingProviderEvents).where(like(schema.billingProviderEvents.providerPaymentId, `pay_fake_${suffix}_%`));
    await db.delete(schema.cloudCatalogPacks).where(eq(schema.cloudCatalogPacks.publisherOrganizationId, publisherOrgId));
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgId}::uuid, ${publisherOrgId}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  let helper: CloudAgent;
  let crmBot: CloudAgent;

  test("settings: created on first read, owner/admin writes, caps validated", async () => {
    const { settings } = (await call("viewer", "GET", "settings")) as { settings: CloudOrgSettings };
    expect(settings).toMatchObject({ billingMode: "byok", monthlyCapUsd: null, dailyEventRunsCap: 200, pausedAt: null, gatewayAvailable: true });
    expect(settings.webhook.url).toBeNull();
    expect(await errorCode(call("dev", "POST", "settings", { dailyEventRunsCap: 50 }))).toBe("forbidden");
    expect(await errorCode(call("owner", "POST", "settings", { dailyEventRunsCap: 0 }))).toBe("validation_failed");
    expect(await errorCode(call("owner", "POST", "settings", { dailyEventRunsCap: 1001 }))).toBe("validation_failed");
    expect(await errorCode(call("owner", "POST", "settings", { monthlyCapUsd: -1 }))).toBe("validation_failed");
    expect(await errorCode(call("owner", "POST", "settings", { billingMode: "free" }))).toBe("validation_failed");
    const updated = (await call("owner", "POST", "settings", { dailyEventRunsCap: 50 })).settings as CloudOrgSettings;
    expect(updated.dailyEventRunsCap).toBe(50);
    // Credits need the gateway key and a rate on the deployment.
    const bare = { ...cloudDeps, env: { ...env, RAVI_CLOUD_AGENTS_GATEWAY_ANTHROPIC_KEY: "" } };
    expect(await errorCode(call("owner", "POST", "settings", { billingMode: "credits" }, bare))).toBe("cloud_agents_unconfigured");
    expect(((await call("owner", "GET", "settings", {}, bare)).settings as CloudOrgSettings).gatewayAvailable).toBe(false);
  });

  test("manifest gate: who approves at deploy", async () => {
    const now = new Date(clock);
    const plain: CloudManifest = {
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      placement: "cloud",
      writes: "ask",
      networking: "limited",
      allowedHosts: [],
      mcpServers: [],
      raviOps: [],
      secrets: [],
      repositories: [],
      memory: null,
      office: [],
      web: { search: false, fetch: false, allowedDomains: [], blockedDomains: [] },
      askHuman: true,
      workflows: false,
    };
    const extra = { ...plain, mcpServers: ["crm"] };
    const approved = { manifestApprovedHash: "h1", manifestApprovedByUserId: users.owner.id, manifestApprovedAt: now, catalogEntryId: null } as CloudAgentRow;
    expect(await manifestGate(ctx("owner"), null, extra, "h2", now)).toMatchObject({ status: "ready", approvedHash: "h2", approvedByUserId: users.owner.id });
    expect(await manifestGate(ctx("dev"), null, plain, "h3", now)).toMatchObject({ status: "ready", approvedHash: "h3", approvedByUserId: null });
    expect(await manifestGate(ctx("dev"), approved, extra, "h1", now)).toMatchObject({ status: "ready", approvedByUserId: users.owner.id });
    expect(await manifestGate(ctx("dev"), approved, extra, "h4", now)).toMatchObject({ status: "awaiting_approval", approvedHash: "h1" });
    // A catalog install needs an admin even when plain.
    expect(await manifestGate(ctx("dev"), { ...approved, catalogEntryId: randomUUID() }, plain, "h5", now)).toMatchObject({ status: "awaiting_approval" });
  });

  test("manifest approval: a developer's non-plain deploy waits for an admin; runs are refused", async () => {
    helper = (await deployCloudAgent(ctx("dev"), { project: project.slug, agent: "helper" })).agent;
    expect(helper).toMatchObject({ status: "ready", manifest: { approved: true } });
    crmBot = (await deployCloudAgent(ctx("dev"), { project: project.slug, agent: "crm-bot" })).agent;
    expect(crmBot).toMatchObject({ status: "awaiting_approval", manifest: { approved: false } });
    expect(crmBot.manifest.value?.mcpServers).toEqual(["crm"]);
    const asked = await inboxFor(users.owner.id, "cloud_agents.manifest.approval_requested");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ severity: "action_required", sourceId: crmBot.id });
    expect(await inboxFor(users.dev.id, "cloud_agents.manifest.approval_requested")).toHaveLength(0);

    for (const agent of ["crm-bot", crmBot.id]) {
      expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent, prompt: "Sync the CRM" }))).toBe("cloud_agent_awaiting_approval");
    }
    expect(await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.agentId, crmBot.id))).toHaveLength(0);

    expect(await errorCode(call("dev", "POST", `agents/${crmBot.id}/approve`))).toBe("forbidden");
    const approved = (await call("owner", "POST", `agents/${crmBot.id}/approve`)).agent as CloudAgent;
    expect(approved).toMatchObject({ status: "ready", manifest: { approved: true, hash: crmBot.manifest.hash } });
    // The approved hash stays approved when a developer deploys it again.
    expect((await deployCloudAgent(ctx("dev"), { project: project.slug, agent: "crm-bot" })).agent.status).toBe("ready");
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "crm-bot", prompt: "Sync the CRM" });
    expect(run.status).toBe("running");
    await stopCloudRun(ctx("dev"), run.id);
  });

  test("caps: an agent's cap pauses it once, schedules skip it, raising the cap resumes", async () => {
    expect(await errorCode(call("dev", "POST", `agents/${helper.id}/cap`, { monthlyCapUsd: 1 }))).toBe("forbidden");
    expect(await errorCode(call("owner", "POST", `agents/${helper.id}/cap`, { monthlyCapUsd: 0 }))).toBe("validation_failed");
    const capped = (await call("owner", "POST", `agents/${helper.id}/cap`, { monthlyCapUsd: 1 })).agent as CloudAgent;
    expect(capped.cap).toMatchObject({ monthlyCapUsd: 1, monthSpentUsd: 0, pausedAt: null });

    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Expensive", budgetUsd: 2 });
    expect((await complete(run.id, 120)).status).toBe("completed");
    const paused = await agentRow(helper.id);
    expect(paused.pausedAt).not.toBeNull();
    expect(paused.pausedReason).toContain("US$ 1.00");
    const alerts = await inboxFor(users.owner.id, "cloud_agents.cap.reached");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("action_required");
    expect(await inboxFor(users.dev.id, "cloud_agents.cap.reached")).toHaveLength(0);
    const serialized = (await call("dev", "GET", `agents/${helper.id}`)).agent as CloudAgent;
    expect(serialized.cap).toMatchObject({ monthlyCapUsd: 1, monthSpentUsd: 1.2 });
    expect(serialized.cap.pausedAt).not.toBeNull();

    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Again" }))).toBe("cloud_monthly_cap_reached");

    // A due schedule of a paused agent skips its slot.
    const { schedule } = await createCloudSchedule(ctx("dev"), { project: project.slug, agent: helper.id, cron: "0 9 * * *", timezone: "UTC", prompt: "Daily" });
    await db.update(schema.cloudAgentSchedules).set({ nextRunAt: new Date(clock - 60_000) }).where(eq(schema.cloudAgentSchedules.id, schedule.id));
    await runDueCloudSchedules(cloudDeps, resolveCloudDeps(cloudDeps));
    const [skipped] = await db.select().from(schema.cloudAgentSchedules).where(eq(schema.cloudAgentSchedules.id, schedule.id));
    expect(skipped!.lastError).toStartWith("Skipped:");
    expect(skipped!.lastRunId).toBeNull();
    await db.delete(schema.cloudAgentSchedules).where(eq(schema.cloudAgentSchedules.id, schedule.id));

    const raised = (await call("owner", "POST", `agents/${helper.id}/cap`, { monthlyCapUsd: 10 })).agent as CloudAgent;
    expect(raised.cap.pausedAt).toBeNull();
    const resumed = await startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Resumed", budgetUsd: 2 });
    expect(resumed.run.status).toBe("running");
    await stopCloudRun(ctx("dev"), resumed.run.id);
  });

  test("caps: the organization's cap, crossing it, and the monthly reset", async () => {
    // A cap already spent pauses at once; removing it resumes.
    const paused = (await call("owner", "POST", "settings", { monthlyCapUsd: 1 })).settings as CloudOrgSettings;
    expect(paused.monthSpentUsd).toBeGreaterThanOrEqual(1.2);
    expect(paused.pausedAt).not.toBeNull();
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Org paused" }))).toBe("cloud_monthly_cap_reached");
    expect(((await call("owner", "POST", "settings", { monthlyCapUsd: null })).settings as CloudOrgSettings).pausedAt).toBeNull();

    // A run that takes the organization's spend to its cap pauses it, and admins hear once.
    const spent = ((await call("owner", "GET", "settings")).settings as CloudOrgSettings).monthSpentUsd;
    await call("owner", "POST", "settings", { monthlyCapUsd: Math.round((spent + 1) * 100) / 100 });
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Crosses", budgetUsd: 2 });
    await complete(run.id, 150);
    const settings = (await call("viewer", "GET", "settings")).settings as CloudOrgSettings;
    expect(settings.pausedAt).not.toBeNull();
    expect(settings.pausedReason).toContain("organization's monthly cap");
    const orgAlerts = (await inboxFor(users.owner.id, "cloud_agents.cap.reached")).filter((item) => item.sourceId === orgId);
    expect(orgAlerts).toHaveLength(1);

    // Pauses of an earlier month clear on the tick.
    const lastMonth = new Date(Date.UTC(new Date(clock).getUTCFullYear(), new Date(clock).getUTCMonth() - 1, 20));
    await db.update(schema.cloudAgentOrgSettings).set({ pausedAt: lastMonth }).where(eq(schema.cloudAgentOrgSettings.organizationId, orgId));
    await db.update(schema.cloudAgents).set({ pausedAt: lastMonth, pausedReason: "Last month." }).where(eq(schema.cloudAgents.id, crmBot.id));
    await call("owner", "POST", `agents/${helper.id}/cap`, { monthlyCapUsd: null });
    await call("owner", "POST", "settings", { monthlyCapUsd: null });
    await tick();
    expect((await agentRow(crmBot.id)).pausedAt).toBeNull();
    expect(((await call("viewer", "GET", "settings")).settings as CloudOrgSettings).pausedAt).toBeNull();
  });

  test("active agents: one event per ready agent per month", async () => {
    await tick();
    await tick();
    const month = `${new Date(clock).getUTCFullYear()}-${String(new Date(clock).getUTCMonth() + 1).padStart(2, "0")}`;
    const events = await db
      .select()
      .from(schema.usageEvents)
      .where(and(eq(schema.usageEvents.organizationId, orgId), eq(schema.usageEvents.metricKey, CLOUD_ACTIVE_AGENTS_METRIC)));
    expect(events.map((event) => event.idempotencyKey).sort()).toEqual([activeAgentKey(helper.id, month), activeAgentKey(crmBot.id, month)].sort());
    expect(events.every((event) => event.quantity === "1.000000" || Number(event.quantity) === 1)).toBe(true);
  });

  test("credits: Pix top-up, posted once by the payment webhook, refunds", async () => {
    expect(await errorCode(call("owner", "POST", "credits/topup", { amountBrl: 100 }))).toBe("validation_failed");
    await db.insert(schema.billingAccounts).values({
      organizationId: orgId,
      provider: "asaas",
      legalName: "F3 Ltda",
      taxId: "12345678909",
      billingEmail: `billing-${suffix}@example.test`,
    });
    expect(await errorCode(call("dev", "POST", "credits/topup", { amountBrl: 100 }))).toBe("forbidden");
    expect(await errorCode(call("owner", "POST", "credits/topup", { amountBrl: 19.99 }))).toBe("validation_failed");
    expect(await errorCode(call("owner", "POST", "credits/topup", { amountBrl: 5000.01 }))).toBe("validation_failed");
    expect(await errorCode(call("owner", "POST", "credits/topup", { amountBrl: 20.005 }))).toBe("validation_failed");

    const topup = (await call("owner", "POST", "credits/topup", { amountBrl: 100 })) as { entry: CloudCredits["entries"][number]; credits: CloudCredits };
    expect(topup.entry).toMatchObject({ kind: "topup", amountBrl: 100, status: "pending", pixCopyPaste: "00020126fakepix", fxRate: "5.5" });
    expect(topup.entry.paymentUrl).toStartWith("https://pay.test.invalid/");
    expect(topup.credits.balanceBrl).toBe(0);
    expect(charges.at(-1)).toMatchObject({ method: "pix", amountCents: 10_000, invoiceId: `cloud_credits:${topup.entry.id}` });
    const paymentId = `pay_fake_${suffix}_${charges.length}`;

    const webhook = (id: string, event: string) =>
      handleAsaasWebhook({
        token: WEBHOOK_TOKEN,
        expectedToken: WEBHOOK_TOKEN,
        requestId: `req-${randomUUID()}`,
        body: { id, event, payment: { id: paymentId, status: "RECEIVED", value: 100, externalReference: `cloud_credits:${topup.entry.id}` } },
      });
    expect((await webhook(`evt_${suffix}_1`, "PAYMENT_RECEIVED")).body).toMatchObject({ outcome: "credit_posted" });
    expect((await webhook(`evt_${suffix}_1`, "PAYMENT_RECEIVED")).body).toMatchObject({ duplicate: true });
    expect((await webhook(`evt_${suffix}_2`, "PAYMENT_CONFIRMED")).body).toMatchObject({ outcome: "no_change" });
    const credits = (await call("viewer", "GET", "credits")).credits as CloudCredits;
    expect(credits).toMatchObject({ mode: "byok", balanceBrl: 100, fxRate: "5.5" });
    expect(credits.entries.find((entry) => entry.id === topup.entry.id)).toMatchObject({ status: "posted" });

    // A second top-up refunded after it was posted takes the credit back once.
    const second = (await call("owner", "POST", "credits/topup", { amountBrl: 50 })) as { entry: { id: string } };
    const secondPayment = `pay_fake_${suffix}_${charges.length}`;
    const notify = (id: string, event: string) =>
      handleAsaasWebhook({
        token: WEBHOOK_TOKEN,
        expectedToken: WEBHOOK_TOKEN,
        requestId: `req-${randomUUID()}`,
        body: { id, event, payment: { id: secondPayment, status: "RECEIVED", externalReference: `cloud_credits:${second.entry.id}` } },
      });
    await notify(`evt_${suffix}_3`, "PAYMENT_RECEIVED");
    expect(((await call("viewer", "GET", "credits")).credits as CloudCredits).balanceBrl).toBe(150);
    expect((await notify(`evt_${suffix}_4`, "PAYMENT_REFUNDED")).body).toMatchObject({ outcome: "credit_refunded" });
    expect((await notify(`evt_${suffix}_5`, "PAYMENT_REFUNDED")).body).toMatchObject({ outcome: "no_change" });
    expect(((await call("viewer", "GET", "credits")).credits as CloudCredits).balanceBrl).toBe(100);
  });

  test("credits mode: runs use the gateway key, need the balance and are charged once at list price", async () => {
    // Switching waits for active runs.
    const active = await startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Busy", budgetUsd: 1 });
    expect(await errorCode(call("owner", "POST", "settings", { billingMode: "credits" }))).toBe("validation_failed");
    await stopCloudRun(ctx("dev"), active.run.id);
    expect(((await call("owner", "POST", "settings", { billingMode: "credits" })).settings as CloudOrgSettings).billingMode).toBe("credits");
    // The first run after the switch redeploys the agent with the gateway key, before any check.
    const before = state.calls.length;

    // R$ 100 posted; a US$ 20 budget is R$ 110.
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Too big", budgetUsd: 20 }))).toBe(
      "cloud_credits_insufficient",
    );
    const noRate = { ...cloudDeps, env: { ...env, RAVI_CLOUD_USD_BRL: "" } };
    expect(await errorCode(startCloudRun(ctx("dev", noRate), { project: project.slug, agent: "helper", prompt: "No rate", budgetUsd: 1 }))).toBe(
      "cloud_agents_unconfigured",
    );

    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "On credits", budgetUsd: 2 });
    expect(run).toMatchObject({ status: "running", billingMode: "credits" });
    const calls = state.calls.slice(before);
    // Redeployed with the gateway key, then the session on it too.
    expect(calls.filter((entry) => entry.method === "upsertAgent").map((entry) => entry.apiKey)).toEqual([GATEWAY_KEY]);
    expect(calls.filter((entry) => entry.method === "createSession").map((entry) => entry.apiKey)).toEqual([GATEWAY_KEY]);
    expect(calls.every((entry) => entry.apiKey === GATEWAY_KEY)).toBe(true);
    expect(((await agentRow(helper.id)).configJson as { credentialId?: string }).credentialId).toBe("gateway");

    // R$ 11 of this run's budget is reserved: a US$ 17 budget (R$ 93.50) no longer fits.
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Reserved", budgetUsd: 17 }))).toBe(
      "cloud_credits_insufficient",
    );

    const done = await complete(run.id, 42);
    // ceil(0.42 * 5.5 * 100) = 231 cents.
    expect(done).toMatchObject({ status: "completed", costUsd: 0.42, chargedBrl: 2.31, billingMode: "credits" });
    await chargeRunCredits(await runRow(run.id), resolveCloudDeps(cloudDeps));
    const entries = await db
      .select()
      .from(schema.cloudCreditLedger)
      .where(and(eq(schema.cloudCreditLedger.runId, run.id), eq(schema.cloudCreditLedger.kind, "run")));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ amountBrlCents: -231, usdMicros: 420_000, fxRate: "5.5", status: "posted" });
    const credits = (await call("viewer", "GET", "credits")).credits as CloudCredits;
    expect(credits).toMatchObject({ mode: "credits", balanceBrl: 97.69, monthSpentBrl: 2.31 });

    // Back to the organization's key: the next deploy recreates the provider objects with it, and BYOK runs are never charged.
    await call("owner", "POST", "settings", { billingMode: "byok" });
    const redeployed = state.calls.length;
    expect((await deployCloudAgent(ctx("dev"), { project: project.slug, agent: "helper" })).changed).toBe(true);
    expect(state.calls.slice(redeployed).every((entry) => entry.apiKey === ORG_KEY)).toBe(true);
    const byok = await startCloudRun(ctx("dev"), { project: project.slug, agent: "helper", prompt: "Own key", budgetUsd: 1 });
    expect((await complete(byok.run.id, 30)).chargedBrl).toBeNull();
    expect(await db.select().from(schema.cloudCreditLedger).where(eq(schema.cloudCreditLedger.runId, byok.run.id))).toHaveLength(0);
  });

  let sdrEntry: CloudCatalogEntry;
  let faqEntry: CloudCatalogEntry;
  let pack: CloudCatalogPack;

  test("catalog curation: operator routes behind the admin token", async () => {
    expect((await admin("GET", "", undefined, "wrong-token-of-enough-length")).status).toBe(401);
    const notOperator = await admin("POST", "entries", {
      slug: `sdr-${suffix}`,
      publisher: publisherSlug,
      agent: "sdr",
      summary: "Finds leads.",
      operator: users.owner.id,
    });
    expect(notOperator).toMatchObject({ status: 403, body: { code: "forbidden" } });

    const sdr = await admin("POST", "entries", {
      slug: `sdr-${suffix}`,
      publisher: publisherSlug,
      agent: "sdr",
      summary: "Finds leads.",
      sector: "sales",
      operator: `f3-${suffix}-operator@example.test`,
    });
    expect(sdr.status).toBe(200);
    sdrEntry = sdr.body.result!.entry as CloudCatalogEntry;
    expect(sdrEntry).toMatchObject({ status: "listed", sector: "sales", publisher: { id: publisherOrgId, name: "Agency" } });
    expect(sdrEntry.manifest).toMatchObject({ model: "claude-sonnet-5-5", writes: "ask" });
    const [stored] = await db.select().from(schema.cloudCatalogEntries).where(eq(schema.cloudCatalogEntries.id, sdrEntry.id));
    expect(stored!.curatedByUserId).toBe(users.operator.id);

    faqEntry = (await admin("POST", "entries", { slug: `faq-${suffix}`, publisher: publisherOrgId, agent: "faq", summary: "Answers." })).body.result!
      .entry as CloudCatalogEntry;
    expect(await admin("POST", "packs", { slug: `pack-${suffix}`, publisher: publisherSlug, name: "Sales pack", summary: "x", entries: [faqEntry.id], revenueShareBps: 6000 })).toMatchObject({
      status: 400,
    });
    const created = await admin("POST", "packs", {
      slug: `pack-${suffix}`,
      publisher: publisherSlug,
      name: "Sales pack",
      summary: "Sales agents.",
      sector: "sales",
      entries: [`sdr-${suffix}`, faqEntry.id],
      revenueShareBps: 2000,
    });
    expect(created.status).toBe(200);
    pack = created.body.result!.pack as CloudCatalogPack;
    expect(pack.entries.map((entry) => entry.id)).toEqual([sdrEntry.id, faqEntry.id]);

    const { entries, packs } = (await call("viewer", "GET", "catalog")) as { entries: CloudCatalogEntry[]; packs: CloudCatalogPack[] };
    expect(entries.filter((entry) => [sdrEntry.id, faqEntry.id].includes(entry.id)).map((entry) => entry.installed)).toEqual([false, false]);
    expect(packs.find((candidate) => candidate.id === pack.id)?.revenueShareBps).toBe(2000);
  });

  let installedSdr: CloudAgent;

  test("catalog install: a copy with its skills in the organization's Library, awaiting an admin", async () => {
    expect(await errorCode(call("viewer", "POST", `catalog/${sdrEntry.id}/install`, { project: project.slug }))).toBe("forbidden");
    const result = (await call("dev", "POST", `catalog/${sdrEntry.id}/install`, { project: project.slug })) as { installId: string; agents: CloudAgent[] };
    expect(result.agents).toHaveLength(1);
    installedSdr = result.agents[0]!;
    expect(installedSdr).toMatchObject({ status: "awaiting_approval", catalogEntryId: sdrEntry.id, library: { slug: "sdr", scope: "org" } });
    expect(installedSdr.manifest.hash).toBe(sdrEntry.manifestHash);

    // The skill is copied under a free slug and the agent points at the copy, never at the organization's own skill.
    const items = await db
      .select()
      .from(schema.libraryItems)
      .where(and(eq(schema.libraryItems.organizationId, orgId), eq(schema.libraryItems.slug, "prospecting-2")));
    expect(items).toHaveLength(1);
    const [agentJson] = await db
      .select({ content: schema.libraryFiles.content })
      .from(schema.libraryFiles)
      .innerJoin(schema.libraryItems, eq(schema.libraryItems.currentVersionId, schema.libraryFiles.versionId))
      .where(and(eq(schema.libraryItems.id, installedSdr.library.itemId), eq(schema.libraryFiles.path, "agent.json")));
    expect(JSON.parse(agentJson!.content).skills).toEqual(["org/prospecting-2"]);
    const [version] = await db.select().from(schema.libraryVersions).where(eq(schema.libraryVersions.itemId, installedSdr.library.itemId));
    expect(version!.note).toContain(`sdr-${suffix}`);
    const uploaded = state.calls.filter((entry) => entry.method === "ensureSkill").at(-1)!.args[0] as { files: { content: string }[] };
    expect(uploaded.files.map((file) => file.content).join()).toContain("Find leads.");

    const [install] = await db.select().from(schema.cloudCatalogInstalls).where(eq(schema.cloudCatalogInstalls.id, result.installId));
    expect(install).toMatchObject({ entryId: sdrEntry.id, packId: null, publisherOrganizationId: publisherOrgId, agentIdsJson: [installedSdr.id] });
    expect((await inboxFor(users.owner.id, "cloud_agents.manifest.approval_requested")).some((item) => item.sourceId === installedSdr.id)).toBe(true);
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: installedSdr.id, prompt: "Prospect" }))).toBe(
      "cloud_agent_awaiting_approval",
    );
    expect(await errorCode(call("dev", "POST", `catalog/${sdrEntry.id}/install`, { project: project.slug }))).toBe("validation_failed");
  });

  test("catalog packs: an admin's install is ready; unlisted entries leave the catalog", async () => {
    const result = (await call("owner", "POST", `catalog/packs/${pack.id}/install`, { project: project2.slug })) as { installId: string; agents: CloudAgent[] };
    expect(result.agents.map((agent) => [agent.catalogEntryId, agent.status])).toEqual([
      [sdrEntry.id, "ready"],
      [faqEntry.id, "ready"],
    ]);
    // The second copy of the agent and of its skill take the next free slugs.
    expect(result.agents[0]!.library.slug).toBe("sdr-2");
    const [install] = await db.select().from(schema.cloudCatalogInstalls).where(eq(schema.cloudCatalogInstalls.id, result.installId));
    expect(install).toMatchObject({ packId: pack.id, entryId: null, agentIdsJson: result.agents.map((agent) => agent.id) });
    expect(await errorCode(call("owner", "POST", `catalog/packs/${pack.id}/install`, { project: project2.slug }))).toBe("validation_failed");

    const listed = (await call("viewer", "GET", "catalog")) as { entries: CloudCatalogEntry[] };
    expect(listed.entries.find((entry) => entry.id === faqEntry.id)?.installed).toBe(true);

    expect((await admin("POST", `entries/${faqEntry.id}/unlist`, {})).status).toBe(200);
    const after = (await call("viewer", "GET", "catalog")) as { entries: CloudCatalogEntry[]; packs: CloudCatalogPack[] };
    expect(after.entries.some((entry) => entry.id === faqEntry.id)).toBe(false);
    expect(after.packs.find((candidate) => candidate.id === pack.id)?.entries.map((entry) => entry.id)).toEqual([sdrEntry.id]);
    expect(await errorCode(call("owner", "POST", `catalog/${faqEntry.id}/install`, { project: project.slug }))).toBe("not_found");
    const operators = (await admin("GET", "")).body.result as { entries: CloudCatalogEntry[] };
    expect(operators.entries.find((entry) => entry.id === faqEntry.id)?.status).toBe("unlisted");
  });

  test("catalog revenue: active-agent months of installed agents times the pack's share", async () => {
    await tick();
    const month = `${new Date(clock).getUTCFullYear()}-${String(new Date(clock).getUTCMonth() + 1).padStart(2, "0")}`;
    expect((await admin("GET", "revenue?month=2026-13")).status).toBe(400);
    const report = async () => {
      const result = (await admin("GET", `revenue?month=${month}`)).body.result as {
        publishers: { publisher: { id: string }; activeAgentMonths: number; revenueShareAgentMonths: number }[];
      };
      return result.publishers.find((line) => line.publisher.id === publisherOrgId);
    };
    // The pack's two ready agents; the entry install still awaits approval, so it is not active.
    expect(await report()).toMatchObject({ activeAgentMonths: 2, revenueShareAgentMonths: 0.4 });
    await call("owner", "POST", `agents/${installedSdr.id}/approve`);
    await tick();
    // An entry installed on its own carries no share.
    expect(await report()).toMatchObject({ activeAgentMonths: 3, revenueShareAgentMonths: 0.4 });
  });
});
