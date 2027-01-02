import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { type CloudContext, type CloudDeps, resolveCloudDeps } from "./access";
import { routeCloudAgentsRequest } from "./cli";
import { setCloudCredential } from "./credential";
import { deployCloudAgent } from "./deploy";
import { isCloudAgentsError } from "./errors";
import { deleteRunFiles } from "./inputs";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "./providers/fake";
import { CloudProviderError } from "./providers/types";
import { getCloudRun, startCloudRun } from "./runs";
import { orgSecretExists, readOrgSecretValue } from "./secrets";
import { syncCloudRun } from "./sync";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { testRole } from "@/server/console/authorization/test-helpers";

// Run resources against a migrated Console database and the fake provider:
// Console secrets (routes, start checks, vault), memory stores (lazy, per
// agent or person, reset), file inputs and outcomes. Runs only with
// CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL) pointing at that
// database. Creates its own organization, users, projects and Library agents,
// and deletes them afterwards. Never reaches a real provider.
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const project = { id: randomUUID(), slug: `res-p-${suffix}` };
const otherProject = { id: randomUUID(), slug: `res-q-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  viewer: { id: randomUUID(), role: "viewer" },
} as const;
// A placeholder shaped like an Anthropic key; the fake provider accepts any key.
const FAKE_API_KEY = `sk-ant-fake-${"1".repeat(32)}`;
// Random test values, never anything that looks like a real credential.
const ORG_VALUE = `test-org-${randomBytes(8).toString("hex")}`;
const PROJECT_VALUE = `p-${randomBytes(3).toString("hex")}`;
const BILLING_VALUE = `test-billing-${randomBytes(8).toString("hex")}`;

const state = new FakeCloudProviderState();
let clock = Date.now();
const env = { RAVI_CLOUD_AGENTS_KEY: randomBytes(32).toString("base64"), RAVI_MCP_BASE_URL: "https://mcp.test.invalid" } as unknown as NodeJS.ProcessEnv;
const cloudDeps: CloudDeps = {
  providerFactory: fakeCloudProviderFactory(state),
  now: () => new Date(clock),
  env,
  mintRepositoryToken: async ({ repo }) => ({ url: `https://github.com/${repo}`, token: "fake-installation-token" }),
};
const resolved = resolveCloudDeps(cloudDeps);

function ctx(user: keyof typeof users): CloudContext {
  return {
    workspace: { user: { id: users[user].id }, organization: { id: orgId }, membership: { role: testRole(users[user].role) } },
    requestId: `req-${randomUUID()}`,
    surface: "console",
    deps: cloudDeps,
  };
}

