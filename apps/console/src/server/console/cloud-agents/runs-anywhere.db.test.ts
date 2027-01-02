import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";

import { CliApiError } from "@/server/cli/errors";
import { db, schema } from "@/server/db";

import { type CloudContext, type CloudDeps, resolveCloudDeps } from "./access";
import { organizationProvider, setCloudCredential } from "./credential";
import { cloudSecretCodec } from "./crypto";
import { deployCloudAgent } from "./deploy";
import type { CloudTickInput } from "./extensions";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "./providers/fake";
import { connectEnvelope, type RaviOutputStore, raviCloudProvider, raviRowId } from "./providers/ravi";
import { ingestRaviSessionEvents, pullRaviSessionInbox, uploadRaviSessionOutput } from "./providers/ravi-callbacks";
import type { CloudProviderFactory } from "./providers/types";
import { cloudProviderRegistry, getE2bCredential, setE2bCredential } from "./ravi-provider";
import { getCloudRun, listCloudRunEvents, startCloudRun } from "./runs";
import { listCloudWorkers, placementInstallation, recordWorkerHeartbeat, runWorkersTick, workerRoutes } from "./workers";
import { idleHoldsRun } from "./workflows";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { testRole } from "@/server/console/authorization/test-helpers";

// F4 against a migrated Console database: placement on an installation and its
// worker, the Ravi provider (E2B over a fake fetch, callbacks with the session
// token) and Base batches and workflow holds on the fake provider. Runs only
// with CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL). Never reaches E2B,
// Anthropic or R2.
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const orgSlug = `f4-${suffix}`;
const project = { id: randomUUID(), slug: `f4-p-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  outsider: { id: randomUUID(), role: "owner" },
} as const;
const installations = { a: randomUUID(), b: randomUUID(), revoked: randomUUID(), other: randomUUID() };
// Placeholders shaped like the keys; nothing reaches Anthropic or E2B.
const FAKE_API_KEY = `sk-ant-fake-${"0".repeat(32)}`;
const E2B_KEY = "e2b_test_placeholder_0000000000";
const REJECTED_E2B_KEY = "e2b_test_placeholder_9999999999";

const state = new FakeCloudProviderState();
let clock = Date.now();
const later = (ms = 15_000) => {
  clock += ms;
};
const envOf = (values: Record<string, string>) => values as unknown as NodeJS.ProcessEnv;
const baseEnv = { RAVI_CLOUD_AGENTS_KEY: randomBytes(32).toString("base64"), RAVI_MCP_BASE_URL: "https://mcp.test.invalid" };
const env = envOf({ ...baseEnv, RAVI_CLOUD_PROVIDER_RAVI: "1" });
const codec = cloudSecretCodec(env);

const outputs = new Map<string, ArrayBuffer>();
const outputStore: RaviOutputStore = {
  getObject: async (key) => outputs.get(key) ?? null,
  putObject: async ({ key, body }) => {
    outputs.set(key, body);
  },
};
const callbackDeps = { codec, now: () => new Date(clock), outputStore };

type E2bCall = { method: string; url: string; headers: Headers; body: unknown };
const e2bCalls: E2bCall[] = [];
let sandboxes = 0;
const e2bFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const target = String(input);
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const raw: unknown = init?.body;
  // The envd start body is one Connect frame: 5 header bytes, then JSON.
  const body = raw instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(raw.subarray(5))) : typeof raw === "string" ? JSON.parse(raw) : null;
  e2bCalls.push({ method, url: target, headers, body });
  if (target.startsWith("https://api.e2b.app/sandboxes")) {
    if (headers.get("x-api-key") === REJECTED_E2B_KEY) return Response.json({ message: "Invalid API key" }, { status: 401 });
    if (method === "GET") return Response.json([]);
    if (method === "DELETE") return new Response(null, { status: 204 });
    sandboxes += 1;
    return Response.json({ sandboxID: `sbx${sandboxes}`, domain: "e2b.test.invalid", envdAccessToken: "envd-test-placeholder" }, { status: 201 });
  }
  if (target.endsWith("/process.Process/Start")) {
    // The start event split across chunks; the stream stays open like a running process.
    const frame = connectEnvelope({ event: { start: { pid: 42 } } });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frame.slice(0, 3));
        controller.enqueue(frame.slice(3));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/connect+json" } });
  }
  return Response.json({ message: "unexpected" }, { status: 404 });
}) as typeof fetch;

const fake = fakeCloudProviderFactory(state);
const providerFactory: CloudProviderFactory = (input) =>
  input.provider === "ravi"
    ? raviCloudProvider({
        organizationId: input.extra?.organizationId ?? "",
        modelApiKey: input.apiKey,
        e2bApiKey: input.extra?.e2bApiKey ?? "",
        callbackBaseUrl: input.extra?.callbackBaseUrl ?? "",
        codec,
        outputStore,
        fetch: e2bFetch,
        now: () => new Date(clock),
        env,
      })
    : fake(input);
const mintRepositoryToken: CloudDeps["mintRepositoryToken"] = async ({ repo }) => ({ url: `https://github.com/${repo}`, token: "fake-installation-token" });
const cloudDeps: CloudDeps = { providerFactory, now: () => new Date(clock), env, mintRepositoryToken };
const flagOffDeps: CloudDeps = { ...cloudDeps, env: envOf(baseEnv) };

function ctx(user: keyof typeof users, options: { installation?: string; deps?: CloudDeps } = {}): CloudContext {
  return {
    workspace: {
      user: { id: users[user].id },
      organization: { id: user === "outsider" ? otherOrgId : orgId },
      membership: { role: testRole(users[user].role) },
    },
    requestId: `req-${randomUUID()}`,
    surface: options.installation ? "cli" : "console",
    localInstallationId: options.installation ?? null,
    deps: options.deps ?? cloudDeps,
  };
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CliApiError) return { code: error.code, status: error.status, message: error.message, details: error.details ?? {} };
    throw error;
  }
  return { code: "ok", status: 200, message: "", details: {} };
}
const errorCode = async (promise: Promise<unknown>) => (await failure(promise)).code;

