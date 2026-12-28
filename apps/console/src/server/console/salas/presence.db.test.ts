import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID as id } from "node:crypto";
import { join } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";

import { POST } from "@/app/api/cli/salas/resolve/route";
import { POST as visit } from "@/app/api/cli/salas/visits/route";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { generateCliCredentials } from "@/server/cli/tokens";
import { roleIdFor } from "@/server/console/authorization/test-helpers";
import { setEntitlementsForTests } from "@/server/console/entitlements";
import { db, schema as s } from "@/server/db";
import { isRateLimited } from "@/server/security/rate-limit";
import { salasCallerForPagesViewer } from "./context";
import { startSalasRunner, type SalasLaunch, type VerifiedVisitCommand } from "./runner";
import { requestRoom } from "./service";

const describeDb = process.env.SALAS_TEST_DATABASE_URL ? describe : describe.skip;
const originalSecret = process.env.RAVI_CLI_ACCESS_TOKEN_SECRET;
const secret = id() + id();
const org = id(),
  otherOrg = id(),
  executor = id(),
  person = id(),
  projectId = id(),
  siteId = id();
const host = `salas-${siteId}.example.test`;
const contact = id();
const endpoint = "https://console.example.test/api/cli/salas/resolve";

// Only disposable test sessions carry the Salas write scope.
const visitScopes = ["console.projects.read", "console.salas.write"];

async function login(organizationId: string, userId = executor, scopes = ["console.projects.read"]) {
  const sessionId = id(),
    installationId = id(),
    bindingId = id();
  const creds = await generateCliCredentials({
    secret,
    sessionId,
    localInstallationId: installationId,
    organizationId,
    userId,
    scopes,
  });
  await db.insert(s.localInstallations).values({ id: installationId, organizationId, userId, name: "test" });
  await db.insert(s.cliSessions).values({
    id: sessionId,
    userId,
    organizationId,
    localInstallationId: installationId,
    scopesJson: scopes,
    accessTokenJti: creds.accessTokenJti,
    refreshTokenHash: creds.refreshTokenHash,
    expiresAt: creds.refreshTokenExpiresAt,
  });
  await db.insert(s.raviActorBindings).values({
    id: bindingId,
    installationId,
    organizationId,
    contactId: contact,
    consoleUserId: person,
    linkedBy: person,
  });
  const request = (link: string, extra = {}) =>
    new Request(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer " + creds.accessToken, "x-ravi-actor-contact": contact },
      body: JSON.stringify({ link, ...extra }),
    });
  return { request, installationId, bindingId, sessionId };
}

async function room() {
  return requestRoom(
    salasCallerForPagesViewer({
      organizationId: org,
      projectId,
      userId: person,
      siteId,
      pagesSessionId: id(),
      requestId: id(),
    }),
    { title: "private", idempotencyKey: id() },
  );
}

// Only the runner is a double. The same private Unix HTTP protocol, DB, CLI JWT,
// actor delegation, gates and route handler as in production.
function controlled(beforeRead?: () => Promise<void>, afterSample?: () => Promise<void>) {
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const state = {
    open: true,
    room: { guests: [] as string[], room_name: "lab", running: true, ready: true, started_at: Date.now() / 1000 },
    transcript: ["private"],
  };
  const launch: SalasLaunch = async ({ directory }) => {
    const server = Bun.serve({
      unix: join(directory, "control.sock"),
      async fetch(req) {
        await beforeRead?.();
        if (req.method !== "GET" || new URL(req.url).pathname !== "/api/control/state")
          return new Response(null, { status: 404 });
        const response = Response.json(state);
        await afterSample?.();
        return response;
      },
    });
    return {
      exited,
      stop: async () => {
        exit(0);
        await server.stop(true);
      },
    };
  };
  return { state, launch, exit: () => exit(0) };
}

