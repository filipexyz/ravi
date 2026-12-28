import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { CliApiError } from "@/server/cli/errors";
import { ConsoleApiError } from "@/server/console/api-error";
import {
  AGENT_INBOX_TARGET_LOCAL_INSTALLATION,
  AGENT_INBOX_TARGET_USER,
  type AgentInboxWorkspace,
  isInboxItemVisibleToInstallation,
  pollInbox,
  recordAgentInboxItem,
  upsertGlobalInboxSubscription,
} from "@/server/console/agent-inbox";
import { usageForPeriod } from "@/server/console/billing/invoices";
import { runOperation } from "@/server/console/operations";
import { cloudRunsOperations } from "@/server/console/operations/cloud-runs";
import { cloudAgentsOperations } from "@/server/console/operations/cloud-agents";
import { db, schema } from "@/server/db";

import type { CloudContext, CloudDeps } from "./access";
import { decideCloudApproval } from "./approvals";
import { handleCloudAgentsCliRequest } from "./cli";
import { setCloudCredential } from "./credential";
import { isCloudAgentsError } from "./errors";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "./providers/fake";
import { CLOUD_USAGE_METRICS } from "./records";
import { downloadCloudRunOutput, getCloudRun, listCloudRunEvents, listCloudRuns, sendCloudRunMessage, startCloudRun, stopCloudRun } from "./runs";
import { withRoleIds, testRole } from "@/server/console/authorization/test-helpers";

// F0 against a migrated Console database and the fake provider: inbox items
// reach only the installations they target, a run is seen only by its person,
// its starter and owners/admins (CLI, Console and MCP alike), and run usage is
// billable. Runs only with CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL).
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const orgSlug = `cloud-vis-${suffix}`;
const project = { id: randomUUID(), slug: `cloud-vis-p-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  dev2: { id: randomUUID(), role: "developer" },
} as const;
const installations = {
  devMac: { id: randomUUID(), userId: users.dev.id },
  devLaptop: { id: randomUUID(), userId: users.dev.id },
  dev2Mac: { id: randomUUID(), userId: users.dev2.id },
} as const;
const FAKE_API_KEY = `sk-ant-fake-${"2".repeat(32)}`;
// Mid-month, so the billing period of every usage event is known.
const PERIOD = "2026-10";
let clock = Date.parse("2026-10-15T15:00:00.000Z");

const state = new FakeCloudProviderState();
const env = { RAVI_CLOUD_AGENTS_KEY: randomBytes(32).toString("base64"), RAVI_MCP_BASE_URL: "https://mcp.test.invalid" } as unknown as NodeJS.ProcessEnv;
const cloudDeps: CloudDeps = {
  providerFactory: fakeCloudProviderFactory(state),
  now: () => new Date(clock),
  env,
  mintRepositoryToken: async ({ repo }) => ({ url: `https://github.com/${repo}`, token: "fake-installation-token" }),
};

function ctx(user: keyof typeof users): CloudContext {
  return {
    workspace: { user: { id: users[user].id }, organization: { id: orgId }, membership: { role: testRole(users[user].role) } },
    requestId: `req-${randomUUID()}`,
    surface: "console",
    deps: cloudDeps,
  };
}

async function errorCode(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (isCloudAgentsError(error)) return error.code;
    if (error instanceof ConsoleApiError) return error.payload.error;
    if (error instanceof CliApiError) return error.code;
    throw error;
  }
  return "ok";
}