function tickInput(): CloudTickInput {
  return { cloudDeps, deps: resolveCloudDeps(cloudDeps), late: () => false, step: async (_fallback, run) => run() };
}

async function runRow(runId: string) {
  const [row] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} missing`);
  return row;
}

async function workersOf(agentId: string) {
  return db.select().from(schema.cloudAgentWorkers).where(eq(schema.cloudAgentWorkers.agentId, agentId));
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
  await db.update(schema.libraryItems).set({ currentVersionId: versionId, currentVersionNumber: 1, publishedAt: new Date() }).where(eq(schema.libraryItems.id, itemId));
}

const agentFiles = (cloud: Record<string, unknown>) => ({ "AGENTS.md": "# Agent\n\nDo the work.\n", "agent.json": JSON.stringify({ cloud }) });

describeDb("cloud agents F4: runs anywhere (db)", () => {
  beforeAll(async () => {
    const all = Object.entries(users);
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: `f4-${suffix}-${label}@example.test`, displayName: label })));
    await db.insert(schema.organizations).values([
      { id: orgId, slug: orgSlug, name: "F4 test" },
      { id: otherOrgId, slug: `f4-other-${suffix}`, name: "Other org" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: orgId, userId: users.owner.id, role: "owner" },
      { organizationId: orgId, userId: users.dev.id, role: "developer" },
      { organizationId: otherOrgId, userId: users.outsider.id, role: "owner" },
    ]));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgId, slug: project.slug, name: "F4 project" });
    await db.insert(schema.localInstallations).values([
      { id: installations.a, organizationId: orgId, userId: users.owner.id, name: "laptop" },
      { id: installations.b, organizationId: orgId, userId: users.dev.id, name: "server" },
      { id: installations.revoked, organizationId: orgId, userId: users.owner.id, name: "old", status: "revoked", revokedAt: new Date() },
      { id: installations.other, organizationId: otherOrgId, userId: users.outsider.id, name: "theirs" },
    ]);
    await publishAgent("placed", agentFiles({ environment: { placement: "installation" } }));
    await publishAgent("reporter", agentFiles({ budgetUsd: 2 }));
    await publishAgent("budgetless", agentFiles({}));
    await publishAgent("sandboxed", agentFiles({ provider: "ravi" }));
    await setCloudCredential(ctx("owner"), { provider: "anthropic", apiKey: FAKE_API_KEY });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgId}::uuid, ${otherOrgId}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  let placedId = "";
  let workerId = "";

  test("placement: owners and admins, on an active installation of the organization", async () => {
    expect(await placementInstallation(ctx("owner", { installation: installations.a }), "cloud", null)).toBeNull();
    const deploy = (user: keyof typeof users, agent: string, options: { installation?: string; body?: string } = {}) =>
      deployCloudAgent(ctx(user, { installation: options.installation }), {
        project: project.slug,
        agent,
        ...(options.body ? { installation: options.body } : {}),
      });
    expect(await errorCode(deploy("dev", "placed", { installation: installations.b }))).toBe("forbidden");
    expect(await errorCode(deploy("owner", "placed"))).toBe("validation_failed");
    expect(await errorCode(deploy("owner", "placed", { body: installations.revoked }))).toBe("not_found");
    expect(await errorCode(deploy("owner", "placed", { body: installations.other }))).toBe("not_found");
    expect(await errorCode(deploy("owner", "reporter", { body: installations.a }))).toBe("validation_failed");

    // The deployer's own installation by default.
    const { agent } = await deploy("owner", "placed", { installation: installations.a });
    placedId = agent.id;
    const [row] = await db.select().from(schema.cloudAgents).where(eq(schema.cloudAgents.id, agent.id));
    expect(row).toMatchObject({ placement: "installation", placementInstallationId: installations.a, provider: "anthropic" });
    const environment = state.calls.filter((call) => call.method === "ensureEnvironment").at(-1)!;
    expect((environment.args[0] as { type: string }).type).toBe("self_hosted");
    const workers = await workersOf(agent.id);
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({ installationId: installations.a, status: "waiting_key", providerEnvironmentId: row!.providerEnvironmentId, lastSeenAt: null });
    workerId = workers[0]!.id;
  });

  test("workers: the installation's own list, and one agent's for the Console", async () => {
    const mine = await listCloudWorkers(ctx("owner", { installation: installations.a }));
    expect(mine.workers).toEqual([
      expect.objectContaining({ id: workerId, agentId: placedId, agentName: "placed", projectId: project.id, installationId: installations.a, status: "waiting_key" }),
    ]);
    expect((await listCloudWorkers(ctx("dev", { installation: installations.b }))).workers).toEqual([]);
    expect(await errorCode(listCloudWorkers(ctx("owner")))).toBe("validation_failed");
    expect((await listCloudWorkers(ctx("dev"), { agent: placedId })).workers.map((worker) => worker.id)).toEqual([workerId]);
    expect(await errorCode(listCloudWorkers(ctx("outsider"), { agent: placedId }))).toBe("not_found");
    const routed = await workerRoutes(ctx("owner", { installation: installations.a }), "GET", ["workers"], null, new URLSearchParams());
    expect(routed).toMatchObject({ kind: "json", status: 200, payload: { workers: [expect.objectContaining({ id: workerId })] } });
    // The Console UI: a project's assignments, for any member who reads the project.
    const byProject = await workerRoutes(ctx("dev"), "GET", ["workers"], null, new URLSearchParams({ project: project.id }));
    expect(byProject).toMatchObject({ kind: "json", payload: { workers: [expect.objectContaining({ id: workerId, agentName: "placed" })] } });
    expect((await listCloudWorkers(ctx("dev"), { project: project.slug })).workers).toHaveLength(1);
    expect(await errorCode(listCloudWorkers(ctx("outsider"), { project: project.id }))).toBe("not_found");
  });

  test("worker heartbeat: only from its installation; run start needs it seen in the last 120 s", async () => {
    const start = () => startCloudRun(ctx("dev"), { project: project.slug, agent: "placed", prompt: "Check the build." });
    const waiting = await failure(start());
    expect(waiting.code).toBe("cloud_worker_offline");
    expect(waiting.message).toContain(`ravi cloud worker key set ${workerId}`);
    expect(waiting.details).toMatchObject({ workerId, installationId: installations.a, status: "waiting_key", lastSeenAt: null });

    expect(await errorCode(recordWorkerHeartbeat(ctx("dev", { installation: installations.b }), workerId, {}))).toBe("not_found");
    expect(await errorCode(recordWorkerHeartbeat(ctx("owner"), workerId, {}))).toBe("not_found");
    expect(await errorCode(recordWorkerHeartbeat(ctx("owner", { installation: installations.a }), workerId, { status: "busy" }))).toBe("validation_failed");
    const beat = await workerRoutes(ctx("owner", { installation: installations.a }), "POST", ["workers", workerId, "heartbeat"], {}, new URLSearchParams());
    expect(beat).toMatchObject({ kind: "json", payload: { worker: { id: workerId, status: "online", lastError: null } } });

    const { run } = await start();
    expect(run.status).toBe("running");

    later(121_000);
    const stale = await failure(start());
    expect(stale.code).toBe("cloud_worker_offline");
    expect(stale.message).toContain("120 seconds");
    expect(await runWorkersTick(tickInput())).toBeGreaterThanOrEqual(1);
    expect((await workersOf(placedId))[0]!.status).toBe("offline");

    await recordWorkerHeartbeat(ctx("owner", { installation: installations.a }), workerId, { status: "disabled", error: "turned off by the operator" });
    const disabled = await failure(start());
    expect(disabled.code).toBe("cloud_worker_offline");
    expect(disabled.message).toContain("ravi cloud worker enable");
    expect((await workersOf(placedId))[0]).toMatchObject({ status: "disabled", lastError: "turned off by the operator" });
    // A worker that failed on the installation says why while it waits to restart.
    await recordWorkerHeartbeat(ctx("owner", { installation: installations.a }), workerId, { status: "offline", error: "401 Unauthorized" });
    expect((await workersOf(placedId))[0]).toMatchObject({ status: "offline", lastError: "401 Unauthorized" });
    expect((await failure(start())).code).toBe("cloud_worker_offline");
    // Repositories are never mounted on an installation.
    await recordWorkerHeartbeat(ctx("owner", { installation: installations.a }), workerId, {});
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "placed", prompt: "x", repositories: ["acme/site"] }))).toBe(
      "validation_failed",
    );
  });

  test("redeploying on another installation moves the assignment and waits for its key", async () => {
    await deployCloudAgent(ctx("owner"), { project: project.slug, agent: "placed", installation: installations.b });
    const workers = await workersOf(placedId);
    expect(workers.map((worker) => [worker.installationId, worker.status])).toEqual([[installations.b, "waiting_key"]]);
  });

  test("Ravi provider, flag off: refused, listed as disabled; OpenAI is planned", async () => {
    expect(await errorCode(deployCloudAgent(ctx("dev", { deps: flagOffDeps }), { project: project.slug, agent: "sandboxed" }))).toBe(
      "cloud_agent_provider_unsupported",
    );
    expect(await errorCode(setE2bCredential(ctx("owner", { deps: flagOffDeps }), { apiKey: E2B_KEY }))).toBe("cloud_agent_provider_unsupported");
    const routed = await workerRoutes(ctx("dev", { deps: flagOffDeps }), "GET", ["providers"], null, new URLSearchParams());
    const providers = (routed as { payload: { providers: { name: string; status: string; configured: boolean }[] } }).payload.providers;
    expect(providers.map((entry) => [entry.name, entry.status])).toEqual([
      ["anthropic", "available"],
      ["ravi", "disabled"],
      ["openai", "planned"],
    ]);
    expect(e2bCalls).toHaveLength(0);
  });

  test("the organization's E2B key: admins only, verified, never echoed", async () => {
    expect(await errorCode(setE2bCredential(ctx("dev"), { apiKey: E2B_KEY }))).toBe("forbidden");
    expect(await errorCode(setE2bCredential(ctx("owner"), { apiKey: "not-a-key" }))).toBe("validation_failed");
    expect(await errorCode(setE2bCredential(ctx("owner"), { apiKey: REJECTED_E2B_KEY }))).toBe("cloud_credential_invalid");
    expect(await errorCode(deployCloudAgent(ctx("dev"), { project: project.slug, agent: "sandboxed" }))).toBe("cloud_credential_missing");

    const saved = await setE2bCredential(ctx("owner"), { apiKey: E2B_KEY });
    expect(saved).toMatchObject({ provider: "e2b", configured: true, status: "active", keyHint: E2B_KEY.slice(-4) });
    expect(JSON.stringify(saved)).not.toContain(E2B_KEY);
    expect(await getE2bCredential(ctx("dev"))).toEqual(saved);
    const rows = await db.select().from(schema.cloudAgentCredentials).where(eq(schema.cloudAgentCredentials.provider, "e2b"));
    expect(rows.filter((row) => row.organizationId === orgId)).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(E2B_KEY);
    expect(e2bCalls.map((call) => [call.method, call.url, call.headers.get("x-api-key")])).toEqual([
      ["GET", "https://api.e2b.app/sandboxes", REJECTED_E2B_KEY],
      ["GET", "https://api.e2b.app/sandboxes", E2B_KEY],
    ]);
    const ravi = (await cloudProviderRegistry(orgId, env)).find((entry) => entry.name === "ravi");
    expect(ravi).toMatchObject({ status: "prototype", configured: true });
  });

  let raviRunId = "";
  let sessionRow = "";
  let token = "";

  test("deploy and start on the Ravi provider: Console records, an E2B sandbox and a session token", async () => {
    const upserts = state.calls.filter((call) => call.method === "upsertAgent").length;
    // A Ravi-provider manifest is not plain: an owner's deploy approves it.
    const { agent } = await deployCloudAgent(ctx("owner"), { project: project.slug, agent: "sandboxed" });
    expect(agent.config.provider).toBe("ravi");
    expect(agent.provider).toBe("ravi");
    expect(agent.manifest.approved).toBe(true);
    const [row] = await db.select().from(schema.cloudAgents).where(eq(schema.cloudAgents.id, agent.id));
    expect(row!.providerAgentId).toStartWith("ravi_agent_");
    expect(row!.providerEnvironmentId).toStartWith("ravi_env_");
    expect(row!.provider).toBe("ravi");
    expect(state.calls.filter((call) => call.method === "upsertAgent")).toHaveLength(upserts);

    // Flag off: the run start is refused before any row.
    expect(await errorCode(startCloudRun(ctx("dev", { deps: flagOffDeps }), { project: project.slug, agent: "sandboxed", prompt: "x" }))).toBe(
      "cloud_agent_provider_unsupported",
    );

    // Credits mode: Ravi's gateway key never goes into a sandbox.
    (env as Record<string, string>).RAVI_CLOUD_AGENTS_GATEWAY_ANTHROPIC_KEY = `sk-ant-gateway-${"1".repeat(32)}`;
    await db
      .insert(schema.cloudAgentOrgSettings)
      .values({ organizationId: orgId, billingMode: "credits" })
      .onConflictDoUpdate({ target: schema.cloudAgentOrgSettings.organizationId, set: { billingMode: "credits" } });
    const credits = await failure(startCloudRun(ctx("dev"), { project: project.slug, agent: "sandboxed", prompt: "x" }));
    expect(credits.code).toBe("cloud_agent_provider_unsupported");
    expect(credits.message).toContain("own Anthropic key");
    await db.update(schema.cloudAgentOrgSettings).set({ billingMode: "byok" }).where(eq(schema.cloudAgentOrgSettings.organizationId, orgId));
    delete (env as Record<string, string>).RAVI_CLOUD_AGENTS_GATEWAY_ANTHROPIC_KEY;

    e2bCalls.length = 0;
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "sandboxed", prompt: "Write the weekly report." });
    raviRunId = run.id;
    expect(run.status).toBe("running");
    const stored = await runRow(run.id);
    expect(stored.provider).toBe("ravi");
    expect(stored.providerSessionId).toStartWith("ravi_sesn_");
    expect(stored.providerVaultId).toStartWith("ravi_vault_");
    sessionRow = raviRowId(stored.providerSessionId!, "session")!;

    const [create, startProcess] = e2bCalls;
    expect(create).toMatchObject({ method: "POST", url: "https://api.e2b.app/sandboxes" });
    expect(create!.body).toMatchObject({ templateID: "ravi-cloud-worker", autoPause: false, metadata: { ravi_session: sessionRow, ravi_run: run.id } });
    expect(startProcess!.url).toBe("https://49983-sbx1.e2b.test.invalid/process.Process/Start");
    expect(startProcess!.headers.get("x-access-token")).toBe("envd-test-placeholder");
    const started = startProcess!.body as { process: { args: string[]; envs: Record<string, string> } };
    expect(started.process.args.at(-1)).toBe("ravi cloud worker session");
    expect(started.process.envs.RAVI_SESSION_CALLBACK_URL).toEndWith(`/api/cloud-agents/ravi-provider/sessions/${sessionRow}`);
    expect(started.process.envs.ANTHROPIC_API_KEY).toBe(FAKE_API_KEY);
    token = started.process.envs.RAVI_SESSION_TOKEN!;
    expect(token.length).toBeGreaterThan(30);

    const [session] = await db.select().from(schema.cloudAgentProviderSessions).where(eq(schema.cloudAgentProviderSessions.id, sessionRow));
    expect(session).toMatchObject({ provider: "ravi", sandboxId: "sbx1", callbackTokenHash: createHash("sha256").update(token).digest("hex") });
    expect(JSON.stringify(session)).not.toContain(token);
    expect(JSON.stringify(session)).not.toContain("weekly report");
  });

  test("callbacks: the session token, the inbox with its spec, events and outputs", async () => {
    const auth = `Bearer ${token}`;
    expect(await errorCode(pullRaviSessionInbox(sessionRow, `Bearer ${"x".repeat(43)}`, { ack: [], spec: false }, callbackDeps))).toBe("AUTH_REQUIRED");
    expect(await errorCode(pullRaviSessionInbox(sessionRow, null, { ack: [], spec: false }, callbackDeps))).toBe("AUTH_REQUIRED");
    expect(await errorCode(ingestRaviSessionEvents(randomUUID(), auth, { events: [] }, callbackDeps))).toBe("AUTH_REQUIRED");

    const inbox = (await pullRaviSessionInbox(sessionRow, auth, { ack: [], spec: true }, callbackDeps)) as {
      session: { status: string };
      items: { id: string; type: string; text?: string }[];
      spec: { title: string; credentials: { serverUrl: string; accessToken: string }[]; vaultIds: string[] };
    };
    expect(inbox.items.map((item) => [item.type, item.text])).toEqual([["message", "Write the weekly report."]]);
    expect(inbox.spec.credentials).toHaveLength(1);
    expect(inbox.spec.vaultIds).toEqual([(await runRow(raviRunId)).providerVaultId!]);
    const acked = (await pullRaviSessionInbox(sessionRow, auth, { ack: [inbox.items[0]!.id], spec: false }, callbackDeps)) as { items: unknown[]; spec?: unknown };
    expect(acked.items).toEqual([]);
    expect(acked.spec).toBeUndefined();

    const first = { id: "evt_1", event: { kind: "message", role: "agent", text: "Halfway there." } };
    expect(await ingestRaviSessionEvents(sessionRow, auth, { events: [first, { id: "evt_2", event: { kind: "status", status: "running", stopReason: null } }], usage: { inputTokens: 100 } }, callbackDeps)).toEqual({ accepted: 2 });
    // Replays are skipped; the Console's own ids are reserved.
    expect(await ingestRaviSessionEvents(sessionRow, auth, { events: [first] }, callbackDeps)).toEqual({ accepted: 0 });
    expect(await errorCode(ingestRaviSessionEvents(sessionRow, auth, { events: [{ id: "rvc_1", event: first.event }] }, callbackDeps))).toBe("PAYLOAD_INVALID");

    const bytes = new TextEncoder().encode("# Weekly report\n");
    expect(await errorCode(uploadRaviSessionOutput(sessionRow, auth, { name: null, contentType: "text/markdown", bytes }, callbackDeps))).toBe("PAYLOAD_INVALID");
    const tooBig = await failure(uploadRaviSessionOutput(sessionRow, auth, { name: "big.bin", contentType: null, bytes: new Uint8Array(20 * 1024 * 1024 + 1) }, callbackDeps));
    expect(tooBig.status).toBe(413);
    const { output } = await uploadRaviSessionOutput(sessionRow, auth, { name: "reports/weekly.md", contentType: "text/markdown; charset=utf-8", bytes }, callbackDeps);
    expect(output).toMatchObject({ name: "weekly.md", size: bytes.byteLength });
    expect([...outputs.keys()]).toEqual([`cloud-outputs/${orgId}/${sessionRow}/${output.id}`]);

    later();
    const { events } = await listCloudRunEvents(ctx("dev"), raviRunId, null);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["message", "status"]));
    expect((await getCloudRun(ctx("dev"), raviRunId)).run.status).toBe("running");
  });

  test("the sandbox's idle end_turn completes the run with its result, usage and outputs", async () => {
    const auth = `Bearer ${token}`;
    await ingestRaviSessionEvents(
      sessionRow,
      auth,
      {
        events: [
          { id: "evt_3", event: { kind: "message", role: "agent", text: "The report is ready." } },
          { id: "evt_4", event: { kind: "status", status: "idle", stopReason: { type: "end_turn" } } },
        ],
        usage: { inputTokens: 900, outputTokens: 120, listCostCents: 12, activeSeconds: 30 },
      },
      callbackDeps,
    );
    later();
    const { run } = await getCloudRun(ctx("dev"), raviRunId);
    expect(run).toMatchObject({ status: "completed", result: "The report is ready.", runningSeconds: 30, costUsd: 0.12 });
    expect(run.tokens).toMatchObject({ input: 900, output: 120 });
    expect(run.outputs).toEqual([expect.objectContaining({ name: "weekly.md" })]);

    // A reader that only knows the organization reaches the Ravi session (ids routed).
    const { provider } = await organizationProvider(orgId, resolveCloudDeps(cloudDeps));
    const stored = await runRow(raviRunId);
    expect((await provider.getSession(stored.providerSessionId!))?.status).toBe("idle");
    const download = await provider.downloadOutput(stored.providerSessionId!, run.outputs[0]!.id);
    expect(await new Response(download.body).text()).toBe("# Weekly report\n");
    e2bCalls.length = 0;
    await provider.deleteSession(stored.providerSessionId!);
    expect(e2bCalls.map((call) => [call.method, call.url])).toEqual([["DELETE", "https://api.e2b.app/sandboxes/sbx1"]]);
    expect(await errorCode(pullRaviSessionInbox(sessionRow, auth, { ack: [], spec: false }, callbackDeps))).toBe("AUTH_REQUIRED");
  });

  test("batches: rows from a Base view need a budget someone chose", async () => {
    const rows = { viewId: "view-1", limit: 50 };
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "budgetless", prompt: "Tag the leads.", rows }))).toBe("validation_failed");
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "budgetless", prompt: "x", rows: { viewId: "view-1", limit: 501 }, budgetUsd: 1 }))).toBe(
      "validation_failed",
    );
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "budgetless", prompt: "Tag the leads.", rows, budgetUsd: 1 });
    const session = state.session((await runRow(run.id)).providerSessionId!);
    const sent = session.sent[0] as { type: string; text: string };
    expect(sent.text.startsWith("Tag the leads.")).toBe(true);
    expect(sent.text).toContain('Base view "view-1", at most 50 rows');
    // The agent's own cloud.budgetUsd is a budget too.
    expect((await startCloudRun(ctx("dev"), { project: project.slug, agent: "reporter", prompt: "Tag the leads.", rows })).run.status).toBe("running");
  });

  test("workflows: an idle session with an open workflow run has not ended", async () => {
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "reporter", prompt: "Run the pipeline." });
    const sessionId = (await runRow(run.id)).providerSessionId!;
    state.emit(sessionId, [
      { kind: "workflow", runId: "wfrun_1", status: "running", open: true, detail: null },
      { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
    ]);
    later();
    expect((await getCloudRun(ctx("dev"), run.id)).run.status).toBe("running");
    const row = await runRow(run.id);
    expect(await idleHoldsRun(row)).toBe(true);
    const [trace] = await db.select().from(schema.runtimeTraceSessions).where(eq(schema.runtimeTraceSessions.id, row.runtimeTraceSessionId!));
    expect((trace!.safeMetadataJson as { openWorkflowRuns?: unknown }).openWorkflowRuns).toEqual(["wfrun_1"]);

    state.emit(sessionId, [
      { kind: "message", role: "agent", text: "Pipeline done." },
      { kind: "workflow", runId: "wfrun_1", status: "ended", open: false, detail: null },
      { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
    ]);
    later();
    expect((await getCloudRun(ctx("dev"), run.id)).run).toMatchObject({ status: "completed", result: "Pipeline done." });
    expect(await idleHoldsRun(await runRow(run.id))).toBe(false);
  });
});