describeDb("Console runner presence", () => {
  let auth: Awaited<ReturnType<typeof login>>;
  beforeAll(async () => {
    process.env.RAVI_CLI_ACCESS_TOKEN_SECRET = secret;
    await db
      .insert(s.users)
      .values([executor, person].map((user) => ({ id: user, primaryEmail: user + "@example.test" })));
    for (const organizationId of [org, otherOrg]) {
      await db.insert(s.organizations).values({ id: organizationId, slug: "s-" + organizationId, name: "Test" });
      const roleId = await roleIdFor(organizationId, "owner");
      await db
        .insert(s.organizationMemberships)
        .values([executor, person].map((userId) => ({ organizationId, userId, roleId })));
    }
    setEntitlementsForTests({
      [org]: { "console.salas": { enabled: true } },
      [otherOrg]: { "console.salas": { enabled: true } },
    });
    await db.insert(s.projects).values({ id: projectId, organizationId: org, slug: "lab", name: "Lab" });
    await db.insert(s.pageSites).values(
      [host, "other-" + host].map((defaultHostname, i) => ({
        id: i ? id() : siteId,
        organizationId: org,
        projectId,
        slug: defaultHostname.split(".")[0]!,
        defaultHostname,
      })),
    );
    auth = await login(org);
  });

  afterEach(async () => {
    await db.delete(s.salasRoomRequests).where(eq(s.salasRoomRequests.projectId, projectId));
  });

  afterAll(async () => {
    if (originalSecret === undefined) delete process.env.RAVI_CLI_ACCESS_TOKEN_SECRET;
    else process.env.RAVI_CLI_ACCESS_TOKEN_SECRET = originalSecret;
    setEntitlementsForTests(null);
    await db.delete(s.organizations).where(inArray(s.organizations.id, [org, otherOrg]));
    await db.delete(s.users).where(inArray(s.users.id, [executor, person]));
  });

  async function fixture(scopes = visitScopes) {
    const { requestId, link } = await room();
    const actor = await login(org, executor, scopes);
    const runner = controlled(undefined, () => flags.afterSample());
    const records = new Map<string, VerifiedVisitCommand>();
    const origins = new Map<string, string>();
    // Capture the actual adapter promise. The route may return before it settles.
    const effects = new Map<string, Promise<unknown>>();
    function track<T>(entry: string, effect: Promise<T>) {
      effects.set(entry, effect);
      return effect;
    }
    const flags = {
      agentId: "test-agent",
      allow: true,
      permissive: false,
      observe: true,
      report: true,
      opened: 0,
      onOpen: () => {},
      commands: [] as { op: "join" | "leave"; until: number }[],
      closed: 0,
      pause: async () => {},
      retire: async () => {},
      afterSample: async () => {},
      throwOnClose: false,
      lateEffect: false,
      missingAck: false,
      residual: false,
      observed: 0,
    };
    const handle = await startSalasRunner(actor.request(link), runner.launch, {
      verifiedCommand(attempt) {
        return records.get(attempt) ?? null;
      },
      authorize(scope) {
        if (flags.permissive) return { agentId: flags.agentId, profile: "ravi" };
        if (
          !flags.allow ||
          scope.requestId !== requestId ||
          scope.userId !== person ||
          scope.installationId !== actor.installationId ||
          scope.bindingId !== actor.bindingId
        )
          return null;
        return { agentId: flags.agentId, profile: "ravi" };
      },
      open({ entry }) {
        flags.opened++;
        flags.onOpen();
        const terminal = Promise.withResolvers<void>();
        const guest = "guest-" + entry;
        let live = true;
        const remove = () => {
          runner.state.room.guests = runner.state.room.guests.filter((g) => g !== guest);
        };
        const adapter = {
          get live() {
            return live;
          },
          closed: terminal.promise,
          command(op: "join" | "leave", until: number) {
            flags.commands.push({ op, until });
            const command = flags.pause().then(() => {
              if (flags.report && (live || flags.lateEffect)) {
                if (op === "join") runner.state.room.guests.push(guest);
                else remove();
              }
              return op === "join" ? "connected" : "disconnected";
            });
            return track(entry, command);
          },
          observe() {
            flags.observed++;
            return track(entry, flags.pause().then(() => flags.observe));
          },
          close() {
            if (!live) return;
            live = false;
            flags.closed++;
            if (flags.throwOnClose) throw new Error("Test close failed");
            remove();
            void flags.retire().then(
              () => {
                if (flags.residual) runner.state.room.guests.push(guest);
                else remove();
                terminal.resolve();
              },
              terminal.reject,
            );
          },
        };
        if (flags.missingAck) Reflect.deleteProperty(adapter, "closed");
        return adapter;
      },
    });
    const entry = id();
    const body = (op: VerifiedVisitCommand["scope"]["op"], extra = {}) => ({
      roomId: handle.roomId,
      entry,
      attempt: id(),
      until: Date.now() + 6000,
      profile: "ravi",
      op,
      ...extra,
    });
    // Test issuer only. Populate the server-side store independently, before
    // constructing the HTTP request. Raw requests below have no such authority.
    function issue({ entry, op, attempt, until }: ReturnType<typeof body>): VerifiedVisitCommand {
      const originId = origins.get(entry) ?? id();
      if (op === "join") origins.set(entry, originId);
      const proof: VerifiedVisitCommand = {
        scope: {
          organizationId: org,
          projectId,
          host,
          requestId,
          userId: person,
          executorId: executor,
          installationId: actor.installationId,
          bindingId: actor.bindingId,
          contactId: contact,
          roomId: handle.roomId,
          entry,
          op,
          attempt,
          until,
        },
        agentId: "test-agent",
        profile: "ravi",
        originId,
        commandId: op === "join" ? originId : id(),
      };
      if (!records.has(attempt)) records.set(attempt, proof);
      return proof;
    }
    const send = (op: VerifiedVisitCommand["scope"]["op"], extra = {}) => {
      const cmd = body(op, extra);
      issue(cmd);
      return visit(actor.request(link, cmd));
    };
    async function guests() {
      const response = await Bun.fetch("http://localhost/api/control/state", {
        unix: join(handle.directory, "control.sock"),
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      });
      expect(response.status).toBe(200);
      const sample = (await response.json()) as typeof runner.state;
      expect(sample.room.room_name).toBe(handle.roomName);
      expect(sample.open && sample.room.running && sample.room.ready).toBe(true);
      expect(sample.room.started_at).toBe(handle.startedAt);
      return sample.room.guests;
    }
    return { actor, handle, flags, body, send, link, entry, records, issue, state: runner.state, effects, guests };
  }

  for (const scopes of [["console.projects.read"], [...DEFAULT_CLI_SCOPES]]) {
    test(`a ${scopes.length === 1 ? "read-only" : "default"} CLI session can resolve but cannot control a visit`, async () => {
      const { actor, handle, flags, link, send } = await fixture(scopes);
      try {
        expect((await POST(actor.request(link))).status).toBe(200);
        for (const op of ["join", "renew", "leave"] as const) expect((await send(op)).status).toBe(403);
        expect(flags.opened).toBe(0);
      } finally {
        await handle.close();
      }
    });
  }

  test("write scope withdrawn during observation denies confirmation and closes the guest", async () => {
    const { actor, handle, flags, send, state } = await fixture();
    try {
      flags.pause = async () => {
        await db
          .update(s.cliSessions)
          .set({ scopesJson: ["console.projects.read"] })
          .where(eq(s.cliSessions.id, actor.sessionId));
      };
      expect((await send("join")).status).toBe(403);
      expect(flags.opened).toBe(1);
      expect(flags.closed).toBe(1);
      expect(state.room.guests).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  test("a project reader cannot renew or join even with CLI write scope and Salas enabled", async () => {
    const { actor, handle, flags, link, send, state } = await fixture();
    const member = and(eq(s.organizationMemberships.organizationId, org), eq(s.organizationMemberships.userId, person));
    try {
      const [reader] = await db
        .insert(s.organizationRoles)
        .values({
          organizationId: org,
          scope: "organization",
          key: "salas-reader",
          label: "Salas reader",
          actions: ["console.salas.access", "project.read"],
        })
        .returning({ id: s.organizationRoles.id });
      const until = Date.now() + 1200;
      expect((await send("join", { until })).status).toBe(200);
      await db.update(s.organizationMemberships).set({ roleId: reader!.id }).where(member);
      expect((await send("renew")).status).toBe(404);
      expect(flags.observed).toBe(0);
      expect((await POST(actor.request(link))).status).toBe(200);
      await Bun.sleep(Math.max(0, until - Date.now()) + 100);
      expect(flags.closed).toBe(1);
      expect(state.room.guests).toEqual([]);
      expect((await send("join", { entry: id() })).status).toBe(404);
      expect(flags.opened).toBe(1);
    } finally {
      await db.update(s.organizationMemberships).set({ roleId: await roleIdFor(org, "owner") }).where(member);
      await handle.close();
    }
  });

  test("the run origin alone rejects a second installation even with a permissive host", async () => {
    const { actor, handle, flags, body, issue, link } = await fixture();
    try {
      const second = await login(org, executor, visitScopes);
      flags.permissive = true;
      const cmd = body("join");
      issue(cmd);
      const other = () => visit(second.request(link, cmd));
      expect((await other()).status).toBe(404);
      expect(flags.opened).toBe(0);
      expect((await visit(actor.request(link, cmd))).status).toBe(200);
      // Reject before even exposing the conflict for a used entry/attempt.
      expect((await other()).status).toBe(404);
      expect(flags.closed).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("the final origin check rejects a switched installation despite a permissive host", async () => {
    const { actor, handle, flags, body, issue, link, state } = await fixture();
    try {
      const second = await login(org, executor, visitScopes);
      flags.permissive = true;
      const cmd = body("join");
      issue(cmd);
      const req = actor.request(link, cmd);
      flags.pause = async () => {
        req.headers.set("authorization", second.request(link).headers.get("authorization")!);
      };
      expect((await visit(req)).status).toBe(404);
      expect(flags.opened).toBe(1);
      expect(flags.closed).toBe(1);
      expect(state.room.guests).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  test("the visit limit counts a verified binding once per request before dispatch", async () => {
    const { actor, handle, send, flags } = await fixture();
    try {
      const key = `salas:visits:${actor.installationId}:${actor.bindingId}`;
      for (let i = 0; i < 119; i++) isRateLimited({ key, limit: 120, windowMs: 60_000 });
      expect((await send("join")).status).toBe(200);
      expect((await send("renew")).status).toBe(429);
      expect(flags.observed).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("a delegated visit produces one write audit per operation including its recheck", async () => {
    const { handle, send, actor } = await fixture();
    try {
      for (const op of ["join", "renew", "leave"] as const) expect((await send(op)).status).toBe(200);
      const events = await db
        .select({ actor: s.auditEvents.actorId, target: s.auditEvents.targetId })
        .from(s.auditEvents)
        .where(
          and(
            eq(s.auditEvents.organizationId, org),
            eq(s.auditEvents.action, "cli.actor.delegated"),
            sql`${s.auditEvents.metadataJson}->>'bindingId' = ${actor.bindingId}`,
          ),
        );
      expect(events).toEqual(Array(3).fill({ actor: executor, target: person }));
    } finally {
      await handle.close();
    }
  });

  test("same login, policy and contact cannot act without the exact independently issued command", async () => {
    const { handle, flags, actor, link, body, issue, records, send } = await fixture();
    try {
      const join = body("join");
      const post = (changes = {}) => visit(actor.request(link, { ...join, ...changes }));
      expect((await post()).status).toBe(404);
      expect((await post()).status).toBe(404);
      expect((await post({ commandId: id(), agentId: "test-agent", originId: id() })).status).toBe(400);
      const spoofed = actor.request(link, join);
      spoofed.headers.set("x-ravi-verified-origin", id());
      expect((await visit(spoofed)).status).toBe(404);
      const grant = issue(join);
      for (const change of [{ entry: id() }, { attempt: id() }, { until: join.until - 1 }, { profile: "nina" }])
        expect((await post(change)).status).toBe(404);
      for (const key of Object.keys(grant.scope)) {
        records.set(join.attempt, { ...grant, scope: { ...grant.scope, [key]: id() } });
        expect((await post()).status).toBe(404);
      }
      for (const change of [
        { agentId: "other" },
        { profile: "nina" as const },
        { commandId: id() },
        { originId: "", commandId: "" },
      ]) {
        records.set(join.attempt, { ...grant, ...change });
        expect((await post()).status).toBe(404);
      }
      expect(flags.opened).toBe(0);
      records.set(join.attempt, grant);
      expect((await post()).status).toBe(200);
      expect((await post()).status).toBe(409);
      for (const op of ["renew", "leave"] as const) {
        const cmd = body(op);
        const raw = () => visit(actor.request(link, cmd));
        expect((await raw()).status).toBe(404);
        const proof = issue(cmd);
        records.set(cmd.attempt, { ...proof, originId: id() });
        expect((await raw()).status).toBe(404);
        records.set(cmd.attempt, { ...proof, scope: { ...proof.scope, op: op === "leave" ? "renew" : "leave" } });
        expect((await raw()).status).toBe(404);
      }
      expect(flags.closed).toBe(0);
      expect((await send("leave")).status).toBe(200);
      const successor = body("join", { entry: id() });
      const other = issue(successor);
      records.set(successor.attempt, { ...other, originId: grant.originId, commandId: grant.commandId });
      expect((await visit(actor.request(link, successor))).status).toBe(409);
      expect(flags.opened).toBe(1);
    } finally {
      await handle.close();
    }
  });

  test("one human order cannot be rebound after a failed effect", async () => {
    const { handle, actor, flags, records, body, issue, link } = await fixture();
    try {
      const cmd = body("join");
      const grant = issue(cmd);
      flags.report = false;
      expect((await visit(actor.request(link, cmd))).status).toBe(503);
      const retry = body("join", { entry: id() });
      const next = issue(retry);
      records.set(retry.attempt, { ...next, originId: grant.originId, commandId: grant.commandId });
      expect((await visit(actor.request(link, retry))).status).toBe(409);
      expect(flags.opened).toBe(1);
    } finally {
      await handle.close();
    }
  });

  test("a replaced proof during observation cancels the visit even if policy still permits it", async () => {
    const { handle, flags, records, body, issue, link, actor } = await fixture();
    try {
      const cmd = body("join");
      const grant = issue(cmd);
      flags.pause = async () => {
        const replacement = id();
        records.set(cmd.attempt, { ...grant, commandId: replacement, originId: replacement });
      };
      expect((await visit(actor.request(link, cmd))).ok).toBe(false);
      expect(flags.closed).toBe(1);
    } finally {
      await handle.close();
    }
  });

  test("withdrawing the verified order ends the stream independently of the host policy", async () => {
    const { handle, flags, records, send } = await fixture();
    try {
      expect((await send("join")).status).toBe(200);
      records.clear();
      for (let i = 0; i < 25 && !flags.closed; i++) await Bun.sleep(100);
      expect(flags.closed).toBe(1);
      expect((await send("renew")).status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  test("a separately authorized renewal cannot revive a proof revoked during observation", async () => {
    const { handle, flags, records, send } = await fixture();
    try {
      const attempt = id();
      expect((await send("join", { attempt })).status).toBe(200);
      flags.pause = async () => {
        records.delete(attempt);
      };
      expect((await send("renew")).ok).toBe(false);
      expect(flags.closed).toBe(1);
      expect((await send("renew")).status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  test("the ordinary launcher and a valid resolution confer no seat", async () => {
    const { link } = await room();
    const actor = await login(org, executor, visitScopes);
    const handle = await startSalasRunner(actor.request(link), controlled().launch);
    try {
      const request = actor.request(link, {
        op: "join",
        profile: "ravi",
        roomId: handle.roomId,
        attempt: id(),
        entry: id(),
        until: Date.now() + 6000,
      });
      expect((await visit(request)).status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  test("visits require the original run, installation, binding, human and independently allowed agent", async () => {
    const { actor, handle, flags, body, send, link } = await fixture();
    try {
      for (const extra of [
        { agentId: "main" },
        { owner: person },
        { secret: "x" },
        { profile: "other" },
        { op: "start" },
        { until: undefined },
        { until: Date.now() - 1 },
        { until: Date.now() + 30000 },
        { until: "1" },
        { entry: "" },
      ])
        expect((await send("join", extra)).status).toBe(400);
      const anonymous = actor.request(link, body("join"));
      anonymous.headers.delete("x-ravi-actor-contact");
      expect((await visit(anonymous)).status).toBe(403);
      expect((await visit((await login(org, executor, visitScopes)).request(link, body("join")))).status).toBe(404);
      expect((await send("join", { roomId: id() })).status).toBe(404);
      expect((await send("join", { link: link.replace(host, "other-" + host) })).status).toBe(404);
      expect((await send("join", { profile: "nina" })).status).toBe(404);
      flags.allow = false;
      expect((await send("join")).status).toBe(404);
      expect(flags.opened).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("only the same agent and exact entry can renew or leave, old requests cannot affect a successor", async () => {
    const { handle, send, flags, entry } = await fixture();
    try {
      const attempt = id();
      const joined = await send("join", { attempt });
      expect(joined.headers.get("Cache-Control")).toBe("no-store");
      expect(await joined.json()).toEqual({ roomId: handle.roomId, entry, attempt, state: "connected" });
      expect((await send("renew", { attempt })).status).toBe(409);
      expect((await send("join", { entry: id() })).status).toBe(409);
      flags.agentId = "different";
      expect((await send("leave")).status).toBe(404);
      flags.agentId = "test-agent";
      expect((await send("renew")).status).toBe(200);
      expect((await send("leave")).status).toBe(200);
      expect((await send("join")).status).toBe(409);
      const next = id();
      expect((await send("join", { entry: next })).status).toBe(200);
      expect((await send("leave")).status).toBe(404);
      expect((await send("renew")).status).toBe(404);
      expect(flags.closed).toBe(1);
      expect((await send("renew", { entry: next })).status).toBe(200);
    } finally {
      await handle.close();
    }
    expect(flags.closed).toBe(2);
  });

  for (const op of ["join", "renew", "leave"] as const) {
    test(`an unobserved ${op} is never confirmed, even with a positive receipt`, async () => {
      const { handle, flags, send } = await fixture();
      try {
        if (op !== "join") expect((await send("join")).status).toBe(200);
        flags.report = flags.observe = false;
        const reply = await send(op);
        expect(reply.status).toBe(503);
        expect(reply.headers.get("Cache-Control")).toBe("no-store");
        expect(flags.closed).toBe(1);
        expect((await send("renew")).status).toBe(404);
      } finally {
        await handle.close();
      }
    });
  }

  test("a revoked host decision between dispatch and observation drops the stream", async () => {
    const { handle, flags, send } = await fixture();
    try {
      flags.pause = async () => {
        flags.allow = false;
      };
      expect((await send("join")).status).toBe(404);
      expect(flags.closed).toBe(1);
    } finally {
      await handle.close();
    }
  });

  test("the host can revoke an idle visit before its deadline without closing the run", async () => {
    const { handle, flags, send } = await fixture();
    try {
      expect((await send("join")).status).toBe(200);
      flags.allow = false;
      for (let i = 0; i < 25 && !flags.closed; i++) await Bun.sleep(100);
      expect(flags.closed).toBe(1);
      flags.allow = true;
      expect((await send("renew")).status).toBe(404);
      expect((await send("join", { entry: id() })).status).toBe(200);
    } finally {
      await handle.close();
    }
  });

  test("an aborted request cannot authorize the delayed reply or leak its stream", async () => {
    const { state, handle, flags, actor, body, link, issue } = await fixture();
    try {
      const abort = new AbortController();
      flags.pause = async () => {
        abort.abort();
      };
      const cmd = body("join");
      issue(cmd);
      const req = new Request(actor.request(link, cmd), { signal: abort.signal });
      expect((await visit(req)).status).toBe(503);
      expect(flags.closed).toBe(1);
      expect(state.room.guests).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  for (const revoked of ["binding", "installation"] as const) {
    test(`revoking the ${revoked} withdraws the run while terminal evidence is pending`, async () => {
      const { handle, actor, flags, send, guests } = await fixture();
      const closing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        expect((await send("join")).status).toBe(200);
        flags.retire = () => {
          closing.resolve();
          return release.promise;
        };
        if (revoked === "binding") {
          await db
            .update(s.raviActorBindings)
            .set({ revokedAt: new Date() })
            .where(eq(s.raviActorBindings.id, actor.bindingId));
        } else {
          await db
            .update(s.localInstallations)
            .set({ revokedAt: new Date() })
            .where(eq(s.localInstallations.id, actor.installationId));
        }
        await closing.promise;
        expect(flags.closed).toBe(1);
        expect(await guests()).toEqual([]);
        const runs = s.salasRoomRuns;
        async function markedClosed() {
          const [row] = await db.select({ at: runs.closedAt }).from(runs).where(eq(runs.roomId, handle.roomId));
          return row?.at;
        }
        for (let n = 0; n < 30 && !(await markedClosed()); n++) await Bun.sleep(10);
        expect(await markedClosed()).toBeTruthy();
        release.resolve();
        await handle.closed;
        expect((await send("renew")).status).toBe(revoked === "binding" ? 403 : 404);
      } finally {
        release.resolve();
        await handle.close();
      }
    });
  }

  test("stream setup consumes the short join budget without extending the adapter deadline", async () => {
    const { handle, flags, send, guests } = await fixture();
    const clock = spyOn(Date, "now");
    try {
      const until = Date.now() + 1500;
      // Open runs after the independent command check, before dispatch.
      flags.onOpen = () => {
        clock.mockReturnValue(until - 600);
      };
      expect((await send("join", { until })).status).toBe(200);
      expect(flags.commands).toEqual([{ op: "join", until }]);
      const leaveUntil = Date.now() + 400;
      expect((await send("leave", { until: leaveUntil })).status).toBe(200);
      expect(flags.commands[1]).toEqual({ op: "leave", until: leaveUntil });
      expect(flags.closed).toBe(1);
      expect(await guests()).toEqual([]);
    } finally {
      clock.mockRestore();
      await handle.close();
    }
  });

  test("a longer leave order is capped at the renewed visit deadline", async () => {
    const { handle, flags, send, guests } = await fixture();
    const clock = spyOn(Date, "now");
    try {
      const until = Date.now() + 650;
      flags.onOpen = () => {
        clock.mockReturnValue(until - 450);
      };
      expect((await send("join", { until })).status).toBe(200);
      const renewedUntil = until + 1000;
      expect((await send("renew", { until: renewedUntil })).status).toBe(200);
      expect((await send("leave", { until: renewedUntil + 2000 })).status).toBe(200);
      expect(flags.commands).toEqual([
        { op: "join", until },
        { op: "leave", until: renewedUntil },
      ]);
      expect(flags.closed).toBe(1);
      expect(await guests()).toEqual([]);
    } finally {
      clock.mockRestore();
      await handle.close();
    }
  });

  test("expiry during stream setup prevents dispatch but still requires terminal withdrawal", async () => {
    const { handle, flags, send, guests } = await fixture();
    const clock = spyOn(Date, "now");
    try {
      const until = Date.now() + 1500;
      flags.onOpen = () => {
        clock.mockReturnValue(until);
      };
      expect((await send("join", { until })).status).toBe(404);
      expect(flags.opened).toBe(1);
      expect(flags.commands).toEqual([]);
      expect(flags.closed).toBe(1);
      expect(await guests()).toEqual([]);
    } finally {
      clock.mockRestore();
      await handle.close();
    }
  });

  for (const reason of ["abort", "expiry"] as const) {
    for (const lateEffect of [false, true]) {
      const outcome = lateEffect ? "drains a dispatched effect" : "suppresses activation";
      test(`late join after ${reason} ${outcome} before admitting a successor`, async () => {
        const { handle, flags, send, entry, actor, link, body, issue, effects, guests } = await fixture();
        const started = Promise.withResolvers<void>();
        const closing = Promise.withResolvers<void>();
        const complete = Promise.withResolvers<void>();
        const acknowledge = Promise.withResolvers<void>();
        const abort = new AbortController();
        try {
          flags.lateEffect = lateEffect;
          flags.pause = () => {
            started.resolve();
            return complete.promise;
          };
          flags.retire = () => {
            closing.resolve();
            return acknowledge.promise;
          };
          const cmd = body("join", { until: Date.now() + (reason === "abort" ? 5000 : 500) });
          issue(cmd);
          const joining = visit(new Request(actor.request(link, cmd), { signal: abort.signal }));
          await started.promise;
          expect(flags.commands).toEqual([{ op: "join", until: cmd.until }]);
          const pending = effects.get(entry)!;
          expect(flags.closed).toBe(0);
          expect((await send("join", { entry: id() })).status).toBe(409);
          if (reason === "abort") abort.abort();
          await closing.promise;
          expect(flags.closed).toBe(1);
          expect(await guests()).toEqual([]);

          // Normal cancellation suppresses activation. Also simulate a runner
          // that must undo a late write before it can acknowledge retirement.
          complete.resolve();
          expect(await pending).toBe("connected");
          expect(await guests()).toEqual(lateEffect ? ["guest-" + entry] : []);
          expect((await send("join", { entry: id() })).status).toBe(409);
          acknowledge.resolve();
          expect((await joining).status).toBe(503);
          expect(await guests()).toEqual([]);
          expect((await send("renew")).status).toBe(404);
          expect(await guests()).toEqual([]);

          flags.lateEffect = false;
          const next = id();
          expect((await send("join", { entry: next })).status).toBe(200);
          expect((await send("leave")).status).toBe(404);
          expect(await guests()).toEqual(["guest-" + next]);
          expect((await send("renew", { entry: next })).status).toBe(200);
        } finally {
          complete.resolve();
          acknowledge.resolve();
          await handle.close();
        }
      });
    }
  }

  for (const op of ["join", "renew", "leave"] as const) {
    test(`a stalled ${op} reply cannot lock the room or mutate a later visit`, async () => {
      const { handle, flags, send, entry, effects, guests } = await fixture();
      const late = Promise.withResolvers<void>();
      try {
        if (op !== "join") expect((await send("join")).status).toBe(200);
        flags.pause = () => late.promise;
        expect((await send(op, { until: Date.now() + 350 })).status).toBe(503);
        expect(flags.closed).toBe(1);
        const pending = effects.get(entry)!;
        expect(await guests()).toEqual([]);
        flags.pause = async () => {};
        const next = id();
        expect((await send("join", { entry: next })).status).toBe(200);
        late.resolve();
        const replies = { join: "connected", renew: true, leave: "disconnected" };
        expect(await pending).toBe(replies[op]);
        expect(await guests()).toEqual(["guest-" + next]);
        expect((await send("renew", { entry: next })).status).toBe(200);
      } finally {
        late.resolve();
        await handle.close();
      }
    });
  }

  test("a launcher without a terminal acknowledgement cannot dispatch a command", async () => {
    const { handle, flags, send } = await fixture();
    try {
      flags.missingAck = true;
      let sent = false;
      flags.pause = async () => {
        sent = true;
      };
      expect((await send("join")).status).toBe(503);
      expect(sent).toBe(false);
      expect(flags.closed).toBe(1);
    } finally {
      await handle.close();
    }
  });

  test("a positive terminal receipt with the guest still present cannot release the slot", async () => {
    const { handle, flags, send, state, entry } = await fixture();
    try {
      expect((await send("join")).status).toBe(200);
      flags.residual = true;
      expect((await send("leave")).status).toBe(503);
      await handle.closed;
      expect(state.room.guests).toEqual(["guest-" + entry]);
      expect((await send("join", { entry: id() })).status).toBe(404);
      expect(flags.opened).toBe(1);
    } finally {
      await handle.close();
    }
  });

  test("revocation during the terminal acknowledgement prevents leave confirmation", async () => {
    const { handle, flags, send, records, state } = await fixture();
    try {
      expect((await send("join")).status).toBe(200);
      flags.retire = async () => {
        records.clear();
      };
      expect((await send("leave")).status).toBe(404);
      expect(state.room.guests).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  for (const failure of ["close throws", "closed rejects"] as const) {
    test(`terminal error retires the run when ${failure}`, async () => {
      const { handle, send, flags } = await fixture();
      try {
        expect((await send("join")).status).toBe(200);
        flags.throwOnClose = failure === "close throws";
        if (!flags.throwOnClose) {
          flags.retire = async () => {
            throw new Error("Test acknowledgement failed");
          };
        }
        expect((await send("leave")).status).toBe(503);
        await handle.closed;
        expect(flags.closed).toBe(1);
        expect((await send("join", { entry: id() })).status).toBe(404);
        expect(flags.opened).toBe(1);
      } finally {
        await handle.close();
      }
    });
  }

  test("visit startup refuses an unexpected guest before publishing the run", async () => {
    const { link } = await room();
    const runner = controlled();
    runner.state.room.guests = ["guest-" + id()];
    const launch = startSalasRunner(auth.request(link), runner.launch, {
      authorize: () => null,
      verifiedCommand: () => null,
      open() {
        throw new Error("Unexpected dispatch");
      },
    });
    try {
      await expect(launch).rejects.toMatchObject({ status: 404 });
    } finally {
      await (await launch.catch(() => undefined))?.close();
    }
  });

  for (const event of ["idle guest", "retired guest", "extra guest", "missing guest", "swapped guest"] as const) {
    test(`heartbeat stops the run on an unexpected guest list: ${event}`, async () => {
      const { handle, flags, state, entry, send, actor, link } = await fixture();
      try {
        if (event !== "idle guest") expect((await send("join")).status).toBe(200);
        if (event === "retired guest") expect((await send("leave")).status).toBe(200);
        const list = state.room.guests;
        if (event === "swapped guest" || event === "missing guest") list.length = 0;
        if (event !== "missing guest") list.push("guest-" + (event === "retired guest" ? entry : id()));
        expect((await POST(actor.request(link))).status).toBe(404);
        await handle.closed;
        expect(flags.closed).toBe(event === "idle guest" ? 0 : 1);
        expect((await send("join", { entry: id() })).status).toBe(404);
      } finally {
        await handle.close();
      }
    });
  }

  for (const op of ["join", "leave"] as const) {
    test(`a heartbeat tolerates an empty guest list during a pending ${op}`, async () => {
      const { handle, flags, send, actor, link, state } = await fixture();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        if (op === "leave") expect((await send("join")).status).toBe(200);
        flags.pause = () => {
          state.room.guests = [];
          started.resolve();
          return release.promise;
        };
        const result = send(op);
        await started.promise;
        expect((await POST(actor.request(link))).status).toBe(200);
        release.resolve();
        expect((await result).status).toBe(200);
      } finally {
        release.resolve();
        await handle.close();
      }
    });
  }

  test("a heartbeat sampled before a visit change cannot retire the successor", async () => {
    const { handle, flags, send, actor, link, guests } = await fixture();
    const sampled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      expect((await send("join")).status).toBe(200);
      flags.afterSample = () => {
        flags.afterSample = async () => {};
        sampled.resolve();
        return release.promise;
      };
      await sampled.promise;
      expect((await send("leave")).status).toBe(200);
      const next = id();
      expect((await send("join", { entry: next })).status).toBe(200);
      release.resolve();
      expect((await POST(actor.request(link))).status).toBe(200);
      expect(await guests()).toEqual(["guest-" + next]);
    } finally {
      release.resolve();
      await handle.close();
    }
  });

  test("the same two-second timer covers terminal acknowledgement and the control sample", async () => {
    const { handle, flags, send } = await fixture();
    const closing = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    const sampled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const clock = spyOn(globalThis, "setTimeout");
    try {
      expect((await send("join")).status).toBe(200);
      flags.retire = () => {
        closing.resolve();
        return ack.promise;
      };
      const leave = send("leave");
      await closing.promise;
      // Capture the real deadline before the ack, then fire it deterministically
      // while the response to the subsequent control read is still withheld.
      const index = clock.mock.calls.findIndex(([, ms]) => ms === 2000);
      expect(index).toBeGreaterThanOrEqual(0);
      const expire = clock.mock.calls[index]![0];
      const deadline = clock.mock.results[index]!.value as ReturnType<typeof setTimeout>;
      flags.afterSample = () => {
        sampled.resolve();
        return release.promise;
      };
      ack.resolve();
      await sampled.promise;
      expect(deadline.hasRef()).toBe(true);
      expect(clock.mock.calls.filter(([, ms]) => ms === 2000)).toHaveLength(1);
      expire();
      expect((await leave).status).toBe(503);
      release.resolve();
      await handle.closed;
      expect((await send("join", { entry: id() })).status).toBe(404);
    } finally {
      clock.mockRestore();
      ack.resolve();
      release.resolve();
      await handle.close();
    }
  });

  test("an unacknowledged close retires the run within a bounded time", async () => {
    const { handle, flags, send } = await fixture();
    try {
      flags.retire = () => new Promise<void>(() => {});
      flags.report = false;
      expect((await send("join")).status).toBe(503);
      await handle.closed;
      expect((await send("join", { entry: id() })).status).toBe(404);
      expect(flags.opened).toBe(1);
    } finally {
      await handle.close();
    }
  });

  for (const guests of [[], ["guest-" + id()]]) {
    test(`positive renew observation fails with ${guests.length ? "another" : "no"} guest in the open room`, async () => {
      const { handle, flags, state, send } = await fixture();
      try {
        expect((await send("join")).status).toBe(200);
        state.room.guests = [...guests];
        expect((await send("renew")).status).toBe(503);
        expect(flags.observed).toBe(1);
        expect(flags.closed).toBe(1);
        expect(state.open && state.room.running && state.room.ready).toBe(true);
        expect(state.room.guests).toEqual(guests);
        expect((await send("renew")).status).toBe(404);
        if (guests.length) {
          await handle.closed;
          expect((await send("join", { entry: id() })).status).toBe(404);
          expect(flags.opened).toBe(1);
        }
      } finally {
        await handle.close();
      }
    });
  }

  test("without renew an idle visit expires and cannot be revived", async () => {
    const { handle, flags, send } = await fixture();
    try {
      expect((await send("join", { until: Date.now() + 500 })).status).toBe(200);
      await Bun.sleep(600);
      expect(flags.closed).toBe(1);
      expect((await send("renew")).status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  test("only the live execution resolves, including after another request and a repeated close", async () => {
    const { requestId, link } = await room();
    const resolve = () => POST(auth.request(link));
    expect((await resolve()).status).toBe(404);
    const control = controlled();
    const handle = await startSalasRunner(auth.request(link), control.launch);
    try {
      const response = await resolve();
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        requestId,
        roomId: handle.roomId,
        roomName: "lab",
        startedAt: control.state.room.started_at,
      });
      expect((await POST(auth.request((await room()).link))).status).toBe(404);
      expect((await POST(auth.request(link.replace(host, "other-" + host)))).status).toBe(404);
      expect((await POST(auth.request(link.replace(host, "custom.example.org")))).status).toBe(404);
      expect((await POST((await login(otherOrg)).request(link))).status).toBe(404);
      expect((await POST((await login(org)).request(link))).status).toBe(404);
      await expect(startSalasRunner(auth.request(link), control.launch)).rejects.toMatchObject({ status: 409 });
    } finally {
      await Promise.all([handle.close(), handle.close()]);
    }
    expect((await resolve()).status).toBe(404);
    await expect(startSalasRunner(auth.request(link), control.launch)).rejects.toMatchObject({ status: 409 });
  });

  test("neither body fields nor a missing caller can select an execution or a user", async () => {
    const { link } = await room();
    for (const field of [
      "userId",
      "roomId",
      "status",
      "organizationId",
      "projectId",
      "requestId",
      "agentId",
      "contactId",
    ]) {
      expect((await POST(auth.request(link, { [field]: id() }))).status).toBe(400);
    }
    for (const bad of [
      link + "?q=1",
      link + "#",
      link + "/",
      link.replace("https:", "http:"),
      link.replace(host, "user@" + host),
    ]) {
      expect((await POST(auth.request(bad))).status).toBe(400);
    }
    const anonymous = auth.request(link);
    anonymous.headers.delete("authorization");
    expect((await POST(anonymous)).status).toBe(401);
    const owner = (await login(org, person)).request(link);
    owner.headers.delete("x-ravi-actor-contact");
    expect((await POST(owner)).status).toBe(403);
    const intruder = auth.request(link);
    intruder.headers.set("x-ravi-actor-contact", id());
    await expect(startSalasRunner(intruder, controlled().launch)).rejects.toMatchObject({ status: 403 });
  });

  test("only the exhausted binding is rate limited before the wait", async () => {
    const { link } = await room();
    const actor = await login(org);
    const key = `salas:resolve:${actor.installationId}:${actor.bindingId}`;
    // Fill the real in-process bucket without repeating the entire login flow 119 times.
    for (let i = 0; i < 119; i++) isRateLimited({ key, limit: 120, windowMs: 60_000 });
    expect((await POST(actor.request(link))).status).toBe(404);
    expect((await POST(actor.request(link))).status).toBe(429);
    expect((await POST(auth.request(link))).status).toBe(404);
  });

  test("a successful lookup grants no access after revocation", async () => {
    const { link } = await room();
    const loginOwner = await login(org, person);
    const query = () => POST(loginOwner.request(link));
    const handle = await startSalasRunner(loginOwner.request(link), controlled().launch);
    try {
      expect((await query()).status).toBe(200);
      setEntitlementsForTests({ [org]: { "console.salas": { enabled: false } } });
      expect((await query()).status).toBe(404);
      setEntitlementsForTests({ [org]: { "console.salas": { enabled: true } } });
      await db
        .update(s.raviActorBindings)
        .set({ revokedAt: new Date() })
        .where(eq(s.raviActorBindings.id, loginOwner.bindingId));
      expect((await query()).status).toBe(403);
      await handle.closed;
    } finally {
      await handle.close();
    }
  });

  test("project read withdrawn between request and fresh observation prevents release", async () => {
    const { link } = await room();
    const [role] = await db
      .insert(s.organizationRoles)
      .values({
        organizationId: org,
        scope: "organization",
        key: "salas-only",
        label: "Salas only",
        actions: ["console.salas.access"],
      })
      .returning({ id: s.organizationRoles.id });
    const member = and(eq(s.organizationMemberships.organizationId, org), eq(s.organizationMemberships.userId, person));
    await db.update(s.organizationMemberships).set({ roleId: role!.id }).where(member);
    const [grant] = await db
      .insert(s.projectMemberships)
      .values({
        projectId,
        userId: person,
        roleId: await roleIdFor(org, "viewer", "project"),
      })
      .returning({ id: s.projectMemberships.id });
    let withdraw = false;
    const control = controlled(async () => {
      if (withdraw)
        await db.update(s.projectMemberships).set({ status: "removed" }).where(eq(s.projectMemberships.id, grant!.id));
    });
    const handle = await startSalasRunner(auth.request(link), control.launch);
    try {
      expect((await POST(auth.request(link))).status).toBe(200);
      withdraw = true;
      expect((await POST(auth.request(link))).status).toBe(404);
    } finally {
      await handle.close();
      await db
        .update(s.organizationMemberships)
        .set({ roleId: await roleIdFor(org, "owner") })
        .where(member);
    }
  });

  test("POST waits for a read started after lookup even with a slow in-flight read", async () => {
    const { link } = await room();
    let reads = 0;
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const control = controlled(async () => {
      if (++reads === 1) return;
      entered();
      await Bun.sleep(800);
    });
    const handle = await startSalasRunner(auth.request(link), control.launch);
    try {
      await inFlight;
      expect((await POST(auth.request(link))).status).toBe(200);
      expect(reads).toBeGreaterThanOrEqual(3);
    } finally {
      await handle.close();
    }
  }, 12000);

  for (const flag of ["running", "ready"] as const) {
    test(`POST refuses a still-published room during shutdown when ${flag} becomes false`, async () => {
      const { link } = await room();
      const control = controlled();
      const handle = await startSalasRunner(auth.request(link), control.launch);
      try {
        // The process and control socket survive cleanup, with the very same name and start.
        control.state.room[flag] = false;
        expect(control.state.open).toBe(true);
        expect((await POST(auth.request(link))).status).toBe(404);
        await handle.closed;
      } finally {
        await handle.close();
      }
    });

    test(`startup needs explicit ${flag} from the presence service`, async () => {
      const { link } = await room();
      const control = controlled();
      Reflect.deleteProperty(control.state.room, flag);
      await expect(startSalasRunner(auth.request(link), control.launch)).rejects.toThrow("No open room");
      expect((await POST(auth.request(link))).status).toBe(404);
    });
  }

  test("the host rejects oversized state even when the metadata would be valid", async () => {
    const { link } = await room();
    const control = controlled();
    control.state.transcript = ["x".repeat(16384)];
    await expect(startSalasRunner(auth.request(link), control.launch)).rejects.toThrow("too large");
    expect((await POST(auth.request(link))).status).toBe(404);
  });

  for (const change of ["site", "project", "revoked", "decommissioned", "drifted", "approval"] as const) {
    test(`a change in ${change} invalidates access and stops the runner without a close request`, async () => {
      const { link } = await room();
      const actor = await login(org);
      const handle = await startSalasRunner(actor.request(link), controlled().launch);
      try {
        if (change === "site")
          await db.update(s.pageSites).set({ status: "disabled" }).where(eq(s.pageSites.id, siteId));
        if (change === "project")
          await db.update(s.projects).set({ status: "archived" }).where(eq(s.projects.id, projectId));
        if (change === "approval")
          await db
            .update(s.raviActorBindings)
            .set({ linkedBy: executor })
            .where(eq(s.raviActorBindings.id, actor.bindingId));
        if (change === "revoked" || change === "decommissioned" || change === "drifted") {
          const patch =
            change === "revoked"
              ? { revokedAt: new Date() }
              : change === "decommissioned"
                ? { decommissionedAt: new Date() }
                : { installState: "drifted" as const };
          await db.update(s.localInstallations).set(patch).where(eq(s.localInstallations.id, actor.installationId));
        }
        const response = await POST(actor.request(link));
        expect([401, 403, 404]).toContain(response.status);
        await handle.closed;
      } finally {
        await handle.close();
        if (change === "site") await db.update(s.pageSites).set({ status: "active" }).where(eq(s.pageSites.id, siteId));
        if (change === "project")
          await db.update(s.projects).set({ status: "active" }).where(eq(s.projects.id, projectId));
      }
    });
  }

  test("an executor scoped to individual projects cannot delegate resolution", async () => {
    const { link } = await room();
    const handle = await startSalasRunner(auth.request(link), controlled().launch);
    const member = and(
      eq(s.organizationMemberships.organizationId, org),
      eq(s.organizationMemberships.userId, executor),
    );
    try {
      const [role] = await db
        .insert(s.organizationRoles)
        .values({
          organizationId: org,
          scope: "organization",
          key: "restricted-executor",
          label: "Restricted",
          actions: ["console.salas.access"],
        })
        .returning({ id: s.organizationRoles.id });
      await db.update(s.organizationMemberships).set({ roleId: role!.id }).where(member);
      expect((await POST(auth.request(link))).status).toBe(403);
    } finally {
      await db
        .update(s.organizationMemberships)
        .set({ roleId: await roleIdFor(org, "owner") })
        .where(member);
      await handle.close();
    }
  });

  test("a failed launch cannot supply a destination", async () => {
    const { link } = await room();
    const control = controlled();
    control.state.open = false;
    await expect(startSalasRunner(auth.request(link), control.launch)).rejects.toThrow("No open room");
    expect((await POST(auth.request(link))).status).toBe(404);
  });

  for (const event of ["exit", "closed", "restart", "expired"] as const) {
    test(`invalidates after ${event}, without accepting a stale observation`, async () => {
      const { link } = await room();
      const control = controlled();
      const handle = await startSalasRunner(auth.request(link), control.launch);
      try {
        if (event === "closed") control.state.open = false;
        if (event === "exit") control.exit();
        if (event === "restart") control.state.room.started_at++;
        if (event === "expired")
          await db
            .update(s.salasRoomRuns)
            .set({ observedAt: sql`now() - interval '6 seconds'` })
            .where(eq(s.salasRoomRuns.roomId, handle.roomId));
        expect((await POST(auth.request(link))).status).toBe(404);
        await handle.closed;
        const [stored] = await db.select().from(s.salasRoomRuns).where(eq(s.salasRoomRuns.roomId, handle.roomId));
        expect(stored?.closedAt).toBeInstanceOf(Date);
      } finally {
        await handle.close();
      }
    });
  }
});
