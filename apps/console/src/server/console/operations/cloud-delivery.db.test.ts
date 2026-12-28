import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import type { CloudContext, CloudDeps } from "@/server/console/cloud-agents/access";
import { setCloudCredential } from "@/server/console/cloud-agents/credential";
import { deployCloudAgent } from "@/server/console/cloud-agents/deploy";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "@/server/console/cloud-agents/providers/fake";
import { inCloudRunScope } from "@/server/console/run-scope";
import { startCloudRun } from "@/server/console/cloud-agents/runs";
import { db, schema } from "@/server/db";

import { CHANNELS_DELIVER_OPERATION_ID, CLOUD_DELIVERY_MESSAGE_EVENT } from "./cloud-delivery";
import { runOperation } from "./registry";
import type { OperationActor } from "./types";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { testRole } from "@/server/console/authorization/test-helpers";

// The cloud delivery operation against a migrated Console database: posting into a run's conversation, inside a cloud run's project.
// It needs the cloud-agents module (runs, their delivery installation), so it belongs to it. The open product operations an agent run
// calls (notify a member, reply to a page comment, fill an agent column) have their own suite, `agent-product.db.test.ts`, which the
// open distribution runs. Runs only with CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL).
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

type J = any;
const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const project = { id: randomUUID(), slug: `cpo-p-${suffix}` };
const otherProject = { id: randomUUID(), slug: `cpo-o-${suffix}` };
const siteId = randomUUID();
const installationId = randomUUID();
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  viewer: { id: randomUUID(), role: "viewer" },
  outsider: { id: randomUUID(), role: "owner" },
} as const;
const emailOf = (label: keyof typeof users) => `cpo-${suffix}-${label}@example.test`;
const FAKE_API_KEY = `sk-ant-fake-${"0".repeat(32)}`;
const state = new FakeCloudProviderState();
const env = { RAVI_CLOUD_AGENTS_KEY: randomBytes(32).toString("base64"), RAVI_MCP_BASE_URL: "https://mcp.test.invalid" } as unknown as NodeJS.ProcessEnv;
const cloudDeps: CloudDeps = {
  providerFactory: fakeCloudProviderFactory(state),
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

function actor(user: keyof typeof users, overrides: Partial<OperationActor> = {}): OperationActor {
  return {
    kind: "member",
    organizationId: orgId,
    userId: users[user].id,
    email: emailOf(user),
    orgRole: testRole(users[user].role),
    surface: "mcp",
    requestId: `req-${randomUUID()}`,
    site: null,
    pagesSessionId: null,
    ...overrides,
  };
}

const bound = (user: keyof typeof users = "dev") => actor(user, { boundProjectId: project.id });

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConsoleApiError);
    return (error as ConsoleApiError).payload;
  }
  throw new Error("expected a rejection");
}

function write(id: string, who: OperationActor, input: Record<string, unknown>, seed: string) {
  return runOperation({ id, actor: who, input, confirmed: true, idempotencySeed: seed });
}

