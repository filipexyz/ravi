import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import { basesCallerFromConsoleWorkspace, type BasesCaller } from "@/server/console/bases/context";
import { handleBasesRequest } from "@/server/console/bases/http";
import { inCloudRunScope } from "@/server/console/run-scope";
import { db, schema } from "@/server/db";

import { agentProductOperations, BASES_AGENT_FILL_OPERATION_ID, INBOX_NOTIFY_OPERATION_ID, PAGES_COMMENTS_REPLY_OPERATION_ID } from "./agent-product";
import { runOperation } from "./registry";
import type { OperationActor } from "./types";
import { withRoleIds, testRole } from "@/server/console/authorization/test-helpers";

// The open product operations of an agent run against a migrated Console database: notifying a member, replying to a page comment and
// filling an agent column, as the person and inside the project of the run that calls (a project-bound actor, in a run scope). They
// need no cloud module: this suite belongs to open code, and the open distribution runs it after the cloud-agents module is pruned
// (plan A3b, PR 6), when it is the only proof against a database that "Mail, Bases, Pages and inbox stay the same". The run is an id
// the call is made for (`run-scope.ts`): nothing here reads a run row. Runs only with BASES_TEST_DATABASE_URL (and DATABASE_URL).
const url = process.env.BASES_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

type J = any;
const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const project = { id: randomUUID(), slug: `apo-p-${suffix}` };
const otherProject = { id: randomUUID(), slug: `apo-o-${suffix}` };
const siteId = randomUUID();
/** The run the calls are made for: the scope only carries its id. */
const RUN = randomUUID();
const users = {
  owner: { id: randomUUID(), role: "owner" },
  dev: { id: randomUUID(), role: "developer" },
  viewer: { id: randomUUID(), role: "viewer" },
  outsider: { id: randomUUID(), role: "owner" },
} as const;
const emailOf = (label: keyof typeof users) => `apo-${suffix}-${label}@example.test`;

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

/** What a run token calls with: the person who started the run, bound to the project of the run. */
const bound = (user: keyof typeof users = "dev") => actor(user, { boundProjectId: project.id });

const inRun = <T>(fn: () => T) => inCloudRunScope({ runIds: [RUN], projectId: project.id }, fn);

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

