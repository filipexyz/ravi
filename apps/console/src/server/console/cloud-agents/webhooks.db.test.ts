import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import { NextRequest } from "next/server";

import { POST as webhookPost } from "@/app/api/cloud-agents/webhooks/[token]/route";
import { db, schema } from "@/server/db";

import type { CloudContext, CloudDeps } from "./access";
import { setCloudCredential } from "./credential";
import { isCloudAgentsError } from "./errors";
import { FakeCloudProviderState, fakeCloudProviderFactory } from "./providers/fake";
import { getCloudRun, startCloudRun } from "./runs";
import { runCloudAgentsTick } from "./tick";
import {
  CLOUD_WEBHOOK_PATH,
  getCloudWebhook,
  handleCloudWebhookDelivery,
  removeCloudWebhookSecret,
  setCloudWebhookSecret,
  webhookRecentlySeen,
  webhookRoutes,
} from "./webhooks";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { testRole } from "@/server/console/authorization/test-helpers";

// Provider webhooks against a migrated Console database and the fake
// provider: the token and secret an admin manages, verified and deduped
// deliveries that sync a run at once, and the tick's slower cadence for an
// organization whose webhook delivers. Runs only with
// CLOUD_AGENTS_TEST_DATABASE_URL (and DATABASE_URL).
const url = process.env.CLOUD_AGENTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const orgSlug = `cloud-hook-${suffix}`;
const project = { id: randomUUID(), slug: `cloud-hook-p-${suffix}` };
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
} as const;
const FAKE_API_KEY = `sk-ant-fake-${"3".repeat(32)}`;
// Test-only signing secret: the shape of a provider's, no real value.
const SIGNING_SECRET = `whsec_${"A".repeat(32)}`;
let clock = Date.parse("2026-10-15T15:00:00.000Z");

const state = new FakeCloudProviderState();
state.webhookSecret = SIGNING_SECRET;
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
    throw error;
  }
  return "ok";
}

