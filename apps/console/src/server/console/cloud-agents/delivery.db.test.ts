import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { CliApiError } from "@/server/cli/errors";
import { ConsoleApiError } from "@/server/console/api-error";
import { runOperation } from "@/server/console/operations";
import { cloudQuestionsOperations } from "@/server/console/operations/cloud-questions";
import { cloudRunsOperations } from "@/server/console/operations/cloud-runs";
import { db, schema } from "@/server/db";

import { type CloudContext, type CloudDeps, resolveCloudDeps } from "./access";
import { decideCloudApproval } from "./approvals";
import { handleCloudAgentsCliRequest } from "./cli";
import { setCloudCredential } from "./credential";
import { CLOUD_RESULT_MAX_CHARS, installationMaySeeRun, pageRoomDelivery, parseRunDelivery } from "./delivery";
import { isCloudAgentsError } from "./errors";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "./providers/fake";
import { answerCloudQuestion, expireCloudQuestions } from "./questions";
import { getCloudRun, sendCloudRunMessage, startCloudRun, stopCloudRun } from "./runs";
import { createCloudSchedule, runDueCloudSchedules, updateCloudSchedule } from "./schedules";
import { parseThreadKey } from "./threads";
import { withRoleIds, testRole } from "@/server/console/authorization/test-helpers";

// F1 delivery against a migrated Console database and the fake provider:
// delivery targets, result events and the page room, acknowledgements,
// approvals and questions from chat, schedules and thread = run. Runs only
// with CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL) set. Creates its own
// organization, users, project, installations, site and Library agent, and
// deletes them afterwards. Never reaches a real provider.
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const orgSlug = `cloud-dl-${suffix}`;
const project = { id: randomUUID(), slug: `cloud-dl-p-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  dev2: { id: randomUUID(), role: "developer" },
} as const;
type UserKey = keyof typeof users;
const installations = { dev: randomUUID(), dev2: randomUUID(), owner: randomUUID(), revoked: randomUUID() } as const;
const site = { id: randomUUID(), host: `cloud-dl-${suffix}.ravi.page` };
const routeId = randomUUID();
const rooms = { private: randomUUID(), shared: randomUUID() };
const FAKE_API_KEY = `sk-ant-fake-${"2".repeat(32)}`;
const SLACK_KEY = `slack:slack-main:C0ABC${suffix.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, "X")}:1712345678.123456`;

const state = new FakeCloudProviderState();
let clock = Date.now();
const env = {
  RAVI_CLOUD_AGENTS_KEY: randomBytes(32).toString("base64"),
  RAVI_MCP_BASE_URL: "https://mcp.test.invalid",
  RAVI_CLOUD_USD_BRL: "5.25",
} as unknown as NodeJS.ProcessEnv;
const cloudDeps: CloudDeps = {
  providerFactory: fakeCloudProviderFactory(state),
  now: () => new Date(clock),
  env,
  mintRepositoryToken: async ({ repo }) => ({ url: `https://github.com/${repo}`, token: "fake-installation-token" }),
};

function ctx(
  user: UserKey,
  options: { surface?: CloudContext["surface"]; installation?: string | null; contact?: boolean } = {},
): CloudContext {
  const surface = options.surface ?? "cli";
  return {
    workspace: { user: { id: users[user].id }, organization: { id: orgId }, membership: { role: testRole(users[user].role) } },
    requestId: `req-${randomUUID()}`,
    surface,
    localInstallationId: surface === "cli" ? (options.installation === undefined ? installations[user as keyof typeof installations] : options.installation) : null,
    actingForContact: options.contact ?? false,
    deps: cloudDeps,
  };
}

/** A CLI request through the route, as `user` from their installation (optionally a linked contact's turn). */
function cli(user: UserKey, method: string, path: string, body: unknown = {}, options: { contact?: boolean; installation?: string } = {}) {
  const [route, search = ""] = path.split("?");
  return handleCloudAgentsCliRequest({
    auth: {
      user: { id: users[user].id },
      organization: { id: orgId, slug: orgSlug },
      membership: { role: testRole(users[user].role) },
      scopes: ["console.projects.read", "console.projects.link"],
      localInstallation: { id: options.installation ?? installations[user as keyof typeof installations] },
      delegation: options.contact ? { contactId: "contact-1", bindingId: randomUUID(), executor: {} } : null,
    } as unknown as Parameters<typeof handleCloudAgentsCliRequest>[0]["auth"],
    requestId: `req-${randomUUID()}`,
    method,
    segments: route!.split("/").filter(Boolean),
    body,
    searchParams: new URLSearchParams(search),
    deps: cloudDeps,
  });
}

