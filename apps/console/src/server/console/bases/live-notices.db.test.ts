import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import { withRoleIds, testRole } from "@/server/console/authorization/test-helpers";
import { db, schema } from "@/server/db";

import { basesCallerForPagesViewer, basesCallerFromConsoleWorkspace } from "./context";
import { viewLiveTargetForCaller } from "./for-caller";
import { handleBasesRequest } from "./http";

// `console/pages/live-views`: every writer of a base posts one "changed" notice to the Pages Worker after its
// transaction commits, a view edit posts "view.changed", and a post that fails or hangs never fails the write. Runs
// only with BASES_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; it makes its own
// organization, user and project and deletes them afterwards.
const url = process.env.BASES_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

type J = any;
type Res = { status: number; body: J };

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const projectId = randomUUID();
const slug = `live-${suffix}`;
const siteA = randomUUID();
const siteB = randomUUID();
const owner = { id: randomUUID(), email: `live-notices-${suffix}@example.test` };

const consoleCaller = () =>
  basesCallerFromConsoleWorkspace(
    {
      mode: "workos",
      user: { id: owner.id, primaryEmail: owner.email },
      organization: { id: orgId },
      membership: { role: testRole("owner") },
    } as unknown as Parameters<typeof basesCallerFromConsoleWorkspace>[0],
    randomUUID(),
  );

let keySeq = 0;
const idem = (label = "op") => `${label}-${suffix}-${(keySeq += 1)}`;

async function call(method: string, path: string, body: unknown = {}, options: { idempotencyKey?: string } = {}): Promise<Res> {
  try {
    const result = await handleBasesRequest({
      caller: consoleCaller(),
      workspace: null,
      method,
      projectRef: slug,
      segments: path.split("/").filter(Boolean),
      body,
      searchParams: new URLSearchParams(""),
      idempotencyKey: options.idempotencyKey ?? null,
    });
    return { status: result.status, body: JSON.parse(JSON.stringify(result.payload)) };
  } catch (error) {
    if (error instanceof ConsoleApiError) return { status: error.status, body: error.payload };
    throw error;
  }
}