async function runRow(runId: string) {
  const [row] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} missing`);
  return row;
}

async function settingsRow() {
  const [row] = await db.select().from(schema.cloudAgentOrgSettings).where(eq(schema.cloudAgentOrgSettings.organizationId, orgId)).limit(1);
  return row ?? null;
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

describeDb("cloud agents provider webhooks (db, fake provider)", () => {
  let token = "";
  const tasks: (() => Promise<void>)[] = [];
  const deliveryDeps = { ...cloudDeps, runLater: (task: () => Promise<void>) => void tasks.push(task) };
  const deliver = (event: { id: string; type: string; resource?: string | null }, signature = "fake-valid", at = token) =>
    handleCloudWebhookDelivery(
      {
        token: at,
        rawBody: JSON.stringify({ id: event.id, data: { type: event.type, id: event.resource ?? undefined } }),
        headers: { "webhook-signature": signature, "content-type": "application/json" },
        requestId: `req-${randomUUID()}`,
      },
      deliveryDeps,
    );
  const runTasks = async () => {
    for (const task of tasks.splice(0)) await task();
  };

  beforeAll(async () => {
    const all = Object.entries(users);
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: `cloud-hook-${suffix}-${label}@example.test`, displayName: label })));
    await db.insert(schema.organizations).values({ id: orgId, slug: orgSlug, name: "Cloud webhook test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds(all.map(([, user]) => ({ organizationId: orgId, userId: user.id, role: user.role }))));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgId, slug: project.slug, name: "Cloud webhook project" });
    await publishAgent("watcher", { "AGENTS.md": "# Watcher\n\nWatch the queue.\n", "agent.json": JSON.stringify({ cloud: { budgetUsd: 2 } }) });
    await setCloudCredential(ctx("owner"), { provider: "anthropic", apiKey: FAKE_API_KEY });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("the URL is for owners and admins, created on their first read and stable after", async () => {
    expect(await getCloudWebhook(ctx("dev"))).toEqual({ url: null, configured: false, lastEventAt: null });
    expect(await settingsRow()).toBeNull();

    const first = await webhookRoutes(ctx("owner"), "GET", ["credential", "webhook"], {}, new URLSearchParams());
    expect(first?.kind).toBe("json");
    const webhook = (first as { payload: { webhook: { url: string | null; configured: boolean } } }).payload.webhook;
    expect(webhook.configured).toBe(false);
    expect(webhook.url).toMatch(new RegExp(`^https://[^/]+${CLOUD_WEBHOOK_PATH}/[A-Za-z0-9_-]{43}$`));
    token = webhook.url!.split("/").pop()!;
    expect((await settingsRow())?.webhookToken).toBe(token);
    expect((await getCloudWebhook(ctx("owner"))).url).toBe(webhook.url);
    // A developer still never sees the token.
    expect((await getCloudWebhook(ctx("dev"))).url).toBeNull();
    // Other paths are not this group's.
    expect(await webhookRoutes(ctx("owner"), "GET", ["credential"], {}, new URLSearchParams())).toBeNull();
    expect(await webhookRoutes(ctx("owner"), "DELETE", ["credential", "webhook"], {}, new URLSearchParams())).toBeNull();
  });

  test("only owners and admins store the secret; it is kept encrypted and never returned", async () => {
    expect(await errorCode(setCloudWebhookSecret(ctx("dev"), { secret: SIGNING_SECRET }))).toBe("forbidden");
    expect(await errorCode(removeCloudWebhookSecret(ctx("dev")))).toBe("forbidden");
    expect(await errorCode(setCloudWebhookSecret(ctx("owner"), {}))).toBe("validation_failed");
    expect(await errorCode(setCloudWebhookSecret(ctx("owner"), { secret: SIGNING_SECRET, extra: true }))).toBe("validation_failed");
    expect(await errorCode(setCloudWebhookSecret(ctx("owner"), { secret: "not-a-secret" }))).toBe("validation_failed");
    expect(await settingsRow()).toMatchObject({ webhookSecretEncrypted: null });

    const saved = await webhookRoutes(ctx("owner"), "POST", ["credential", "webhook"], { secret: SIGNING_SECRET }, new URLSearchParams());
    const webhook = (saved as { payload: { webhook: Record<string, unknown> } }).payload.webhook;
    expect(webhook).toEqual({ url: expect.stringContaining(token), configured: true, lastEventAt: null });
    expect(JSON.stringify(saved)).not.toContain(SIGNING_SECRET);
    const row = await settingsRow();
    expect(row?.webhookToken).toBe(token);
    expect(row?.webhookSecretEncrypted).toBeTruthy();
    expect(row?.webhookSecretEncrypted).not.toContain(SIGNING_SECRET.slice(6));
    expect((await getCloudWebhook(ctx("dev"))).configured).toBe(true);

    const audits = await db
      .select({ action: schema.auditEvents.action })
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, orgId), sql`${schema.auditEvents.action} like 'cloud_agents.webhook.%'`));
    expect(audits.map((audit) => audit.action)).toEqual(["cloud_agents.webhook.secret_set"]);
  });

  test("deliveries: unknown token, bad signature, then a verified session event syncs its run once", async () => {
    expect(await errorCode(deliver({ id: "evt_x", type: "session.status_idle" }, "fake-valid", "short"))).toBe("not_found");
    expect(await errorCode(deliver({ id: "evt_x", type: "session.status_idle" }, "fake-valid", randomBytes(32).toString("base64url")))).toBe("not_found");
    expect(await errorCode(deliver({ id: "evt_x", type: "session.status_idle" }, "forged"))).toBe("cloud_webhook_invalid");
    // A bad signature says nothing about the organization's key.
    const [credential] = await db.select().from(schema.cloudAgentCredentials).where(eq(schema.cloudAgentCredentials.organizationId, orgId));
    expect(credential?.status).toBe("active");
    // Nothing of an unverified delivery is kept.
    expect((await settingsRow())?.webhookLastEventAt).toBeNull();
    expect(await db.select().from(schema.cloudAgentWebhookEvents).where(eq(schema.cloudAgentWebhookEvents.organizationId, orgId))).toHaveLength(0);
    expect(await webhookRecentlySeen(orgId, new Date(clock))).toBe(false);

    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "watcher", prompt: "Watch." });
    const sessionId = (await runRow(run.id)).providerSessionId!;
    state.emit(sessionId, [
      { kind: "message", role: "agent", text: "All quiet." },
      { kind: "status", status: "idle", stopReason: { type: "end_turn" } },
    ]);
    clock += 1_000;
    expect(await deliver({ id: "evt_1", type: "session.status_idle", resource: sessionId })).toEqual({ status: 204, outcome: "synced", runId: run.id });
    expect((await runRow(run.id)).status).not.toBe("completed");
    expect(tasks).toHaveLength(1);
    await runTasks();
    expect((await runRow(run.id)).status).toBe("completed");

    expect(await deliver({ id: "evt_1", type: "session.status_idle", resource: sessionId })).toEqual({ status: 204, outcome: "duplicate", runId: null });
    expect(await deliver({ id: "evt_2", type: "session.status_idle", resource: "sesn_unknown" })).toEqual({ status: 204, outcome: "unknown_session", runId: null });
    expect(await deliver({ id: "evt_3", type: "agent.updated", resource: sessionId })).toEqual({ status: 204, outcome: "ignored", runId: null });
    expect(tasks).toHaveLength(0);
    const events = await db.select().from(schema.cloudAgentWebhookEvents).where(eq(schema.cloudAgentWebhookEvents.organizationId, orgId));
    expect(events.map((event) => event.eventId).sort()).toEqual(["evt_1", "evt_2", "evt_3"]);

    expect((await settingsRow())?.webhookLastEventAt?.getTime()).toBe(clock);
    expect((await getCloudWebhook(ctx("owner"))).lastEventAt).toBe(new Date(clock).toISOString());
    expect(await webhookRecentlySeen(orgId, new Date(clock + 29 * 60_000))).toBe(true);
    expect(await webhookRecentlySeen(orgId, new Date(clock + 31 * 60_000))).toBe(false);
  });

  test("tick: a live webhook syncs its organization's active runs only every 5 minutes", async () => {
    const { run } = await startCloudRun(ctx("dev"), { project: project.slug, agent: "watcher", prompt: "Keep watching." });
    clock += 15_000;
    expect((await getCloudRun(ctx("dev"), run.id)).run.status).toBe("running");
    const syncedAgo = async (ms: number) => {
      await db
        .update(schema.cloudAgentRuns)
        .set({ lastSyncedAt: new Date(clock - ms) })
        .where(eq(schema.cloudAgentRuns.id, run.id));
    };
    const lastSynced = async () => (await runRow(run.id)).lastSyncedAt?.getTime();

    // The webhook delivered a moment ago: a run synced a minute ago waits.
    expect((await deliver({ id: "evt_live", type: "session.status_running", resource: (await runRow(run.id)).providerSessionId })).outcome).toBe("synced");
    tasks.splice(0);
    await syncedAgo(60_000);
    await runCloudAgentsTick(cloudDeps);
    expect(await lastSynced()).toBe(clock - 60_000);

    // Past 5 minutes it syncs again.
    clock += 5 * 60_000;
    await runCloudAgentsTick(cloudDeps);
    expect(await lastSynced()).toBe(clock);

    // Without a secret the webhook is not live: every pass syncs.
    await removeCloudWebhookSecret(ctx("owner"));
    expect(await settingsRow()).toMatchObject({ webhookToken: token, webhookSecretEncrypted: null, webhookLastEventAt: null });
    expect(await webhookRecentlySeen(orgId, new Date(clock))).toBe(false);
    await syncedAgo(60_000);
    await runCloudAgentsTick(cloudDeps);
    expect(await lastSynced()).toBe(clock);
    // And deliveries are refused.
    expect(await errorCode(deliver({ id: "evt_late", type: "session.status_idle" }))).toBe("not_found");
  });

  test("the public route answers 404 for an unknown address and 413 for a large body, never a redirect", async () => {
    const post = (at: string, body: string, headers: Record<string, string> = {}) =>
      webhookPost(new NextRequest(`https://console.ravi.bot${CLOUD_WEBHOOK_PATH}/${at}`, { method: "POST", body, headers }), {
        params: Promise.resolve({ token: at }),
      });
    const unknown = await post(randomBytes(32).toString("base64url"), JSON.stringify({ id: "evt_404", data: { type: "session.status_idle" } }));
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("not_found");

    const large = await post(token, "x".repeat(300 * 1024));
    expect(large.status).toBe(413);
  });
});