async function payloadOf<T>(promise: ReturnType<typeof cli>) {
  const result = await promise;
  if (result.kind !== "json") throw new Error("expected json");
  return result.payload as T;
}

async function errorOf(promise: Promise<unknown>): Promise<{ code: string; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (isCloudAgentsError(error)) return { code: error.code, details: error.details };
    if (error instanceof ConsoleApiError) return { code: String(error.payload.error) };
    if (error instanceof CliApiError) return { code: error.code };
    throw error;
  }
  return { code: "ok" };
}

const errorCode = async (promise: Promise<unknown>) => (await errorOf(promise)).code;

async function runRow(runId: string) {
  const [row] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} missing`);
  return row;
}

async function sessionOf(runId: string) {
  return state.session((await runRow(runId)).providerSessionId!);
}

/** Past the read-sync staleness window, then a read that syncs. */
async function sync(runId: string, user: UserKey = "dev") {
  clock += 15_000;
  return (await getCloudRun(ctx(user, { surface: "console" }), runId)).run;
}

async function inboxItems(eventType: string, runId?: string) {
  const rows = await db
    .select()
    .from(schema.agentInboxItems)
    .where(and(eq(schema.agentInboxItems.organizationId, orgId), eq(schema.agentInboxItems.eventType, eventType)))
    .orderBy(schema.agentInboxItems.sequence);
  return runId ? rows.filter((row) => (row.payloadJson as { runId?: unknown }).runId === runId) : rows;
}

const sessionDelivery = (sessionName = "dev-main") => ({ kind: "session", sessionName, chat: { channel: "whatsapp", chatId: "12025550101" } });

async function startFromChat(user: UserKey, prompt: string, extra: Record<string, unknown> = {}) {
  const { run } = await startCloudRun(ctx(user), { project: project.slug, agent: "helper", prompt, delivery: sessionDelivery(`${user}-main`), ...extra });
  return run;
}

async function complete(runId: string, text = "Done.") {
  const session = await sessionOf(runId);
  state.emit(session.id, [
    { kind: "message", role: "agent", text },
    { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
  ]);
  return sync(runId);
}

async function ask(runId: string, input: unknown) {
  const session = await sessionOf(runId);
  const [event] = state.emit(session.id, [{ kind: "custom_tool_use", tool: "ask_human", input }]);
  state.emit(session.id, [{ kind: "status", status: "idle", stopReason: { type: "requires_action", eventIds: [event!.id] } }]);
  return event!.id;
}

describeDb("cloud agents delivery (db, fake provider)", () => {
  beforeAll(async () => {
    const all = Object.entries(users);
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: `cloud-dl-${suffix}-${label}@example.test`, displayName: label })));
    await db.insert(schema.organizations).values({ id: orgId, slug: orgSlug, name: "Cloud delivery test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds(all.map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role }))));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgId, slug: project.slug, name: "Cloud delivery project" });
    await db.insert(schema.localInstallations).values([
      { id: installations.dev, organizationId: orgId, userId: users.dev.id, name: "dev laptop" },
      { id: installations.dev2, organizationId: orgId, userId: users.dev2.id, name: "dev2 laptop" },
      { id: installations.owner, organizationId: orgId, userId: users.owner.id, name: "owner laptop" },
      { id: installations.revoked, organizationId: orgId, userId: users.dev.id, name: "old laptop", status: "revoked", revokedAt: new Date() },
    ]);
    await db.insert(schema.pageSites).values({ id: site.id, organizationId: orgId, projectId: project.id, slug: `cloud-dl-${suffix}`, defaultHostname: site.host });
    await db.insert(schema.pageRoutes).values({ id: routeId, organizationId: orgId, projectId: project.id, siteId: site.id, path: "/", matchType: "spa" });
    await db.insert(schema.pageChatRooms).values([
      { id: rooms.private, organizationId: orgId, projectId: project.id, siteId: site.id, routeId, kind: "private", ownerUserId: users.dev.id, path: "/" },
      { id: rooms.shared, organizationId: orgId, projectId: project.id, siteId: site.id, routeId, kind: "shared", ownerUserId: null, path: "/" },
    ]);

    const itemId = randomUUID();
    const versionId = randomUUID();
    const files = { "AGENTS.md": "# Helper\n\nHelp.\n", "agent.json": JSON.stringify({ cloud: { budgetUsd: 2 } }) };
    const entries = Object.entries(files);
    await db.insert(schema.libraryItems).values({ id: itemId, organizationId: orgId, projectId: project.id, kind: "agent", slug: "helper", name: "helper", description: "helper agent" });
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
    await db.update(schema.libraryItems).set({ currentVersionId: versionId, currentVersionNumber: 1, publishedAt: new Date() }).where(eq(schema.libraryItems.id, itemId));
    await setCloudCredential(ctx("owner", { surface: "console" }), { provider: "anthropic", apiKey: FAKE_API_KEY });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("delivery target: the installation is always the caller's; malformed or unauthenticated sessions are refused", async () => {
    const fromCli = parseRunDelivery(ctx("dev"), { ...sessionDelivery(), installationId: installations.dev2 }, "manual", null);
    expect(fromCli).toEqual({ kind: "session", installationId: installations.dev, sessionName: "dev-main", chat: { channel: "whatsapp", chatId: "12025550101", threadId: null, instanceId: null } });
    expect(parseRunDelivery(ctx("dev"), undefined, "manual", null)).toEqual({ kind: "none" });
    expect(parseRunDelivery(ctx("dev"), { kind: "none" }, "manual", null)).toEqual({ kind: "none" });
    expect(parseRunDelivery(ctx("dev", { surface: "console" }), undefined, "manual", null)).toEqual({ kind: "none" });
    const refused = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return isCloudAgentsError(error, "validation_failed");
      }
      return false;
    };
    expect(refused(() => parseRunDelivery(ctx("dev", { installation: null }), sessionDelivery(), "manual", null))).toBe(true);
    expect(refused(() => parseRunDelivery(ctx("dev", { surface: "console" }), sessionDelivery(), "manual", null))).toBe(true);
    expect(refused(() => parseRunDelivery(ctx("dev"), { kind: "page_room", roomId: rooms.private, siteId: site.id }, "manual", null))).toBe(true);
    expect(refused(() => parseRunDelivery(ctx("dev"), { kind: "session" }, "manual", null))).toBe(true);
    // A task run delivers where its task lives, whatever the body says.
    const origin = { kind: "task", installationId: installations.dev, sessionName: "dev-task", taskId: "t-1", delivery: "pending" };
    expect(parseRunDelivery(ctx("dev"), { kind: "none" }, "task", origin)).toEqual({ kind: "session", installationId: installations.dev, sessionName: "dev-task" });
    expect(pageRoomDelivery({ surface: "page_chat", roomId: rooms.private, site: { id: site.id } })).toEqual({ kind: "page_room", roomId: rooms.private, siteId: site.id });
    expect(pageRoomDelivery({ surface: "mcp", roomId: rooms.private, site: { id: site.id } })).toBeUndefined();

    expect(await installationMaySeeRun({ organizationId: orgId, actorUserId: users.dev.id, requestedByUserId: users.dev.id }, installations.dev)).toBe(true);
    // Another developer's daemon never receives it; an admin's does; a revoked one never does.
    expect(await installationMaySeeRun({ organizationId: orgId, actorUserId: users.dev.id, requestedByUserId: users.dev.id }, installations.dev2)).toBe(false);
    expect(await installationMaySeeRun({ organizationId: orgId, actorUserId: users.dev.id, requestedByUserId: users.dev.id }, installations.owner)).toBe(true);
    expect(await installationMaySeeRun({ organizationId: orgId, actorUserId: users.dev.id, requestedByUserId: users.dev.id }, installations.revoked)).toBe(false);
  });

  let resultRunId = "";

  test("result: the delivery installation gets run.result with cost, truncated result and outputs; a reopened run delivers again", async () => {
    const run = await startFromChat("dev", "Summarize the week.");
    resultRunId = run.id;
    expect(run.delivery).toMatchObject({ kind: "session", installationId: installations.dev, sessionName: "dev-main" });
    const session = await sessionOf(run.id);
    session.outputs.push({ id: "file_1", name: "report.md", size: 12, mimeType: "text/markdown", content: "# Report ok\n" });
    state.setUsage(session.id, { listCostCents: 8 });
    const long = "x".repeat(CLOUD_RESULT_MAX_CHARS + 500);
    expect((await complete(run.id, long)).status).toBe("completed");

    const [item] = await inboxItems("cloud_agents.run.result", run.id);
    expect(item).toMatchObject({
      category: "cloud_agents",
      targetType: "local_installation",
      targetId: installations.dev,
      dedupeKey: `cloud_agents:run:${run.id}:result`,
      severity: "success",
    });
    const payload = item!.payloadJson as Record<string, unknown>;
    expect(payload).toMatchObject({
      runId: run.id,
      agentName: "helper",
      projectId: project.id,
      status: "completed",
      costUsd: 0.08,
      costBrl: 0.42,
      outputs: [{ id: "file_1", name: "report.md", size: 12 }],
      delivery: { kind: "session", installationId: installations.dev, sessionName: "dev-main" },
    });
    expect(String(payload.url)).toContain(`/cloud/runs/${run.id}`);
    expect((payload.result as string).length).toBe(CLOUD_RESULT_MAX_CHARS);
    expect((payload.result as string).endsWith("…")).toBe(true);

    // A follow-up reopens the run; its new result is delivered too, under a new key.
    await sendCloudRunMessage(ctx("dev"), run.id, { text: "One more thing." });
    clock += 1_000;
    expect((await complete(run.id, "Second answer.")).status).toBe("completed");
    const results = await inboxItems("cloud_agents.run.result", run.id);
    expect(results).toHaveLength(2);
    expect(results[1]!.dedupeKey).toMatch(new RegExp(`^cloud_agents:run:${run.id}:result:\\d+$`));
    expect((results[1]!.payloadJson as { result: string }).result).toBe("Second answer.");
  });

  test("acknowledge: only the delivery (or origin) installation; delivered_at is kept; task runs keep their watcher", async () => {
    expect(await errorCode(cli("dev", "POST", `runs/${resultRunId}/delivered`, { kind: "nope" }))).toBe("validation_failed");
    expect(await errorCode(cli("owner", "POST", `runs/${resultRunId}/delivered`, { kind: "result" }))).toBe("forbidden");
    const acked = await payloadOf<{ run: { deliveredAt: string | null } }>(cli("dev", "POST", `runs/${resultRunId}/delivered`, { kind: "result" }));
    expect(acked.run.deliveredAt).not.toBeNull();
    clock += 5_000;
    const again = await payloadOf<{ run: { deliveredAt: string | null } }>(cli("dev", "POST", `runs/${resultRunId}/delivered`, {}));
    expect(again.run.deliveredAt).toBe(acked.run.deliveredAt);

    const { run: task } = await startCloudRun(ctx("dev"), {
      project: project.slug,
      agent: "helper",
      prompt: "Task work",
      trigger: "task",
      origin: { kind: "task", sessionName: "dev-task", taskId: "task-1" },
    });
    expect(task.delivery).toEqual({ kind: "session", installationId: installations.dev, sessionName: "dev-task" });
    await complete(task.id);
    // The task watcher delivers task results; no run.result event.
    expect(await inboxItems("cloud_agents.run.result", task.id)).toHaveLength(0);
    const ackedTask = await payloadOf<{ run: { origin: { delivery: string }; deliveredAt: string | null } }>(cli("dev", "POST", `runs/${task.id}/delivered`));
    expect(ackedTask.run.origin.delivery).toBe("delivered");
    expect(ackedTask.run.deliveredAt).not.toBeNull();
  });

  test("page room: a Page chat run posts its result in the room; a shared room never quotes it", async () => {
    const actor = {
      kind: "member" as const,
      organizationId: orgId,
      userId: users.dev.id,
      email: null,
      orgRole: testRole("developer"),
      surface: "page_chat" as const,
      requestId: `req-${randomUUID()}`,
      site: { id: site.id, organizationId: orgId, projectId: project.id, defaultHostname: site.host, defaultVisibility: "private" as const, activeReleaseId: null },
      pagesSessionId: null,
      roomId: rooms.private,
    };
    const started = await runOperation(
      { id: "ravi.cloud_agents.runs.start", actor, input: { agent: "helper", prompt: "From the page" }, confirmed: true, idempotencySeed: `page-${suffix}` },
      { handlers: cloudRunsOperations({ cloudAgents: cloudDeps }), insertAudit: async () => {} },
    );
    const run = (started.output as { run: { id: string; trigger: string; delivery: unknown } }).run;
    expect(run).toMatchObject({ trigger: "page", delivery: { kind: "page_room", roomId: rooms.private, siteId: site.id } });
    state.setUsage((await sessionOf(run.id)).id, { listCostCents: 8 });
    await complete(run.id, "The page is ready.");
    const messages = await db.select().from(schema.pageChatMessages).where(eq(schema.pageChatMessages.roomId, rooms.private));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ authorType: "agent", authorUserId: null });
    expect(messages[0]!.body).toContain("> The page is ready.");
    expect(messages[0]!.body).toContain("US$ 0.08 (R$ 0.42)");
    expect(await inboxItems("cloud_agents.run.result", run.id)).toHaveLength(0);

    const { run: shared } = await startCloudRun(
      ctx("dev", { surface: "operation" }),
      { project: project.slug, agent: "helper", prompt: "In the shared room", trigger: "page" },
      { delivery: { kind: "page_room", roomId: rooms.shared, siteId: site.id } },
    );
    await complete(shared.id, "Private details of dev.");
    const [sharedMessage] = await db.select().from(schema.pageChatMessages).where(eq(schema.pageChatMessages.roomId, rooms.shared));
    expect(sharedMessage!.body).toContain("finished");
    expect(sharedMessage!.body).not.toContain("Private details");
  });

  test("approvals from chat: the delivery installation is asked; a contact turn decides only its own runs", async () => {
    const run = await startFromChat("dev", "Write a row.");
    const session = await sessionOf(run.id);
    state.emit(session.id, [
      { kind: "tool_use", tool: "ravi_bases_views_rows_create", server: "ravi", input: { viewId: "v1", values: { title: "x".repeat(3000) } }, permission: "ask" },
      { kind: "status", status: "idle", stopReason: { type: "requires_action", eventIds: [] } },
    ]);
    const synced = await sync(run.id);
    expect(synced.status).toBe("waiting_approval");
    const approvalId = synced.approvals[0]!.id;
    const [item] = await inboxItems("cloud_agents.approval.requested", run.id).then((rows) => rows.filter((row) => row.targetType === "local_installation"));
    expect(item).toMatchObject({ targetId: installations.dev, dedupeKey: `cloud_agents:approval:${approvalId}:delivery`, severity: "action_required" });
    const payload = item!.payloadJson as Record<string, unknown>;
    expect(payload).toMatchObject({
      approvalId,
      tool: "ravi_bases_views_rows_create",
      actorUserId: users.dev.id,
      actorContact: { email: `cloud-dl-${suffix}-dev@example.test`, name: "dev" },
      runId: run.id,
    });
    expect((payload.inputPreview as string).length).toBeLessThanOrEqual(2000);

    // An owner acting for a linked contact cannot decide someone else's run from a chat.
    expect(await errorCode(cli("owner", "POST", `runs/${run.id}/approvals/${approvalId}`, { decision: "approve" }, { contact: true }))).toBe("forbidden");
    // Another developer does not even see the run (F0).
    expect(await errorCode(decideCloudApproval(ctx("dev2", { contact: true }), run.id, approvalId, { decision: "approve" }))).toBe("not_found");
    // The run's own person, from a chat, decides.
    const decided = await payloadOf<{ run: { status: string } }>(cli("dev", "POST", `runs/${run.id}/approvals/${approvalId}`, { decision: "approve" }, { contact: true }));
    expect(decided.run.status).toBe("running");

    // The owner's own turn (no contact) and the Console UI keep the override.
    state.emit(session.id, [
      { kind: "tool_use", tool: "ravi_bases_views_rows_create", server: "ravi", input: { viewId: "v1", values: { title: "again" } }, permission: "ask" },
      { kind: "status", status: "idle", stopReason: { type: "requires_action", eventIds: [] } },
    ]);
    const second = (await sync(run.id)).approvals.find((approval) => approval.status === "pending")!;
    expect((await payloadOf<{ run: { status: string } }>(cli("owner", "POST", `runs/${run.id}/approvals/${second.id}`, { decision: "deny" }))).run.status).toBe("running");
    await stopCloudRun(ctx("dev", { surface: "console" }), run.id);
  });

  test("questions: ask_human waits for the run's person, answers resume the run, malformed calls are refused at once", async () => {
    const run = await startFromChat("dev", "Plan the launch.");
    const eventId = await ask(run.id, { question: "Which day should we launch?", options: ["Monday", "Friday"] });
    const waiting = await sync(run.id);
    expect(waiting.status).toBe("waiting_input");
    expect(waiting.questions).toHaveLength(1);
    const question = waiting.questions[0]!;
    expect(question).toMatchObject({ question: "Which day should we launch?", options: ["Monday", "Friday"], status: "pending", answer: null });
    const [row] = await db.select().from(schema.cloudAgentQuestions).where(eq(schema.cloudAgentQuestions.id, question.id));
    expect(row!.providerEventId).toBe(eventId);
    expect(row!.questionEncrypted).not.toContain("launch");

    const toActor = (await inboxItems("cloud_agents.question.asked", run.id)).filter((item) => item.targetType === "user");
    expect(toActor).toHaveLength(1);
    expect(toActor[0]!.targetId).toBe(users.dev.id);
    expect(JSON.stringify(toActor[0]!.payloadJson)).not.toContain("launch");
    const [delivered] = (await inboxItems("cloud_agents.question.asked", run.id)).filter((item) => item.targetType === "local_installation");
    expect(delivered).toMatchObject({ targetId: installations.dev, dedupeKey: `cloud_agents:question:${question.id}:delivery` });
    expect(delivered!.payloadJson).toMatchObject({
      questionId: question.id,
      question: "Which day should we launch?",
      options: ["Monday", "Friday"],
      actorUserId: users.dev.id,
      runId: run.id,
    });

    // While a question is open, follow-ups are refused: answer it instead.
    const refused = await errorOf(sendCloudRunMessage(ctx("dev"), run.id, { text: "Hello?" }));
    expect(refused).toMatchObject({ code: "cloud_run_not_active", details: { reason: "waiting_input", questionId: question.id } });
    // Only the run's person answers from the CLI, MCP or a chat; owners only in the Console.
    expect(await errorCode(cli("dev2", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "Monday" }))).toBe("not_found");
    expect(await errorCode(cli("owner", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "Monday" }))).toBe("forbidden");
    expect(await errorCode(cli("dev", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "" }))).toBe("validation_failed");
    expect(await errorCode(cli("dev", "POST", `runs/${run.id}/questions/${randomUUID()}`, { answer: "Monday" }))).toBe("not_found");

    // A provider failure reopens the question.
    state.failNext("answerCustomTool");
    expect(await errorCode(cli("dev", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "Monday" }))).toBe("provider_error");
    expect((await runRow(run.id)).status).toBe("waiting_input");

    const answered = await payloadOf<{ run: { status: string; questions: { status: string; answer: string | null; answeredBy: { id: string } | null }[] } }>(
      cli("dev", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "Monday" }, { contact: true }),
    );
    expect(answered.run.status).toBe("running");
    expect(answered.run.questions[0]).toMatchObject({ status: "answered", answer: "Monday", answeredBy: { id: users.dev.id } });
    const session = await sessionOf(run.id);
    expect(session.sent.at(-1)).toEqual({ type: "custom_tool_result", toolUseId: eventId, text: "Monday", isError: false });
    expect(await errorCode(cli("dev", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "Friday" }))).toBe("cloud_question_not_open");
    // The provider's running status moves nothing back; the run keeps running.
    expect((await sync(run.id)).status).toBe("running");

    // An owner answers on the Console UI.
    await ask(run.id, { question: "Budget?" });
    const second = (await sync(run.id)).questions.find((entry) => entry.status === "pending")!;
    const byOwner = await answerCloudQuestion(ctx("owner", { surface: "console" }), run.id, second.id, { answer: "US$ 10" });
    expect(byOwner.run.questions.find((entry) => entry.id === second.id)).toMatchObject({ status: "answered", answeredBy: { id: users.owner.id } });

    // A malformed call is answered with an error at once and leaves no question.
    const badId = await ask(run.id, { options: ["a"] });
    const afterBad = await sync(run.id);
    expect(afterBad.questions).toHaveLength(2);
    expect(session.sent.find((sent) => sent.type === "custom_tool_result" && sent.toolUseId === badId)).toMatchObject({ isError: true });

    // The MCP operation: only the run's person, never an owner on someone else's run.
    await ask(run.id, { question: "Name?" });
    const third = (await sync(run.id)).questions.find((entry) => entry.status === "pending")!;
    const [operation] = cloudQuestionsOperations({ cloudDeps });
    const member = (user: UserKey) => ({
      kind: "member" as const,
      organizationId: orgId,
      userId: users[user].id,
      email: null,
      orgRole: testRole(users[user].role),
      surface: "mcp" as const,
      requestId: `req-${randomUUID()}`,
      site: null,
      pagesSessionId: null,
    });
    expect(await errorCode(operation!.run({ actor: member("owner"), input: { runId: run.id, questionId: third.id, answer: "Ravi" } }))).toBe("operation_forbidden");
    const viaMcp = (await operation!.run({ actor: member("dev"), input: { runId: run.id, questionId: third.id, answer: "Ravi" } })) as { question: { status: string } };
    expect(viaMcp.question.status).toBe("answered");
    await stopCloudRun(ctx("dev", { surface: "console" }), run.id);
  });

  test("questions: unanswered for 24 hours the agent continues without one; an ended run's questions expire", async () => {
    const run = await startFromChat("dev", "Wait for me.");
    const eventId = await ask(run.id, { question: "Ready?" });
    const question = (await sync(run.id)).questions[0]!;
    expect(await expireCloudQuestions({ ...resolveDeps(), now: () => new Date(clock) })).toBe(0);
    clock += 25 * 60 * 60_000;
    expect(await expireCloudQuestions({ ...resolveDeps(), now: () => new Date(clock) })).toBe(1);
    const session = await sessionOf(run.id);
    expect(session.sent.at(-1)).toEqual({
      type: "custom_tool_result",
      toolUseId: eventId,
      text: "Nobody answered in Ravi within 24 hours; continue without it.",
      isError: false,
    });
    expect((await runRow(run.id)).status).toBe("running");
    const [row] = await db.select().from(schema.cloudAgentQuestions).where(eq(schema.cloudAgentQuestions.id, question.id));
    expect(row!.status).toBe("expired");
    expect(await errorCode(cli("dev", "POST", `runs/${run.id}/questions/${question.id}`, { answer: "Yes" }))).toBe("cloud_question_not_open");

    await ask(run.id, { question: "Still there?" });
    const open = (await sync(run.id)).questions.find((entry) => entry.status === "pending")!;
    await stopCloudRun(ctx("dev", { surface: "console" }), run.id);
    const [ended] = await db.select().from(schema.cloudAgentQuestions).where(eq(schema.cloudAgentQuestions.id, open.id));
    expect(ended!.status).toBe("expired");
  });

  test("schedules: delivery at create and update, passed to scheduled runs; a new actor never inherits another's daemon", async () => {
    const { schedule } = await createCloudSchedule(ctx("dev"), {
      project: project.slug,
      agent: "helper",
      cron: "0 9 * * 1",
      timezone: "America/Sao_Paulo",
      prompt: "Weekly check",
      delivery: sessionDelivery("dev-main"),
    });
    expect(schedule.delivery).toMatchObject({ kind: "session", installationId: installations.dev, sessionName: "dev-main" });
    expect(await errorCode(createCloudSchedule(ctx("dev", { installation: null }), { project: project.slug, agent: "helper", cron: "0 9 * * 1", timezone: "UTC", prompt: "x", delivery: sessionDelivery() }))).toBe(
      "validation_failed",
    );

    // dev2 changes what it runs: dev2 becomes the actor and dev's daemon no longer receives it.
    const moved = await updateCloudSchedule(ctx("dev2"), schedule.id, { prompt: "Weekly check, v2" });
    expect(moved.schedule.actor.id).toBe(users.dev2.id);
    expect(moved.schedule.delivery).toBeNull();
    const redirected = await updateCloudSchedule(ctx("dev2"), schedule.id, { delivery: sessionDelivery("dev2-main") });
    expect(redirected.schedule.delivery).toMatchObject({ kind: "session", installationId: installations.dev2, sessionName: "dev2-main" });

    await db.update(schema.cloudAgentSchedules).set({ nextRunAt: new Date(clock - 1_000) }).where(eq(schema.cloudAgentSchedules.id, schedule.id));
    const tick = await runDueCloudSchedules(cloudDeps, { ...resolveDeps(), now: () => new Date(clock) });
    expect(tick.started).toBe(1);
    const [scheduled] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.scheduleId, schedule.id));
    expect(scheduled!.deliveryJson).toMatchObject({ kind: "session", installationId: installations.dev2, sessionName: "dev2-main" });
    await stopCloudRun(ctx("dev2", { surface: "console" }), scheduled!.id);
  });

  test("threads: strict keys, one active run per key, lookups by key from the delivering installation, card updates", async () => {
    expect(parseThreadKey(SLACK_KEY)).toBe(SLACK_KEY);
    expect(parseThreadKey("whatsapp:wa-main:120363000000000101")).toBe("whatsapp:wa-main:120363000000000101");
    expect(parseThreadKey("whatsapp:wa-main:120363000000000101@g.us")).toBe("whatsapp:wa-main:120363000000000101@g.us");
    expect(parseThreadKey(undefined)).toBeNull();
    for (const bad of ["slack:main:c0abc:1712345678.1", "telegram:x:1", "whatsapp:wa main:123456", `slack:a:C1:1712345678.123456:extra`, 42]) {
      expect(() => parseThreadKey(bad)).toThrow();
    }

    const first = await startFromChat("dev", "Thread work", { threadKey: SLACK_KEY });
    expect(first.threadKey).toBe(SLACK_KEY);
    expect(await errorCode(startFromChat("dev", "Another run here", { threadKey: SLACK_KEY }))).toBe("cloud_thread_bound");

    const found = await payloadOf<{ run: { id: string } }>(cli("dev", "GET", `runs/by-thread?key=${encodeURIComponent(SLACK_KEY)}`));
    expect(found.run.id).toBe(first.id);
    // Another installation, an unknown key and a malformed key.
    expect(await errorCode(cli("dev2", "GET", `runs/by-thread?key=${encodeURIComponent(SLACK_KEY)}`))).toBe("not_found");
    expect(await errorCode(cli("dev", "GET", `runs/by-thread?key=${encodeURIComponent("whatsapp:wa-main:99999999")}`))).toBe("not_found");
    expect(await errorCode(cli("dev", "GET", "runs/by-thread?key=nope"))).toBe("validation_failed");

    const sent = await payloadOf<{ run: { id: string } }>(cli("dev", "POST", "runs/by-thread/messages", { key: SLACK_KEY, text: "From the thread" }));
    expect(sent.run.id).toBe(first.id);
    expect((await sessionOf(first.id)).sent.at(-1)).toEqual({ type: "message", text: "From the thread" });
    expect(await errorCode(cli("dev2", "POST", "runs/by-thread/messages", { key: SLACK_KEY, text: "Not mine" }))).toBe("not_found");

    // Status changes become card updates for the delivering installation.
    const session = await sessionOf(first.id);
    state.emit(session.id, [
      { kind: "tool_use", tool: "ravi_bases_views_rows_create", server: "ravi", input: { viewId: "v1" }, permission: "ask" },
      { kind: "status", status: "idle", stopReason: { type: "requires_action", eventIds: [] } },
    ]);
    const waiting = await sync(first.id);
    await decideCloudApproval(ctx("dev"), first.id, waiting.approvals[0]!.id, { decision: "approve" });
    await ask(first.id, { question: "Which channel?" });
    await sync(first.id);
    const question = (await getCloudRun(ctx("dev", { surface: "console" }), first.id)).run.questions[0]!;
    await answerCloudQuestion(ctx("dev"), first.id, question.id, { answer: "#general" });
    await complete(first.id, "Posted in #general.");
    const updates = await inboxItems("cloud_agents.run.thread", first.id);
    expect(updates.every((update) => update.targetType === "local_installation" && update.targetId === installations.dev)).toBe(true);
    const statuses = updates.map((update) => (update.payloadJson as { status: string }).status);
    expect(statuses).toEqual(["waiting_approval", "running", "waiting_input", "running", "completed"]);
    expect(updates[0]!.payloadJson).toMatchObject({ threadKey: SLACK_KEY, summary: "Waiting for approval: ravi_bases_views_rows_create" });
    expect(updates[2]!.payloadJson).toMatchObject({ summary: "Waiting for an answer: Which channel?" });
    expect(updates.at(-1)!.payloadJson).toMatchObject({ status: "completed", summary: "Posted in #general." });

    // An ended run frees the key; the active run wins the lookup.
    const next = await startFromChat("dev", "Next in the same thread", { threadKey: SLACK_KEY });
    const lookup = await payloadOf<{ run: { id: string } }>(cli("dev", "GET", `runs/by-thread?key=${encodeURIComponent(SLACK_KEY)}`));
    expect(lookup.run.id).toBe(next.id);
    await stopCloudRun(ctx("dev", { surface: "console" }), next.id);
    // The completed run still follows the thread once nothing is active.
    const fallback = await payloadOf<{ run: { id: string } }>(cli("dev", "GET", `runs/by-thread?key=${encodeURIComponent(SLACK_KEY)}`));
    expect(fallback.run.id).toBe(first.id);
  });
});

function resolveDeps() {
  return resolveCloudDeps(cloudDeps);
}