async function runRow(runId: string) {
  const [row] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} missing`);
  return row;
}

function inboxWorkspace(installation: keyof typeof installations): AgentInboxWorkspace {
  const record = installations[installation];
  return {
    user: { id: record.userId },
    organization: { id: orgId, name: "Cloud visibility test", slug: orgSlug },
    membership: { role: testRole("developer") },
    localInstallation: { id: record.id, name: installation, capabilitiesJson: [] },
  };
}

function operationActor(user: keyof typeof users) {
  return {
    kind: "member" as const,
    organizationId: orgId,
    userId: users[user].id,
    email: null,
    orgRole: testRole(users[user].role),
    surface: "mcp" as const,
    requestId: `req-${randomUUID()}`,
    site: null,
    pagesSessionId: null,
  };
}

async function publishAgent(slug: string, files: Record<string, string>) {
  const itemId = randomUUID();
  const versionId = randomUUID();
  const entries = Object.entries(files);
  await db.insert(schema.libraryItems).values({ id: itemId, organizationId: orgId, projectId: project.id, kind: "agent", slug, name: slug, description: `${slug} agent` });
  await db.insert(schema.libraryVersions).values({
    id: versionId,
    itemId,
    organizationId: orgId,
    versionNumber: 1,
    status: "published",
    contentHash: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0),
    publishedAt: new Date(),
  });
  await db.insert(schema.libraryFiles).values(
    entries.map(([path, content]) => ({ versionId, path, content, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") })),
  );
  await db.execute(sql`UPDATE library_items SET current_version_id = ${versionId}::uuid, current_version_number = 1, published_at = now() WHERE id = ${itemId}::uuid`);
}

describeDb("F0: inbox fan-out, run visibility and billable usage (db, fake provider)", () => {
  beforeAll(async () => {
    const all = Object.entries(users);
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: `cloud-vis-${suffix}-${label}@example.test`, displayName: label })));
    await db.insert(schema.organizations).values({ id: orgId, slug: orgSlug, name: "Cloud visibility test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds(all.map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role }))));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgId, slug: project.slug, name: "Cloud visibility project" });
    await db.insert(schema.localInstallations).values(
      Object.entries(installations).map(([name, installation]) => ({ id: installation.id, organizationId: orgId, userId: installation.userId, name })),
    );
    await publishAgent("reporter", { "AGENTS.md": "# Reporter\n\nWrite the weekly report.\n", "agent.json": JSON.stringify({ cloud: { budgetUsd: 2 } }) });
    await setCloudCredential(ctx("owner"), { provider: "anthropic", apiKey: FAKE_API_KEY });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("inbox: a person's item reaches only their installations; an installation's item only that one", async () => {
    for (const name of Object.keys(installations) as (keyof typeof installations)[]) {
      await upsertGlobalInboxSubscription({ workspace: inboxWorkspace(name) });
    }
    const item = (targetType: string, targetId: string | null, label: string) =>
      recordAgentInboxItem({
        organizationId: orgId,
        projectId: project.id,
        sourceType: "test",
        sourceId: label,
        eventType: `test.${label}`,
        category: "cloud_agents",
        severity: "info",
        sensitivity: "metadata",
        title: label,
        summary: null,
        actorType: "system",
        actorId: null,
        targetType,
        targetId,
        dedupeKey: `test:${suffix}:${label}`,
        payloadJson: {},
        linksJson: {},
        occurredAt: new Date(),
      });
    const items = [
      await item(AGENT_INBOX_TARGET_USER, users.dev.id, "for-dev"),
      await item(AGENT_INBOX_TARGET_USER, users.dev2.id, "for-dev2"),
      await item(AGENT_INBOX_TARGET_USER, null, "for-nobody"),
      await item(AGENT_INBOX_TARGET_LOCAL_INSTALLATION, installations.devMac.id, "for-dev-mac"),
      await item("project", project.id, "for-project"),
    ];
    const expected: Record<keyof typeof installations, string[]> = {
      devMac: ["for-dev", "for-dev-mac", "for-project"],
      devLaptop: ["for-dev", "for-project"],
      dev2Mac: ["for-dev2", "for-project"],
    };
    for (const name of Object.keys(installations) as (keyof typeof installations)[]) {
      const polled = await pollInbox({ workspace: inboxWorkspace(name), limit: 50 });
      const titles = polled.items.map((delivered) => delivered.title);
      expect(titles).toEqual(expected[name]);
      // The SQL filter and the in-memory rule agree on every item.
      for (const entry of items) {
        expect(isInboxItemVisibleToInstallation(entry!, installations[name])).toBe(titles.includes(entry!.title));
      }
    }
  });

  let runId = "";

  test("runs: someone else's run is not_found on every read and write; owners and admins see it", async () => {
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "reporter", prompt: "Mine only." });
    runId = run.id;
    const row = await runRow(run.id);
    const session = state.session(row.providerSessionId!);
    session.outputs.push({ id: "out_1", name: "report.md", size: 5, content: "hello" } as (typeof session.outputs)[number]);
    state.emit(session.id, [
      { kind: "tool_use", tool: "ravi_bases_views_rows_create", server: "ravi", input: { project: project.slug }, permission: "ask" },
      { kind: "status", status: "idle", stopReason: { type: "requires_action", eventIds: [] } },
    ]);
    clock += 15_000;
    const waiting = (await getCloudRun(ctx("dev"), run.id)).run;
    expect(waiting.status).toBe("waiting_approval");
    const approvalId = waiting.approvals[0]!.id;

    // dev2 is a developer of the same project: nothing of dev's run is visible.
    expect(await errorCode(getCloudRun(ctx("dev2"), run.id))).toBe("not_found");
    expect(await errorCode(listCloudRunEvents(ctx("dev2"), run.id, null))).toBe("not_found");
    expect(await errorCode(downloadCloudRunOutput(ctx("dev2"), run.id, "out_1"))).toBe("not_found");
    expect(await errorCode(sendCloudRunMessage(ctx("dev2"), run.id, { text: "Me too" }))).toBe("not_found");
    expect(await errorCode(decideCloudApproval(ctx("dev2"), run.id, approvalId, { decision: "approve" }))).toBe("not_found");
    expect(await errorCode(stopCloudRun(ctx("dev2"), run.id))).toBe("not_found");
    expect((await listCloudRuns(ctx("dev2"), { project: project.slug })).runs.map((item) => item.id)).not.toContain(run.id);
    expect((await runRow(run.id)).status).toBe("waiting_approval");

    // The CLI route and the MCP operations answer the same.
    const cli = (user: keyof typeof users, path: string, query = "") =>
      handleCloudAgentsCliRequest({
        auth: {
          user: { id: users[user].id },
          organization: { id: orgId, slug: orgSlug },
          membership: { role: testRole(users[user].role) },
          scopes: ["console.projects.read", "console.projects.link"],
          localInstallation: null,
        } as unknown as Parameters<typeof handleCloudAgentsCliRequest>[0]["auth"],
        requestId: `req-${randomUUID()}`,
        method: "GET",
        segments: path.split("/").filter(Boolean),
        body: {},
        searchParams: new URLSearchParams(query),
        deps: cloudDeps,
      });
    expect(await errorCode(cli("dev2", `runs/${run.id}`))).toBe("not_found");
    expect(await errorCode(cli("dev2", `runs/${run.id}/events`))).toBe("not_found");
    const operationDeps = { handlers: cloudRunsOperations({ cloudAgents: cloudDeps }), insertAudit: async () => {} };
    expect(await errorCode(runOperation({ id: "ravi.cloud_agents.runs.get", actor: operationActor("dev2"), input: { runId: run.id } }, operationDeps))).toBe(
      "not_found",
    );
    // The MCP handlers of the cloud agents area, on this test's provider.
    const handler = (id: string) => cloudAgentsOperations({ cloudDeps }).find((entry) => entry.definition.id === id)!;
    expect(await errorCode(handler("ravi.cloud_agents.runs.events").run({ actor: operationActor("dev2"), input: { runId: run.id } }))).toBe("not_found");
    const listed = await handler("ravi.cloud_agents.runs.list").run({ actor: operationActor("dev2"), input: { project: project.slug } });
    expect((listed as { runs: { id: string }[] }).runs.map((item) => item.id)).not.toContain(run.id);
    const ownerList = await handler("ravi.cloud_agents.runs.list").run({ actor: operationActor("owner"), input: { project: project.slug } });
    expect((ownerList as { runs: { id: string }[] }).runs.map((item) => item.id)).toContain(run.id);

    // The actor and an owner see it everywhere.
    expect((await cli("dev", `runs/${run.id}`)).status).toBe(200);
    expect((await getCloudRun(ctx("owner"), run.id)).run.id).toBe(run.id);
    expect((await listCloudRuns(ctx("owner"), { project: project.slug })).runs.map((item) => item.id)).toContain(run.id);
    const ownerRead = await runOperation({ id: "ravi.cloud_agents.runs.get", actor: operationActor("owner"), input: { runId: run.id } }, operationDeps);
    expect((ownerRead.output as { run: { id: string } }).run.id).toBe(run.id);
    expect((await downloadCloudRunOutput(ctx("dev"), run.id, "out_1")).name).toBe("report.md");
  });

  test("runs: the person who started a run keeps seeing it after an owner takes it over", async () => {
    await decideCloudApproval(ctx("dev"), runId, (await getCloudRun(ctx("dev"), runId)).run.approvals[0]!.id, { decision: "approve" });
    const moved = await sendCloudRunMessage(ctx("owner"), runId, { text: "I take it from here" });
    expect(moved.run.actor.id).toBe(users.owner.id);
    expect(await runRow(runId)).toMatchObject({ actorUserId: users.owner.id, requestedByUserId: users.dev.id });
    expect((await getCloudRun(ctx("dev"), runId)).run.id).toBe(runId);
    expect((await listCloudRuns(ctx("dev"), { project: project.slug })).runs.map((item) => item.id)).toContain(runId);
    expect((await listCloudRunEvents(ctx("dev"), runId, null)).events.length).toBeGreaterThan(0);
    expect(await errorCode(getCloudRun(ctx("dev2"), runId))).toBe("not_found");
    // Following a run still takes its person (or an owner or admin): the starter may read, not write.
    expect(await errorCode(sendCloudRunMessage(ctx("dev"), runId, { text: "Back to me" }))).toBe("forbidden");
    await stopCloudRun(ctx("owner"), runId);
  });

  test("billing: a launched run bills one run and its seconds; a run that never started bills nothing", async () => {
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "reporter", prompt: "Bill me." });
    const session = state.session((await runRow(run.id)).providerSessionId!);
    state.setUsage(session.id, { listCostCents: 12, activeSeconds: 150 });
    state.emit(session.id, [
      { kind: "message", role: "agent", text: "Done." },
      { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
    ]);
    clock += 15_000;
    expect((await getCloudRun(ctx("dev"), run.id)).run.status).toBe("completed");

    state.failNext("createSession");
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "reporter", prompt: "Never starts." }))).toBe("provider_error");
    const [failed] = await db
      .select()
      .from(schema.cloudAgentRuns)
      .where(and(eq(schema.cloudAgentRuns.organizationId, orgId), eq(schema.cloudAgentRuns.status, "failed")));
    expect(failed!.providerSessionId).toBeNull();
    const failedUsage = await db
      .select()
      .from(schema.usageEvents)
      .where(and(eq(schema.usageEvents.organizationId, orgId), sql`${schema.usageEvents.evidenceJson} ->> 'runId' = ${failed!.id}`));
    expect(failedUsage.filter((event) => event.metricKey === CLOUD_USAGE_METRICS.runs)).toEqual([]);

    const usage = await usageForPeriod(orgId, PERIOD, [CLOUD_USAGE_METRICS.runs, CLOUD_USAGE_METRICS.runningSeconds]);
    // The first run (stopped) and this one: two launched runs.
    expect(usage.get(CLOUD_USAGE_METRICS.runs)).toBe(2);
    expect(usage.get(CLOUD_USAGE_METRICS.runningSeconds)).toBeGreaterThanOrEqual(150);
  });

  test("events: questions, outcomes and workflow steps keep their type, in the service and the MCP operation", async () => {
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "reporter", prompt: "Ask me." });
    const session = state.session((await runRow(run.id)).providerSessionId!);
    state.emit(session.id, [
      { kind: "workflow", runId: "wf_1", status: "running", open: true, detail: "Two agents in parallel" },
      { kind: "outcome", result: "needs_revision", iteration: 1, feedback: "Add the totals." },
      { kind: "custom_tool_use", tool: "ask_human", input: { question: "Which week?" } },
    ]);
    clock += 15_000;
    const pick = (events: { type: string; status?: string; tool?: string }[]) =>
      events.filter((event) => event.type !== "message" && event.type !== "status").map(({ type, status, tool }) => ({ type, status, tool }));
    const expected = [
      { type: "workflow", status: "running", tool: undefined },
      { type: "outcome", status: "needs_revision", tool: undefined },
      { type: "question", status: "waiting_input", tool: "ask_human" },
    ];
    expect(pick((await listCloudRunEvents(ctx("dev"), run.id, null)).events)).toEqual(expected);
    const handler = cloudAgentsOperations({ cloudDeps }).find((entry) => entry.definition.id === "ravi.cloud_agents.runs.events")!;
    const viaMcp = (await handler.run({ actor: operationActor("dev"), input: { runId: run.id } })) as { events: { type: string; status?: string; tool?: string }[] };
    expect(pick(viaMcp.events)).toEqual(expected);
    // A run waiting for a person's answer is listed by that status.
    await db.update(schema.cloudAgentRuns).set({ status: "waiting_input" }).where(eq(schema.cloudAgentRuns.id, run.id));
    expect((await listCloudRuns(ctx("dev"), { project: project.slug, status: "waiting_input" })).runs.map((item) => item.id)).toEqual([run.id]);
    const list = cloudAgentsOperations({ cloudDeps }).find((entry) => entry.definition.id === "ravi.cloud_agents.runs.list")!;
    const listed = (await list.run({ actor: operationActor("dev"), input: { project: project.slug, status: ["waiting_input"] } })) as { runs: { id: string }[] };
    expect(listed.runs.map((item) => item.id)).toEqual([run.id]);
    await stopCloudRun(ctx("dev"), run.id);
  });
});