function ok(res: Res, status = 200) {
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

type Posted = { url: string; authorization: string | null; body: Record<string, unknown> };

describeDb("live notices after writes (db)", () => {
  const realFetch = globalThis.fetch;
  const savedEnv = {
    origin: process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN,
    token: process.env.RAVI_PAGES_CONTROL_TOKEN,
  };
  let posted: Posted[] = [];
  let behavior: "ok" | "refuse" | "throw" | "hang" = "ok";
  let base: J;
  let rows: J[] = [];
  let view: J;

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    posted.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    if (behavior === "throw") throw new Error("connect ECONNREFUSED");
    if (behavior === "refuse") return new Response("no", { status: 503 });
    if (behavior === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  /** What `run` posted, minus nothing: the test says exactly how many notices a write made. */
  async function posts<T>(run: () => Promise<T>): Promise<{ result: T; notices: Array<Record<string, unknown>> }> {
    posted = [];
    const result = await run();
    return { result, notices: posted.map((entry) => entry.body) };
  }

  const changed = () => [{ type: "changed", baseId: base.id }];

  beforeAll(async () => {
    process.env.RAVI_PAGES_CONTROL_TOKEN = "live-notices-token";
    await db.insert(schema.users).values({ id: owner.id, primaryEmail: owner.email, displayName: "Live Owner" });
    await db.insert(schema.organizations).values({ id: orgId, slug: `live-${suffix}-org`, name: "Live notices test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds([{ organizationId: orgId, userId: owner.id, role: "owner" }]));
    await db.insert(schema.projects).values({ id: projectId, organizationId: orgId, slug, name: "Live" });
    await db.insert(schema.pageSites).values([
      { id: siteA, organizationId: orgId, projectId, slug: `ln-a-${suffix}`, defaultHostname: `ln-a-${suffix}.pages.example.test` },
      { id: siteB, organizationId: orgId, projectId, slug: `ln-b-${suffix}`, defaultHostname: `ln-b-${suffix}.pages.example.test` },
    ]);
    base = ok(
      await call("POST", "", {
        slug: "deals",
        name: "Deals",
        properties: [
          { key: "name", name: "Name", type: "text", required: true },
          { key: "amount", name: "Amount", type: "text" },
          { key: "summary", name: "Summary", type: "agent", config: { instructions: "Resume", inputs: ["name"], output: "text", agent: "resumidor" } },
        ],
      }),
      201,
    );
    view = base.views[0];
  });

  beforeEach(() => {
    process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = "https://pages-worker.example.test";
    globalThis.fetch = fakeFetch;
    behavior = "ok";
    posted = [];
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (savedEnv.origin === undefined) delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    else process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = savedEnv.origin;
    if (savedEnv.token === undefined) delete process.env.RAVI_PAGES_CONTROL_TOKEN;
    else process.env.RAVI_PAGES_CONTROL_TOKEN = savedEnv.token;
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(eq(schema.users.id, owner.id));
  });

  test("a batch create is one notice, with the control token and nothing but the type and the base", async () => {
    const { result, notices } = await posts(() =>
      call("POST", "deals/rows", { rows: [{ values: { name: "A" } }, { values: { name: "B" } }, { values: { name: "C" } }], idempotencyKey: idem("batch") }),
    );
    rows = ok(result, 201).rows;
    expect(rows).toHaveLength(3);
    expect(notices).toEqual(changed());
    expect(posted[0]).toMatchObject({
      url: `https://pages-worker.example.test/_ravi/live/internal/bases/${base.id}/changed`,
      authorization: "Bearer live-notices-token",
    });
    // No row, no value, no time, no person: the Worker learns that the base changed and nothing else.
    expect(Object.keys(posted[0]!.body).sort()).toEqual(["baseId", "type"]);
  });

  test("a replayed write, a refused write and a write that changed nothing visible post nothing but the real ones", async () => {
    const key = idem("once");
    const first = await posts(() => call("POST", "deals/rows", { values: { name: "Once" }, idempotencyKey: key }));
    ok(first.result, 201);
    expect(first.notices).toEqual(changed());
    // Same key, same request: the replay is not a write.
    const replay = await posts(() => call("POST", "deals/rows", { values: { name: "Once" }, idempotencyKey: key }));
    expect(replay.result.status).toBeLessThan(300);
    expect(replay.notices).toEqual([]);
    // Refused before or inside the transaction: nothing committed, nothing posted.
    const invalid = await posts(() => call("POST", "deals/rows", { values: { amount: "no name" }, idempotencyKey: idem() }));
    expect(invalid.result.status).toBe(400);
    const stale = await posts(() => call("PATCH", `deals/rows/${rows[0].rowId}`, { values: { name: "Z" }, expectedVersion: 99, idempotencyKey: idem() }));
    expect(stale.result.status).toBe(409);
    expect([...invalid.notices, ...stale.notices]).toEqual([]);
  });

  test("update, create through a view, archive, restore, agent fill, agent rerun and purge each post one notice", async () => {
    const row = rows[0];
    const updated = await posts(() => call("PATCH", `deals/rows/${row.rowId}`, { values: { name: "A2" }, expectedVersion: row.version, idempotencyKey: idem() }));
    const current = ok(updated.result).row;
    expect(updated.notices).toEqual(changed());

    const viaView = await posts(() => call("POST", `deals/views/${view.id}/rows`, { values: { name: "V" }, idempotencyKey: idem() }));
    const viewRow = ok(viaView.result, 201).row;
    expect(viaView.notices).toEqual(changed());

    const archived = await posts(() => call("POST", `deals/rows/${viewRow.rowId}/archive`, { expectedVersion: viewRow.version }));
    const archivedRow = ok(archived.result).row;
    expect(archived.notices).toEqual(changed());
    const restored = await posts(() => call("POST", `deals/rows/${viewRow.rowId}/restore`, { expectedVersion: archivedRow.version }));
    ok(restored.result);
    expect(restored.notices).toEqual(changed());

    const hash = current.values.summary.inputsHash;
    const fillKey = idem("fill");
    const filled = await posts(() => call("POST", `deals/rows/${row.rowId}/agent/summary`, { inputsHash: hash, value: "Resumo" }, { idempotencyKey: fillKey }));
    ok(filled.result);
    expect(filled.notices).toEqual(changed());
    const refilled = await posts(() => call("POST", `deals/rows/${row.rowId}/agent/summary`, { inputsHash: hash, value: "Resumo" }, { idempotencyKey: fillKey }));
    expect(refilled.result.status).toBeLessThan(300);
    expect(refilled.notices).toEqual([]);
    const rerun = await posts(() => call("POST", `deals/rows/${row.rowId}/agent/summary/rerun`, {}, { idempotencyKey: idem("rerun") }));
    ok(rerun.result);
    expect(rerun.notices).toEqual(changed());

    const purged = await posts(() => call("POST", `deals/rows/${viewRow.rowId}/purge`, { confirm: true }));
    ok(purged.result);
    expect(purged.notices).toEqual(changed());
  });

  test("create, migrate, delete and restore of a property each post one notice; a migration is one, not one per row", async () => {
    let schemaVersion = ok(await call("GET", "deals")).schemaVersion as number;
    const created = await posts(() => call("POST", "deals/properties", { expectedSchemaVersion: schemaVersion, key: "region", name: "Region", type: "text" }));
    schemaVersion = ok(created.result).base.schemaVersion;
    expect(created.notices).toEqual(changed());

    // `amount` is text with no values: the type change runs the migration (the seventh row writer) in its own transaction.
    const dry = await posts(() => call("PATCH", "deals/properties/amount", { expectedSchemaVersion: schemaVersion, type: "number" }));
    ok(dry.result);
    const migrated = await posts(() => call("PATCH", "deals/properties/amount", { expectedSchemaVersion: schemaVersion, type: "number", confirm: true }));
    schemaVersion = ok(migrated.result).base.schemaVersion;
    expect(migrated.notices).toEqual(changed());

    const deleted = await posts(() => call("POST", "deals/properties/region/delete", { expectedSchemaVersion: schemaVersion, confirm: true }));
    schemaVersion = ok(deleted.result).base.schemaVersion;
    expect(deleted.notices).toEqual(changed());
    const restored = await posts(() => call("POST", "deals/properties/region/restore", { expectedSchemaVersion: schemaVersion }));
    ok(restored.result);
    expect(restored.notices).toEqual(changed());

    // A property write the base refuses (stale schema version) posts nothing.
    const stale = await posts(() => call("PATCH", "deals/properties/amount", { expectedSchemaVersion: 1, name: "Amount 2" }));
    expect(stale.result.status).toBe(409);
    expect(stale.notices).toEqual([]);
  });

  test("a preview, an already-deleted property, an already-active restore, an identical update and a repeated archive post nothing", async () => {
    let schemaVersion = ok(await call("GET", "deals")).schemaVersion as number;
    const created = await posts(() => call("POST", "deals/properties", { expectedSchemaVersion: schemaVersion, key: "tier", name: "Tier", type: "text" }));
    const createdBody = ok(created.result);
    schemaVersion = createdBody.base.schemaVersion;
    const tierId = (createdBody.property as { id: string }).id;
    expect(created.notices).toEqual(changed());

    // A type change and a delete without `confirm` are previews: nothing was written, nobody is told.
    const typePreview = await posts(() => call("PATCH", "deals/properties/tier", { expectedSchemaVersion: schemaVersion, type: "number" }));
    expect(ok(typePreview.result).report?.dryRun).toBe(true);
    expect(typePreview.notices).toEqual([]);
    const deletePreview = await posts(() => call("POST", "deals/properties/tier/delete", { expectedSchemaVersion: schemaVersion }));
    expect(ok(deletePreview.result).report?.dryRun).toBe(true);
    expect(deletePreview.notices).toEqual([]);

    // The real delete tells once; the same delete by id again writes nothing and tells nobody.
    const deleted = await posts(() => call("POST", "deals/properties/tier/delete", { expectedSchemaVersion: schemaVersion, confirm: true }));
    schemaVersion = ok(deleted.result).base.schemaVersion;
    expect(deleted.notices).toEqual(changed());
    const deletedAgain = await posts(() => call("POST", `deals/properties/${tierId}/delete`, { expectedSchemaVersion: schemaVersion, confirm: true }));
    expect(deletedAgain.result.status).toBeLessThan(300);
    expect(deletedAgain.notices).toEqual([]);

    // Restore tells once; restoring the active one by id writes nothing.
    const restored = await posts(() => call("POST", `deals/properties/${tierId}/restore`, { expectedSchemaVersion: schemaVersion }));
    schemaVersion = ok(restored.result).base.schemaVersion;
    expect(restored.notices).toEqual(changed());
    const restoredAgain = await posts(() => call("POST", `deals/properties/${tierId}/restore`, { expectedSchemaVersion: schemaVersion }));
    expect(restoredAgain.result.status).toBeLessThan(300);
    expect(restoredAgain.notices).toEqual([]);

    // A row update that sends the stored values under a new key keeps the version and tells nobody; a real one tells once.
    const row = ok(await call("GET", `deals/rows/${rows[0].rowId}`)).row;
    const identical = await posts(() => call("PATCH", `deals/rows/${row.rowId}`, { values: {}, expectedVersion: row.version, idempotencyKey: idem() }));
    expect(ok(identical.result).row.version).toBe(row.version);
    expect(identical.notices).toEqual([]);
    const real = await posts(() => call("PATCH", `deals/rows/${row.rowId}`, { values: { name: "Changed once" }, expectedVersion: row.version, idempotencyKey: idem() }));
    expect(ok(real.result).row.version).toBe(row.version + 1);
    expect(real.notices).toEqual(changed());

    // Archiving a view that is already archived is a read of it: no `view.changed`.
    const extra = ok(await call("POST", "deals/views", { name: "Twice", columns: ["name"] }), 201);
    const archivedOnce = await posts(() => call("POST", `deals/views/${extra.id}/archive`, { expectedVersion: extra.version }));
    const archivedBody = ok(archivedOnce.result);
    expect(archivedOnce.notices).toEqual([{ type: "view.changed", baseId: base.id, viewId: extra.id }]);
    const archivedTwice = await posts(() => call("POST", `deals/views/${extra.id}/archive`, { expectedVersion: archivedBody.version }));
    expect(archivedTwice.result.status).toBeLessThan(300);
    expect(archivedTwice.notices).toEqual([]);
  });

  test("a view edit or archive posts view.changed for that view; a view read posts nothing", async () => {
    const read = await posts(() => call("POST", `deals/views/${view.id}/query`, {}));
    ok(read.result);
    expect(read.notices).toEqual([]);

    const before = ok(await call("GET", `deals/views/${view.id}`)).view ?? ok(await call("GET", `deals/views/${view.id}`));
    const updated = await posts(() => call("PATCH", `deals/views/${view.id}`, { name: "Everything", expectedVersion: before.version }));
    const next = ok(updated.result);
    expect(updated.notices).toEqual([{ type: "view.changed", baseId: base.id, viewId: view.id }]);
    expect(posted[0]!.url).toBe(`https://pages-worker.example.test/_ravi/live/internal/bases/${base.id}/changed`);

    const extra = ok(await call("POST", "deals/views", { name: "Extra", columns: ["name"] }), 201);
    const archived = await posts(() => call("POST", `deals/views/${extra.id}/archive`, { expectedVersion: extra.version }));
    ok(archived.result);
    expect(archived.notices).toEqual([{ type: "view.changed", baseId: base.id, viewId: extra.id }]);
    expect(next.version).toBe(before.version + 1);
  });

  test("live/open's view check: a view the site reads yields its base and whether it filters rows; anything else is refused", async () => {
    const pageCaller = (siteId: string) =>
      basesCallerForPagesViewer({ organizationId: orgId, userId: owner.id, email: owner.email, pagesSessionId: `ps_${suffix}`, siteId, orgRole: testRole("owner"), requestId: randomUUID() });
    const target = (siteId: string, viewId: string) => viewLiveTargetForCaller(pageCaller(siteId), { projectId, viewId });
    const failure = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof ConsoleApiError) return { status: error.status, error: error.payload.error };
        throw error;
      }
      throw new Error("expected a refusal");
    };
    const grant = [{ kind: "page_viewer", siteId: siteA }];
    const filtered = ok(await call("POST", "deals/views", { name: "Filtered", columns: ["name"], query: { filter: { prop: "name", op: "contains", value: "A" }, sort: [] }, access: { read: grant } }), 201);
    const plain = ok(await call("POST", "deals/views", { name: "Plain", columns: ["name"], access: { read: grant } }), 201);
    const form = ok(
      await call("POST", "deals/views", { name: "Form", columns: ["name"], access: { read: [], write: { principals: grant, columns: ["name"], create: true } } }),
      201,
    );
    const forOtherSite = ok(await call("POST", "deals/views", { name: "Other site", columns: ["name"], access: { read: [{ kind: "page_viewer", siteId: siteB }] } }), 201);

    expect(await target(siteA, filtered.id)).toEqual({ baseId: base.id, rowFiltered: true });
    expect(await target(siteA, plain.id)).toEqual({ baseId: base.id, rowFiltered: false });
    // The grant is per site, and a Pages caller is never a manager: the default view and a view of another site are not there.
    expect(await failure(target(siteB, filtered.id))).toEqual({ status: 404, error: "not_found" });
    expect(await failure(target(siteA, forOtherSite.id))).toEqual({ status: 404, error: "not_found" });
    expect(await failure(target(siteA, view.id))).toEqual({ status: 404, error: "not_found" });
    // A view that only takes new rows admits the site but does not read: nothing to listen to.
    expect(await failure(target(siteA, form.id))).toEqual({ status: 403, error: "base_forbidden" });
    // Unknown and malformed ids; and a view that was archived closes the door.
    expect(await failure(target(siteA, randomUUID()))).toEqual({ status: 404, error: "not_found" });
    expect(await failure(target(siteA, "not-a-uuid"))).toEqual({ status: 404, error: "not_found" });
    ok(await call("POST", `deals/views/${filtered.id}/archive`, { expectedVersion: filtered.version }));
    expect(await failure(target(siteA, filtered.id))).toEqual({ status: 404, error: "not_found" });
  });

  test("a notice that is refused, fails, or hangs never fails the write, and the write is committed", async () => {
    const attempts: Array<typeof behavior> = ["refuse", "throw", "hang"];
    for (const mode of attempts) {
      behavior = mode;
      const name = `Resilient ${mode}`;
      const started = Date.now();
      const res = await call("POST", "deals/rows", { values: { name }, idempotencyKey: idem(mode) });
      const created = ok(res, 201);
      const row = created.row ?? created.rows[0];
      expect(posted.length).toBeGreaterThan(0);
      // The wait is bounded by the notice timeout (500 ms), not by the Worker.
      expect(Date.now() - started).toBeLessThan(5_000);
      const [stored] = await db.select({ id: schema.baseRows.id }).from(schema.baseRows).where(eq(schema.baseRows.id, row.rowId));
      expect(stored?.id).toBe(row.rowId);
      posted = [];
    }
  });

  test("with no origin, or no token, nothing is posted and every write works as it did", async () => {
    delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    const off = await posts(() => call("POST", "deals/rows", { values: { name: "Off" }, idempotencyKey: idem("off") }));
    ok(off.result, 201);
    expect(posted).toEqual([]);

    process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = "https://pages-worker.example.test";
    const savedToken = process.env.RAVI_PAGES_CONTROL_TOKEN;
    delete process.env.RAVI_PAGES_CONTROL_TOKEN;
    try {
      const noToken = await posts(() => call("POST", "deals/rows", { values: { name: "No token" }, idempotencyKey: idem("notoken") }));
      ok(noToken.result, 201);
      expect(posted).toEqual([]);
    } finally {
      process.env.RAVI_PAGES_CONTROL_TOKEN = savedToken;
    }
  });
});