async function route(user: keyof typeof users, method: string, segments: string[], body: unknown = null, query = "") {
  const result = await routeCloudAgentsRequest(ctx(user), method, segments, body, new URLSearchParams(query));
  if (result.kind !== "json") throw new Error("expected json");
  return result as { kind: "json"; status: number; payload: Record<string, any> };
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

async function runRow(runId: string) {
  const [row] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} missing`);
  return row;
}

async function sessionOf(runId: string) {
  return state.session((await runRow(runId)).providerSessionId!);
}

const callsOf = (method: string, from = 0) => state.calls.slice(from).filter((call) => call.method === method);

async function finish(runId: string, text = "Done.") {
  const session = await sessionOf(runId);
  state.emit(session.id, [
    { kind: "message", role: "agent", text },
    { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
  ]);
  clock += 15_000;
  return (await syncCloudRun(runId, resolved, { minAgeMs: 0 })).run;
}

async function publishAgent(slug: string, cloud: Record<string, unknown>) {
  const itemId = randomUUID();
  const versionId = randomUUID();
  const entries = Object.entries({ "AGENTS.md": `# ${slug}\n\nDo the work.\n`, "agent.json": JSON.stringify({ cloud: { mcp: { ravi: false }, ...cloud } }) });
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

describeDb("cloud agents run resources (db, fake provider)", () => {
  beforeAll(async () => {
    const all = Object.entries(users);
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: `res-${suffix}-${label}@example.test`, displayName: label })));
    await db.insert(schema.organizations).values({ id: orgId, slug: `res-${suffix}`, name: "Run resources test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds(all.map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role }))));
    await db.insert(schema.projects).values([
      { id: project.id, organizationId: orgId, slug: project.slug, name: "Resources project" },
      { id: otherProject.id, organizationId: orgId, slug: otherProject.slug, name: "Other project" },
    ]);
    await setCloudCredential(ctx("owner"), { provider: "anthropic", apiKey: FAKE_API_KEY });
    await publishAgent("billing", { secrets: ["BILLING_KEY"], environment: { allowedHosts: ["api.billing.test"] } });
    await publishAgent("hosted-billing", { secrets: ["BILLING_KEY"], environment: { placement: "installation" } });
    await publishAgent("rememberer", { memory: "agent" });
    await publishAgent("personal", { memory: "person" });
    await publishAgent("grader", { outcome: { rubric: "Has a table of totals.", maxIterations: 4 } });
    await publishAgent("plain", {});
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("secrets: admins set them, members see names and hints, values never come back", async () => {
    const body = { name: "ACME_TOKEN", value: `${ORG_VALUE}\n`, allowedHosts: ["API.acme.test", "*.acme.test"] };
    expect(await errorCode(route("dev", "POST", ["secrets"], body))).toBe("forbidden");
    expect(await errorCode(route("owner", "POST", ["secrets"], { ...body, name: "acme-token" }))).toBe("validation_failed");
    expect(await errorCode(route("owner", "POST", ["secrets"], { ...body, allowedHosts: ["https://api.acme.test"] }))).toBe("validation_failed");
    expect(await errorCode(route("owner", "POST", ["secrets"], { ...body, value: "\n" }))).toBe("validation_failed");
    expect(await errorCode(route("owner", "POST", ["secrets"], { ...body, extra: true }))).toBe("validation_failed");

    const created = await route("owner", "POST", ["secrets"], body);
    expect(created.status).toBe(201);
    expect(created.payload.secret).toMatchObject({ name: "ACME_TOKEN", projectId: null, valueHint: ORG_VALUE.slice(-4), allowedHosts: ["api.acme.test", "*.acme.test"] });
    const updated = await route("owner", "POST", ["secrets"], { ...body, allowedHosts: ["api.acme.test"] });
    expect(updated.status).toBe(200);
    expect(updated.payload.secret.id).toBe(created.payload.secret.id);
    // A project secret of the same name; a short value shows no hint.
    const scoped = await route("owner", "POST", ["secrets"], { ...body, project: project.slug, value: PROJECT_VALUE });
    expect(scoped.status).toBe(201);
    expect(scoped.payload.secret).toMatchObject({ projectId: project.id, valueHint: null });

    const forProject = await route("dev", "GET", ["secrets"], null, `project=${project.slug}`);
    expect(forProject.payload.secrets.map((secret: { projectId: string | null }) => secret.projectId)).toEqual([null, project.id]);
    const orgOnly = await route("viewer", "GET", ["secrets"]);
    expect(orgOnly.payload.secrets.map((secret: { projectId: string | null }) => secret.projectId)).toEqual([null]);
    expect((await route("owner", "GET", ["secrets"])).payload.secrets).toHaveLength(2);

    const stored = await db.select().from(schema.cloudAgentSecrets).where(eq(schema.cloudAgentSecrets.organizationId, orgId));
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, orgId), sql`${schema.auditEvents.action} like 'cloud_agents.secret.%'`));
    expect(audits.map((audit) => audit.action)).toEqual(["cloud_agents.secret.set", "cloud_agents.secret.set", "cloud_agents.secret.set"]);
    for (const text of [JSON.stringify(created), JSON.stringify(forProject), JSON.stringify(stored), JSON.stringify(audits)]) {
      expect(text).not.toContain(ORG_VALUE);
      expect(text).not.toContain(PROJECT_VALUE);
    }

    // Presence (the MCP preflight of a Cursor or Devin launch): the project's or the organization's, read without a use.
    expect(await orgSecretExists(orgId, project.id, "ACME_TOKEN")).toBe(true);
    expect(await orgSecretExists(orgId, otherProject.id, "ACME_TOKEN")).toBe(true);
    expect(await orgSecretExists(orgId, project.id, "NOT_SET")).toBe(false);
    expect(await orgSecretExists(randomUUID(), project.id, "ACME_TOKEN")).toBe(false);
    const unread = await db.select().from(schema.cloudAgentSecrets).where(eq(schema.cloudAgentSecrets.organizationId, orgId));
    expect(unread.map((row) => row.lastUsedAt)).toEqual([null, null]);

    // The project's value wins in its project; another project gets the organization's.
    expect(await readOrgSecretValue(orgId, project.id, "ACME_TOKEN", { codec: resolved.codec, now: new Date(clock) })).toBe(PROJECT_VALUE);
    expect(await readOrgSecretValue(orgId, otherProject.id, "ACME_TOKEN", { codec: resolved.codec })).toBe(ORG_VALUE);
    expect(await readOrgSecretValue(orgId, null, "ACME_TOKEN", { codec: resolved.codec })).toBe(ORG_VALUE);
    expect(await readOrgSecretValue(orgId, project.id, "NOT_SET", { codec: resolved.codec })).toBeNull();
    const [used] = await db.select().from(schema.cloudAgentSecrets).where(eq(schema.cloudAgentSecrets.id, scoped.payload.secret.id));
    expect(used!.lastUsedAt).not.toBeNull();

    expect(await errorCode(route("dev", "POST", ["secrets", scoped.payload.secret.id, "remove"]))).toBe("forbidden");
    const removed = await route("owner", "POST", ["secrets", scoped.payload.secret.id, "remove"]);
    expect(removed.payload.secret.name).toBe("ACME_TOKEN");
    expect(await readOrgSecretValue(orgId, project.id, "ACME_TOKEN", { codec: resolved.codec })).toBe(ORG_VALUE);
    expect(await errorCode(route("owner", "POST", ["secrets", scoped.payload.secret.id, "remove"]))).toBe("not_found");
  });

  test("a run with secrets: missing before any provider call, unreachable hosts refused, then added to the vault", async () => {
    await deployCloudAgent(ctx("owner"), { project: project.slug, agent: "billing" });
    const before = state.calls.length;
    const missing = await startCloudRun(ctx("dev"), { project: project.slug, agent: "billing", prompt: "Bill." }).catch((error: unknown) => error);
    expect(isCloudAgentsError(missing, "cloud_secret_missing")).toBe(true);
    expect((missing as { details?: Record<string, unknown> }).details).toMatchObject({ missing: ["BILLING_KEY"] });
    expect(callsOf("createVault", before)).toHaveLength(0);
    expect(await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.organizationId, orgId))).toHaveLength(0);

    await route("owner", "POST", ["secrets"], { name: "BILLING_KEY", value: BILLING_VALUE, allowedHosts: ["api.other.test"] });
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "billing", prompt: "Bill." }))).toBe("validation_failed");
    expect(callsOf("createVault", before)).toHaveLength(0);

    await route("owner", "POST", ["secrets"], { name: "BILLING_KEY", value: BILLING_VALUE, allowedHosts: ["api.billing.test"] });
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "billing", prompt: "Bill." });
    expect(run.status).toBe("running");
    const row = await runRow(run.id);
    const vault = state.vaults.get(row.providerVaultId!)!;
    expect([...vault.secrets.values()]).toEqual([{ name: "BILLING_KEY", value: BILLING_VALUE, hosts: ["api.billing.test"] }]);
    expect(JSON.stringify(callsOf("addEgressSecret", before))).not.toContain(BILLING_VALUE);
    const [secret] = await db.select().from(schema.cloudAgentSecrets).where(and(eq(schema.cloudAgentSecrets.organizationId, orgId), eq(schema.cloudAgentSecrets.name, "BILLING_KEY")));
    expect(secret!.lastUsedAt).not.toBeNull();

    // A provider without egress secrets fails the launch and cleans up the vault.
    const liveVaults = () => [...state.vaults.values()].filter((vault) => !vault.deleted).length;
    const vaultsBefore = liveVaults();
    state.capabilities.egressSecrets = false;
    try {
      const refused = await startCloudRun(ctx("dev"), { project: project.slug, agent: "billing", prompt: "Bill again." }).catch((error: unknown) => error);
      expect(isCloudAgentsError(refused, "cloud_agent_provider_unsupported")).toBe(true);
      const failedRunId = (refused as { details?: { runId?: string } }).details?.runId;
      expect((await runRow(failedRunId!)).status).toBe("failed");
      expect(liveVaults()).toBe(vaultsBefore);
      expect(callsOf("createSession", before)).toHaveLength(1);
    } finally {
      state.capabilities.egressSecrets = true;
    }
  });

  test("secrets need placement cloud", async () => {
    expect(await errorCode(deployCloudAgent(ctx("owner"), { project: project.slug, agent: "hosted-billing" }))).toBe("cloud_agent_definition_invalid");
  });

  test("memory per agent: created by the first run, reused, counted, reset by an admin", async () => {
    const before = state.calls.length;
    const first = (await startCloudRun(ctx("dev"), { project: project.slug, agent: "rememberer", prompt: "Remember this." })).run;
    const stores = (await sessionOf(first.id)).memoryStores!;
    expect(stores).toHaveLength(1);
    expect(stores[0]).toMatchObject({ access: "read_write" });
    expect(stores[0]!.instructions).toContain("Never write credentials");
    const storeId = stores[0]!.storeId;
    expect(state.memoryStores.get(storeId)).toMatchObject({ archived: false, metadata: { ravi_organization: orgId, ravi_agent: first.agentId, ravi_scope: "agent" } });

    const second = (await startCloudRun(ctx("owner"), { project: project.slug, agent: "rememberer", prompt: "Again." })).run;
    expect((await sessionOf(second.id)).memoryStores!.map((store) => store.storeId)).toEqual([storeId]);
    expect(callsOf("createMemoryStore", before)).toHaveLength(1);

    const shown = await route("dev", "GET", ["agents", first.agentId]);
    expect(shown.payload.agent.memory).toEqual({ scope: "agent", storeCount: 1 });

    expect(await errorCode(route("dev", "POST", ["agents", first.agentId, "memory", "reset"]))).toBe("forbidden");
    const reset = await route("owner", "POST", ["agents", first.agentId, "memory", "reset"]);
    expect(reset.payload.memory).toEqual({ scope: "agent", storeCount: 0 });
    expect(state.memoryStores.get(storeId)!.archived).toBe(true);
    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, orgId), eq(schema.auditEvents.action, "cloud_agents.memory.reset")));
    expect(audit!.afterJson).toMatchObject({ archivedStores: 1 });

    const third = (await startCloudRun(ctx("dev"), { project: project.slug, agent: "rememberer", prompt: "Fresh start." })).run;
    const fresh = (await sessionOf(third.id)).memoryStores![0]!.storeId;
    expect(fresh).not.toBe(storeId);
  });

  test("memory per person: one store per person; concurrent first runs share one store", async () => {
    await deployCloudAgent(ctx("dev"), { project: project.slug, agent: "personal" });
    const [a, b] = await Promise.all([
      startCloudRun(ctx("dev"), { project: project.slug, agent: "personal", prompt: "One." }),
      startCloudRun(ctx("dev"), { project: project.slug, agent: "personal", prompt: "Two." }),
    ]);
    const devStore = (await sessionOf(a.run.id)).memoryStores![0]!.storeId;
    expect((await sessionOf(b.run.id)).memoryStores![0]!.storeId).toBe(devStore);
    const owner = (await startCloudRun(ctx("owner"), { project: project.slug, agent: "personal", prompt: "Mine." })).run;
    const ownerStore = (await sessionOf(owner.id)).memoryStores![0]!;
    expect(ownerStore.storeId).not.toBe(devStore);
    expect(ownerStore.instructions).toContain("person who started this run");
    expect(state.memoryStores.get(ownerStore.storeId)!.metadata).toMatchObject({ ravi_scope: "person", ravi_user: users.owner.id });

    const rows = await db
      .select()
      .from(schema.cloudAgentMemoryStores)
      .where(and(eq(schema.cloudAgentMemoryStores.agentId, a.run.agentId), isNull(schema.cloudAgentMemoryStores.archivedAt)));
    expect(rows.map((row) => row.userId).sort()).toEqual([users.owner.id, users.dev.id].sort());
    // A store made by the run that lost the race is archived at the provider.
    const active = [...state.memoryStores.entries()].filter(([, store]) => store.metadata.ravi_agent === a.run.agentId && !store.archived);
    expect(active.map(([id]) => id).sort()).toEqual([devStore, ownerStore.storeId].sort());
  });

  test("files: uploaded, mounted read-only, listed in the prompt and deleted when the run ends", async () => {
    const csv = "week,total\n42,1200\n";
    const { run } = await startCloudRun(ctx("dev"), {
      project: project.slug,
      agent: "plain",
      prompt: "Summarize the totals.",
      files: [
        { name: "data.csv", contentBase64: Buffer.from(csv).toString("base64"), mimeType: "text/csv" },
        { name: "../notes final.txt", contentBase64: Buffer.from("note").toString("base64") },
      ],
    });
    expect(run.files.map((file) => ({ name: file.name, size: file.size }))).toEqual([
      { name: "data.csv", size: csv.length },
      { name: "notes_final.txt", size: 4 },
    ]);
    const session = await sessionOf(run.id);
    expect(session.files).toEqual(run.files.map((file) => ({ fileId: file.fileId, mountPath: `/mnt/session/inputs/${file.name}` })));
    expect(session.sent[0]!.text).toBe(
      `Summarize the totals.\n\nFiles sent with this request, read-only:\n- /mnt/session/inputs/data.csv (${csv.length} bytes)\n- /mnt/session/inputs/notes_final.txt (4 bytes)`,
    );
    expect(Buffer.from(state.files.get(run.files[0]!.fileId)!.bytes).toString()).toBe(csv);
    expect(state.files.get(run.files[0]!.fileId)!.mimeType).toBe("text/csv");

    const finished = await finish(run.id);
    expect(finished.status).toBe("completed");
    for (const file of run.files) expect(state.files.get(file.fileId)!.deleted).toBe(true);
    const stored = (await runRow(run.id)).filesJson as unknown as { deletedAt?: string }[];
    expect(stored.every((file) => typeof file.deletedAt === "string")).toBe(true);
    const deletes = callsOf("deleteFile").length;
    await deleteRunFiles(await runRow(run.id), resolved);
    expect(callsOf("deleteFile")).toHaveLength(deletes);
    expect((await getCloudRun(ctx("dev"), run.id)).run.files).toHaveLength(2);
  });

  test("files: a failed upload deletes the ones already uploaded; oversized input never reaches the provider", async () => {
    const before = state.calls.length;
    const files = [
      { name: "first.txt", contentBase64: Buffer.from("a").toString("base64") },
      { name: "second.txt", contentBase64: Buffer.from("b").toString("base64") },
    ];
    // The second upload fails.
    const original = state.takeFailure.bind(state);
    let uploads = 0;
    state.takeFailure = (method) =>
      method === "uploadFile" && ++uploads === 2 ? new CloudProviderError("unavailable", "fake upload failure", 503) : original(method);
    try {
      expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "plain", prompt: "x", files }))).toBe("provider_error");
    } finally {
      state.takeFailure = original;
    }
    expect(callsOf("uploadFile", before)).toHaveLength(2);
    const first = [...state.files.values()].filter((file) => file.name === "first.txt");
    expect(first).toHaveLength(1);
    expect(first[0]!.deleted).toBe(true);
    expect(callsOf("createSession", before)).toHaveLength(0);

    const tooLarge = [{ name: "big.bin", contentBase64: Buffer.alloc(3 * 1024 * 1024 + 1).toString("base64") }];
    const calls = state.calls.length;
    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "plain", prompt: "x", files: tooLarge }))).toBe("validation_failed");
    expect(state.calls.length).toBe(calls);
  });

  test("outcomes: the definition's or the body's, sent after the message, evaluations saved", async () => {
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "grader", prompt: "Write the weekly report." });
    expect(run.outcome).toEqual({ rubric: "Has a table of totals.", maxIterations: 4, iterations: 0, lastResult: null, feedback: null });
    const session = await sessionOf(run.id);
    expect(session.sent.map((sent) => sent.type)).toEqual(["message", "define_outcome"]);
    expect(session.sent[1]).toMatchObject({ rubric: "Has a table of totals.", maxIterations: 4 });

    state.emit(session.id, [
      { kind: "status", status: "running", stopReason: null },
      { kind: "outcome", result: "needs_revision", iteration: 0, feedback: "The totals table is missing." },
    ]);
    clock += 15_000;
    await syncCloudRun(run.id, resolved, { minAgeMs: 0 });
    expect((await getCloudRun(ctx("dev"), run.id)).run.outcome).toEqual({
      rubric: "Has a table of totals.",
      maxIterations: 4,
      iterations: 1,
      lastResult: "needs_revision",
      feedback: "The totals table is missing.",
    });
    expect((await runRow(run.id)).status).toBe("running");

    state.emit(session.id, [{ kind: "outcome", result: "satisfied", iteration: 1, feedback: null }]);
    const done = await finish(run.id, "Report with totals.");
    expect(done.status).toBe("completed");
    expect((await getCloudRun(ctx("dev"), run.id)).run.outcome).toMatchObject({ iterations: 2, lastResult: "satisfied", feedback: null });

    const custom = (await startCloudRun(ctx("dev"), { project: project.slug, agent: "grader", prompt: "x", outcome: { rubric: "Two tables.", maxIterations: 2 } })).run;
    expect((await sessionOf(custom.id)).sent[1]).toMatchObject({ rubric: "Two tables.", maxIterations: 2 });
    const inherited = (await startCloudRun(ctx("dev"), { project: project.slug, agent: "grader", prompt: "x", outcome: { rubric: "One table." } })).run;
    expect(inherited.outcome).toMatchObject({ rubric: "One table.", maxIterations: 4 });
    const adHoc = (await startCloudRun(ctx("dev"), { project: project.slug, agent: "plain", prompt: "x", outcome: { rubric: "A list." } })).run;
    expect((await sessionOf(adHoc.id)).sent[1]).toMatchObject({ type: "define_outcome", rubric: "A list.", maxIterations: 3 });
    const none = (await startCloudRun(ctx("dev"), { project: project.slug, agent: "plain", prompt: "x" })).run;
    expect(none.outcome).toBeNull();
    expect((await sessionOf(none.id)).sent.map((sent) => sent.type)).toEqual(["message"]);

    expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "grader", prompt: "x", outcome: { rubric: "x", maxIterations: 9 } }))).toBe(
      "validation_failed",
    );
    state.capabilities.outcomes = false;
    try {
      expect(await errorCode(startCloudRun(ctx("dev"), { project: project.slug, agent: "grader", prompt: "x" }))).toBe("cloud_agent_provider_unsupported");
    } finally {
      state.capabilities.outcomes = true;
    }
  });
});