describeDb("agent product operations (db)", () => {
  beforeAll(async () => {
    const all = Object.entries(users) as [keyof typeof users, (typeof users)[keyof typeof users]][];
    await db.insert(schema.users).values(all.map(([label, user]) => ({ id: user.id, primaryEmail: emailOf(label), displayName: label })));
    await db.insert(schema.organizations).values([
      { id: orgId, slug: `apo-${suffix}`, name: "Agent product ops test" },
      { id: otherOrgId, slug: `apo-x-${suffix}`, name: "Other org" },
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
    await db.insert(schema.pageSites).values({ id: siteId, organizationId: orgId, projectId: project.id, slug: `apo-${suffix}`, defaultHostname: `apo-${suffix}.servico.example.test` });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgId}::uuid, ${otherOrgId}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users).map((user) => user.id)));
  });

  test("inbox.notify reaches a member who can read the project", async () => {
    const result = await inRun(() =>
      write(INBOX_NOTIFY_OPERATION_ID, bound(), { project: project.slug, email: emailOf("viewer").toUpperCase(), title: "Report ready", summary: "See it", link: "https://apo.servico.example.test/r" }, "cloud:n1"),
    );
    expect(result.output).toMatchObject({ notified: { userId: users.viewer.id } });
    const items = () =>
      db
        .select()
        .from(schema.agentInboxItems)
        .where(and(eq(schema.agentInboxItems.organizationId, orgId), eq(schema.agentInboxItems.targetId, users.viewer.id), eq(schema.agentInboxItems.eventType, "notifications.member.notified")));
    const [item] = await items();
    expect(item).toMatchObject({ category: "notifications", targetType: "user", title: "Report ready", summary: "See it", actorType: "agent", actorId: users.dev.id });
    expect((item!.payloadJson as J).link).toBe("https://apo.servico.example.test/r");
    expect((item!.payloadJson as J).cloudRunIds).toEqual([RUN]);
    // The same person's own call, outside any run, says a user wrote it and names no run.
    await write(INBOX_NOTIFY_OPERATION_ID, actor("dev"), { project: project.slug, userId: users.viewer.id, title: "By hand", summary: "Not a run" }, "mcp:n0");
    const own = (await items()).find((candidate) => candidate.title === "By hand");
    expect(own).toMatchObject({ actorType: "user", actorId: users.dev.id });
    expect((own!.payloadJson as J).cloudRunIds).toBeUndefined();
    // Someone who cannot read the project, another project of the run's organization, and a link that is no URL: refused.
    expect(await rejection(write(INBOX_NOTIFY_OPERATION_ID, bound(), { project: project.slug, userId: users.outsider.id, title: "x", summary: "y" }, "cloud:n2"))).toMatchObject({
      error: "payload_invalid",
    });
    expect(await rejection(write(INBOX_NOTIFY_OPERATION_ID, bound(), { project: otherProject.slug, userId: users.owner.id, title: "x", summary: "y" }, "cloud:n3"))).toMatchObject({
      error: "operation_forbidden",
    });
    expect(await rejection(write(INBOX_NOTIFY_OPERATION_ID, bound(), { project: project.slug, userId: users.owner.id, title: "x", summary: "y", link: "javascript:alert(1)" }, "cloud:n4"))).toMatchObject({
      error: "payload_invalid",
    });
  });

  test("pages.comments.reply answers an open comment of the project, once per confirmation", async () => {
    const [comment] = await db
      .insert(schema.pageComments)
      .values({ organizationId: orgId, projectId: project.id, siteId, path: "/report", body: "Is this final?", createdByUserId: users.viewer.id, targetJson: { selector: "#chart" } })
      .returning();
    const emitted: unknown[] = [];
    const handler = agentProductOperations({ emitCommentCreated: async (input) => (emitted.push(input), null) }).find(
      (candidate) => candidate.definition.id === PAGES_COMMENTS_REPLY_OPERATION_ID,
    )!;
    const reply = (who: OperationActor, input: Record<string, unknown>, seed: string) => inRun(() => handler.run({ actor: who, input, idempotencySeed: seed }));

    const first = (await reply(bound(), { project: project.slug, commentId: comment!.id, body: "Yes, final." }, "cloud:c1")) as J;
    expect(first).toMatchObject({ idempotentReplay: false, comment: { parentId: comment!.id, path: "/report", body: "Yes, final.", siteId } });
    expect((await reply(bound(), { project: project.slug, commentId: comment!.id, body: "Yes, final." }, "cloud:c1")) as J).toMatchObject({
      idempotentReplay: true,
      comment: { id: first.comment.id },
    });
    const [stored] = await db.select().from(schema.pageComments).where(eq(schema.pageComments.id, first.comment.id));
    expect(stored).toMatchObject({ createdByUserId: users.dev.id, status: "open", targetJson: { selector: "#chart" } });
    expect(stored!.metadataJson).toMatchObject({ parentId: comment!.id, source: "ravi_operation", cloudRunIds: [RUN] });
    expect(emitted).toEqual([{ commentId: first.comment.id, host: `apo-${suffix}.servico.example.test`, requestId: expect.any(String) }]);
    const audits = await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.targetId, first.comment.id), eq(schema.auditEvents.action, "page_comment.replied")));
    expect(audits).toHaveLength(1);

    await db.update(schema.pageComments).set({ status: "resolved" }).where(eq(schema.pageComments.id, comment!.id));
    expect(await rejection(reply(bound(), { project: project.slug, commentId: comment!.id, body: "Again" }, "cloud:c2"))).toMatchObject({ error: "comment_not_found" });
    expect(await rejection(reply(bound(), { project: otherProject.slug, commentId: comment!.id, body: "Again" }, "cloud:c3"))).toMatchObject({ error: "operation_forbidden" });
  });

  test("bases.rows.agent_fill stores the agent value for the row's current inputs", async () => {
    const caller: BasesCaller = basesCallerFromConsoleWorkspace(
      { mode: "workos", user: { id: users.owner.id, primaryEmail: emailOf("owner") }, organization: { id: orgId }, membership: { role: testRole("owner") } } as never,
      randomUUID(),
    );
    const bases = async (method: string, path: string, body: unknown) =>
      (
        await handleBasesRequest({ caller, workspace: null, method, projectRef: project.slug, segments: path.split("/").filter(Boolean), body, searchParams: new URLSearchParams(), idempotencyKey: null })
      ).payload as J;
    await bases("POST", "", {
      slug: "leads",
      name: "Leads",
      properties: [
        { key: "name", name: "Name", type: "text" },
        { key: "summary", name: "Summary", type: "agent", config: { instructions: "Summarize", inputs: ["name"], output: "text", agent: "helper" } },
      ],
    });
    const row = (await bases("POST", "leads/rows", { values: { name: "Acme" }, idempotencyKey: `row-${suffix}-1` })).row;
    const input = { project: project.slug, baseId: "leads", rowId: row.rowId, propertyId: "summary", value: "A big lead." };
    const filled = await inRun(() => write(BASES_AGENT_FILL_OPERATION_ID, bound(), input, "cloud:f1"));
    expect((filled.output as J).row.values.summary).toMatchObject({ state: "done", value: "A big lead." });
    expect((filled.output as J).idempotentReplay).toBe(false);
    const replay = await write(BASES_AGENT_FILL_OPERATION_ID, bound(), input, "cloud:f1");
    expect((replay.output as J).idempotentReplay).toBe(true);
    expect(await rejection(write(BASES_AGENT_FILL_OPERATION_ID, bound(), { ...input, inputsHash: "0000000000000000" }, "cloud:f2"))).toMatchObject({ error: "agent_stale" });
    expect(await rejection(write(BASES_AGENT_FILL_OPERATION_ID, actor("viewer"), input, "mcp:f3"))).toMatchObject({ error: "operation_forbidden" });
    // A call bound to another project (a run of that project) never fills this project's row, by name or by id.
    const elsewhere = actor("dev", { boundProjectId: otherProject.id });
    expect(await rejection(write(BASES_AGENT_FILL_OPERATION_ID, elsewhere, input, "cloud:f4"))).toMatchObject({ error: "operation_forbidden" });
    expect(await rejection(write(BASES_AGENT_FILL_OPERATION_ID, elsewhere, { ...input, project: project.id }, "cloud:f5"))).toMatchObject({ error: "operation_forbidden" });
  });
});
