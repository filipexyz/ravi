// Called in its own Bun process by entitlements-salas.test.ts. No network or real database.
import { expect, mock, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

test("Salas route rejects unauthorized writes, previews, rolls back and revokes", async () => {
  const id = "10000000-0000-4000-8000-000000000001";
  const other = "10000000-0000-4000-8000-000000000002";
  const third = "10000000-0000-4000-8000-000000000003";
  const organization = { id, name: "Synthetic", slug: "synthetic", status: "active" };
  // The doubles read the real query: the filter is evaluated from the SQL the route built, so a
  // missing or wrong client filter and a wrong projection both fail here (they used to pass).
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const filter = (condition: unknown) => dialect.sqlToQuery(condition as never);
  const session = await import("@/lib/auth/session");
  let signedIn = true, operator = false, impersonated = false;
  mock.module("@/lib/auth/session", () => ({
    ...session, getConsoleApiAuthState: async () => signedIn ? { mode: "workos", initialAuth: { impersonator: impersonated } } : null,
  }));
  const workspace = await import("@/server/console/workspace");
  mock.module("@/server/console/workspace", () => ({
    ...workspace, getConsoleUserFromAuth: async () => ({ id: "test-operator" }),
  }));
  const operators = await import("@/server/console/operators");
  operators.setPlatformOperatorsServiceForTests({ ...operators.NO_PLATFORM_OPERATORS, isOperator: async () => operator });
  const { db, schema } = await import("@/server/db");
  type Row = Record<string, unknown>;
  let stored: Row | null = null, failAudit = false, transactions = 0;
  const audit: Row[] = [];
  let lockTail = Promise.resolve();
  let startPair: (() => Promise<void>) | undefined;
  let conflicts: Row[] = [];
  let eligible = 1;
  // Another client's enabled record lives in the same table.
  const foreignRecord = { organizationId: other, key: "console.salas", valueJson: { enabled: true, revision: "foreign" }, source: "manage_salas",
    startsAt: null, endsAt: null, updatedAt: new Date(0), id: "foreign" };
  const selected: string[][] = [];
  let afterWait: (() => void) | undefined;
  const transaction = async (work: (tx: unknown) => Promise<unknown>, config?: { isolationLevel?: string }) => {
    transactions++;
    let pending = stored;
    let total = eligible;
    let release: (() => void) | undefined;
    let locks = 0;
    // Both requests start before either can finish. A transaction-level snapshot
    // retains its pre-wait state; read committed sees the winner after the lock.
    const acquire = async () => {
      locks++;
      if (release) return;
      const previous = lockTail;
      lockTail = new Promise<void>(resolve => { release = resolve; });
      if (startPair) await startPair();
      await previous;
      afterWait?.();
      if (config?.isolationLevel === "read committed") {
        pending = stored;
        total = eligible;
      }
    };
    const events: Row[] = [];
    const saved = (values: Row) => {
      pending = { ...pending, id: "grant", ...values, updatedAt: new Date(0) };
      return [{ id: "grant" }];
    };
    try {
      const result = await work({
        execute: acquire,
        select: (projection?: Record<string, unknown>) => ({ from: (table: unknown) => ({ where: (condition: unknown) => {
          if (table === schema.organizations) {
            if (config?.isolationLevel === "read committed") expect(locks).toBe(2);
            // The organization asked for, by the id in the SQL: another client is another row.
            return { limit: () => [{ ...organization, id: filter(condition).params[0] }] };
          }
          if (table === schema.entitlements) {
            // The route filters by client and by key; only the rows that SQL matches come back.
            const { sql, params } = filter(condition);
            expect(sql).toContain('"organization_id" = $1');
            expect(sql).toContain('"key" = $2');
            expect(params[1]).toBe("console.salas");
            const rows = [foreignRecord, pending ? { organizationId: id, ...pending } : null]
              .filter(row => row !== null && row.organizationId === params[0]) as Row[];
            return { limit: () => rows.slice(0, 1) };
          }
          if (table === schema.organizationRoles) return [{ id: "role", organizationId: id, label: "Owner", key: "owner", scope: "organization", system: true }];
          if (table === schema.organizationMemberships) return [{ total }];
          // Activation no longer depends on installations: the route must not read them.
          if (table === schema.localInstallations) selected.push(Object.keys(projection ?? {}).sort());
          throw new Error("Unexpected table");
        } }) }),
        insert: (table: unknown) => ({ values: (values: Row) => {
          if (table === schema.entitlements) return { returning: () => saved(values) };
          expect(table).toBe(schema.auditEvents);
          if (failAudit) throw new Error("Synthetic audit failure");
          events.push(values);
        } }),
        update: (table: unknown) => {
          expect(table).toBe(schema.entitlements);
          return { set: (values: Row) => ({ where: () => ({ returning: () => saved(values) }) }) };
        },
      });
      const conflict = conflicts.shift();
      if (conflict) throw { cause: conflict };
      if (events.length) stored = pending;
      audit.push(...events);
      return result;
    } finally {
      release?.();
    }
  };
  spyOn(db, "transaction").mockImplementation(transaction as typeof db.transaction);
  const route = await import("@/app/api/console/manage/billing/[[...segments]]/route");
  function call(body?: Row, client = id, site = "same-origin") {
    const segments = ["clients", client, "salas"];
    const method = body ? "POST" : "GET";
    return route[method](new NextRequest("https://console.invalid/api/console/manage/billing/" + segments.join("/"), {
      method, headers: { "sec-fetch-site": site }, body: body ? JSON.stringify(body) : undefined,
    }), { params: Promise.resolve({ segments }) });
  }
  signedIn = false;
  expect((await call()).status).toBe(401);
  signedIn = true;
  expect((await call()).status).toBe(403);
  expect((await call({})).status).toBe(403);
  operator = true;
  impersonated = true;
  expect((await call({})).status).toBe(403);
  impersonated = false;
  expect((await call({}, id, "cross-site")).status).toBe(403);
  expect(transactions).toBe(0);
  // A platform operator's malformed confirmation is refused before anything is written.
  expect((await call({})).status).toBe(400);
  expect(stored).toBeNull();
  const read = async () => {
    const result = await call();
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    return await result.json() as { enabled: boolean; preview: string };
  };
  const initial = await read();
  expect(initial).toMatchObject({ enabled: false, roleKeys: ["owner"], eligibleMembers: 1 });
  expect(stored).toBeNull();
  const grant = { enabled: true, preview: initial.preview, confirmed: true, reason: "  Fixture reason  " };
  failAudit = true;
  const log = spyOn(console, "error").mockImplementation(() => {});
  expect((await call(grant)).status).toBe(500);
  log.mockRestore();
  expect(stored).toBeNull();
  expect(audit).toHaveLength(0);
  failAudit = false;
  expect((await call(grant)).status).toBe(200);
  expect((await call(grant)).status).toBe(200);
  const active = await read();
  expect(active.enabled).toBe(true);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ organizationId: id, actorId: "test-operator", action: "admin.entitlement.granted",
    beforeJson: { enabled: false }, afterJson: { enabled: true }, metadataJson: { reason: "Fixture reason" } });
  const revoke = { ...grant, enabled: false, preview: active.preview };
  expect((await call(revoke)).status).toBe(200);
  expect((await call(revoke)).status).toBe(200);
  expect((await read()).enabled).toBe(false);
  organization.status = "suspended";
  const repeated = await call(revoke);
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toEqual({ changed: false });
  expect((await call(grant)).status).toBe(403);
  expect((await read()).enabled).toBe(false);
  organization.status = "active";
  expect((await call(grant)).status).toBe(409);
  expect(audit).toHaveLength(2);
  expect(audit[1]).toMatchObject({ action: "admin.entitlement.revoked", afterJson: { enabled: false } });

  // Suspension before the original revocation must not break a retry either.
  expect((await call({ ...grant, preview: (await read()).preview })).status).toBe(200);
  organization.status = "suspended";
  const suspended = { ...revoke, preview: (await read()).preview };
  expect(await (await call(suspended)).json()).toEqual({ changed: true });
  expect(await (await call(suspended)).json()).toEqual({ changed: false });
  expect((await call({ ...suspended, reason: "Another reason" })).status).toBe(403);
  const receipt = stored as Row | null;
  for (const patch of [{ source: "manual" }, { startsAt: new Date(0) }, { endsAt: new Date(0) }]) {
    stored = { ...receipt, ...patch };
    expect((await call(suspended)).status).toBe(403);
  }
  stored = receipt;
  expect(await read()).toMatchObject({ enabled: false, blocked: "inactive", organization: { status: "suspended" } });
  expect(audit).toHaveLength(4);
  organization.status = "active";

  for (const divergent of [false, true]) {
    stored = null;
    audit.length = 0;
    for (const enabled of [true, false]) {
      const change = { ...grant, preview: (await read()).preview, enabled };
      const second = divergent ? { ...change, reason: "Different confirmation" } : change;
      let arrived = 0;
      let resume!: () => void;
      const barrier = new Promise<void>(resolve => { resume = resolve; });
      startPair = () => {
        if (++arrived === 2) resume();
        return barrier;
      };
      const pair = await Promise.all([call(change), call(second)]);
      startPair = undefined;
      expect(arrived).toBe(2);
      expect(pair.map(r => r.status).sort()).toEqual(divergent ? [200, 409] : [200, 200]);
      const results = await Promise.all(pair.map(r => r.json()));
      expect(results).toContainEqual({ changed: true });
      expect(results).toContainEqual(divergent ? { error: "salas_preview_changed" } : { changed: false });
      expect((await read()).enabled).toBe(enabled);
      expect(audit).toHaveLength(enabled ? 1 : 2);
    }
  }

  const stale = { ...grant, preview: (await read()).preview };
  afterWait = () => { eligible = 2; };
  expect((await call(stale)).status).toBe(409);
  afterWait = undefined;
  expect(audit).toHaveLength(2);
  const next = { ...grant, preview: (await read()).preview };
  const serial = { code: "40001" };
  const unique = { code: "23505", constraint_name: "entitlements_org_key_unique" };
  for (const conflict of [serial, unique]) {
    conflicts = [conflict, conflict];
    const start = transactions;
    expect((await call(next)).status).toBe(409);
    expect(transactions - start).toBe(2);
    expect(audit).toHaveLength(2);
    expect((await read()).enabled).toBe(false);
  }
  const unrelated = spyOn(console, "error").mockImplementation(() => {});
  conflicts = [{ code: "23505", constraint_name: "unrelated_index" }];
  const start = transactions;
  expect((await call(next)).status).toBe(500);
  unrelated.mockRestore();
  expect(transactions - start).toBe(1);
  expect(audit).toHaveLength(2);
  conflicts = [serial];
  expect(await (await call(next)).json()).toEqual({ changed: true });
  expect(audit).toHaveLength(3);
  expect((await read()).enabled).toBe(true);

  // Activation is the platform operator's decision per client: any active client can be enabled
  // and revoked from its own page, and another client's record never counts for this one.
  stored = null;
  audit.length = 0;
  const fresh = await call(undefined, third);
  expect(fresh.status).toBe(200);
  const thirdPreview = await fresh.json() as { enabled: boolean; blocked: string | null; preview: string };
  expect(thirdPreview).toMatchObject({ enabled: false, blocked: null });
  expect((await call({ enabled: true, confirmed: true, reason: "Fixture", preview: thirdPreview.preview }, third)).status).toBe(200);
  expect(audit).toHaveLength(1);
  const foreign = await (await call(undefined, other)).json() as { enabled: boolean; record: string };
  expect(foreign).toMatchObject({ enabled: true, record: "own" });
  // The route never reads installations any more.
  expect(selected).toEqual([]);
});