async function publishAgent(slug: string) {
  const itemId = randomUUID();
  const versionId = randomUUID();
  const files = { "AGENTS.md": `# ${slug}\n`, "agent.json": JSON.stringify({ cloud: { budgetUsd: 1 } }) };
  const entries = Object.entries(files);
  await db.insert(schema.libraryItems).values({ id: itemId, organizationId: orgId, projectId: project.id, kind: "agent", slug, name: slug, description: slug });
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

describeDb("cloud delivery operation (db)", () => {
  const runs: Record<string, string> = {};

  beforeAll(async () => {
    const all = Object.entries(users) as [keyof typeof users, (typeof users)[keyof typeof users]][];
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: emailOf(label), displayName: label })));
    await db.insert(schema.organizations).values([
      { id: orgId, slug: `cpo-${suffix}`, name: "Cloud product ops test" },
      { id: otherOrgId, slug: `cpo-x-${suffix}`, name: "Other org" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      ...all.filter(([label]) => label !== "outsider").map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role })),
      { organizationId: otherOrgId, userId: users.outsider.id, role: "owner" },
    ]));
    await db.insert(schema.projects).values([
      { id: project.id, organizationId: orgId, slug: project.slug, name: "Ops" },
      { id: otherProject.id, organizationId: orgId, slug: otherProject.slug, name: "Other" },
    ]);
    await db.insert(schema.projectMemberships).values(await withRoleIds({ projectId: project.id, userId: users.viewer.id, role: "viewer" }));
    await db.insert(schema.pageSites).values({ id: siteId, organizationId: orgId, projectId: project.id, slug: `cpo-${suffix}`, defaultHostname: `cpo-${suffix}.ravi.page.test` });
    await db.insert(schema.localInstallations).values({ id: installationId, organizationId: orgId, userId: users.dev.id, name: "dev laptop" });
    await publishAgent("helper");
    await setCloudCredential(ctx("owner"), { provider: "anthropic", apiKey: FAKE_API_KEY });
    await deployCloudAgent(ctx("dev"), { project: project.slug, agent: "helper" });
    const start = async (delivery: Record<string, unknown> | null, user: keyof typeof users = "dev") =>
      (await startCloudRun(ctx(user), { project: project.slug, agent: "helper", prompt: "Help" }, { delivery: delivery as never })).run.id;
    runs.chat = await start({ kind: "session", installationId, sessionName: "main", chat: { channel: "whatsapp", chatId: "group-1" } });
    runs.chat2 = await start({ kind: "session", installationId, sessionName: "other" });
    runs.console = await start({ kind: "none" });
    runs.owners = await start({ kind: "session", installationId, sessionName: "main" }, "owner");
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgId}::uuid, ${otherOrgId}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("channels.deliver records one message for the run's delivery installation", async () => {
    const scope = (...ids: string[]) => ({ runIds: ids, projectId: project.id });
    const deliver = (who: OperationActor, runIds: string[], seed: string, text = "Done: the report is ready.") =>
      inCloudRunScope(scope(...runIds), () => write(CHANNELS_DELIVER_OPERATION_ID, who, { text, to: "origin" }, seed));

    const result = await deliver(bound(), [runs.chat!], "cloud:req-1");
    expect(result.output).toMatchObject({ delivered: { runId: runs.chat, installationId, sessionName: "main" } });
    await deliver(bound(), [runs.chat!], "cloud:req-1");
    const items = await db
      .select()
      .from(schema.agentInboxItems)
      .where(and(eq(schema.agentInboxItems.organizationId, orgId), eq(schema.agentInboxItems.eventType, CLOUD_DELIVERY_MESSAGE_EVENT)));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ category: "cloud_agents", targetType: "local_installation", targetId: installationId, projectId: project.id, actorType: "agent" });
    expect(items[0]!.payloadJson).toMatchObject({
      runId: runs.chat,
      agentName: "helper",
      projectId: project.id,
      text: "Done: the report is ready.",
      to: "origin",
      delivery: { kind: "session", installationId, sessionName: "main", chat: { channel: "whatsapp", chatId: "group-1" } },
    });

    // No conversation, or not this person's run, or outside a run's call: refused.
    expect(await rejection(deliver(bound(), [runs.console!], "cloud:req-2"))).toMatchObject({ error: "operation_forbidden" });
    expect(await rejection(deliver(bound(), [runs.owners!], "cloud:req-3"))).toMatchObject({ error: "operation_forbidden" });
    expect(await rejection(write(CHANNELS_DELIVER_OPERATION_ID, bound(), { text: "x" }, "cloud:req-4"))).toMatchObject({ error: "operation_forbidden" });
    expect(await rejection(deliver(actor("dev"), [runs.chat!], "mcp:req-5"))).toMatchObject({ error: "operation_forbidden" });

    // Two possible runs: the consumed approval names the one.
    expect(await rejection(deliver(bound(), [runs.chat!, runs.chat2!], "cloud:req-6"))).toMatchObject({ error: "operation_forbidden" });
    const [approval] = await db
      .insert(schema.cloudAgentApprovals)
      .values({ runId: runs.chat2!, organizationId: orgId, providerEventId: `evt-${suffix}`, toolName: "ravi_channels_deliver", inputHash: "h", status: "approved", expiresAt: new Date(Date.now() + 60_000) })
      .returning();
    const narrowed = await deliver(bound(), [runs.chat!, runs.chat2!], `cloud:${approval!.id}`, "Second");
    expect(narrowed.output).toMatchObject({ delivered: { runId: runs.chat2, sessionName: "other" } });
  });
});
