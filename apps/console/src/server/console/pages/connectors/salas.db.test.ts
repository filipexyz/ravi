import { createRoomEntry } from "@/server/console/salas/room-entry";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";

import type { ConsoleAuthState } from "@/lib/auth/session";
import { moveAdminProject } from "@/server/admin/projects";
import { createExec, type ExecClient } from "@/pages-runtime/exec";
import { RaviError } from "@/pages-runtime/errors";
import { ConsoleApiError } from "@/server/console/api-error";
import { roleIdFor, withRoleIds } from "@/server/console/authorization/test-helpers";
import { setEntitlementsForTests } from "@/server/console/entitlements";
import {
  consumePagesClaimCode, findPagesSessionByToken,
  createPagesCaptureSession,
  createPagesClaimCode,
  pagesPrivateAuthRepositoryForDb,
} from "@/server/console/pages/auth";
import {
  SALAS_AGENTS_CREATE_ACTION_ID,
  SALAS_AGENTS_LIST_ACTION_ID,
  SALAS_AGENTS_UPDATE_ACTION_ID,
  LIVE_ROOM_ACTIONS, ROOM_ENTER, ROOM_CONDUCT, ROOM_END,
  SALAS_CONNECTOR_ACTION_IDS,
  SALAS_ROOMS_REQUEST_ACTION_ID,
  SALAS_ROOMS_REQUESTS_GET_ACTION_ID,
  snapshotConnectorUsesFromManifest,
} from "@/server/console/pages/connectors/catalog";
import {
  execPagesConnector,
  getPagesConnectorCatalog,
  pagesConnectorExecErrorBody,
  type PagesConnectorHostDeps,
} from "@/server/console/pages/connectors/host";
import { createAgentProfile, listAgentProfiles, requestRoom, salasCallerForPagesViewer, type SalasCaller } from "@/server/console/salas";
import { db, schema } from "@/server/db";
import { SALAS_LIMITS } from "@/shared/salas/contract";
import type { PageKit } from "@/shared/widgets/types";

// The path of a Page that uses the Salas SDK, end to end against a migrated Console database: the exec client of the
// Pages runtime (`ravi.exec`, `src/pages-runtime/exec.ts`) -> the Pages connector host -> the Salas services -> Postgres.
//
// Real here: the viewer's sign-in (a claim code issued and consumed through `pages/auth.ts`, which gives a
// `human_viewer` session row), the organization and project memberships and their seeded roles, the session check of
// every exec, the Salas services and every row they write.
// Stood in: the hop from the page to the Console (the Pages Worker posts `{ host, id, input, origin, pagesSession }` to
// the exec route; `workerFetch` calls the same host function with the same fields), the `uses` a ship would have
// stored on the release, the `console.salas` gate where a test says so, and the in-memory rate limiter.
//
// Runs only with SALAS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; it creates and
// deletes its own fixtures.
const url = process.env.SALAS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

process.env.RAVI_PAGES_AUTH_SESSION_SECRET ??= "test_pages_auth_secret_1234567890";

const TEST_TIMEOUT_MS = 60_000;
const suffix = randomUUID().slice(0, 8);

const orgOne = { id: randomUUID(), slug: `salas-one-${suffix}` };
const orgTwo = { id: randomUUID(), slug: `salas-two-${suffix}` };
// ana reads every project of organization one through her organization role; bia and lia only project A, through a
// project membership; caio belongs to organization two.
const ana = { id: randomUUID(), email: `salas-${suffix}-ana@example.test`, organizationId: orgOne.id };
const bia = { id: randomUUID(), email: `salas-${suffix}-bia@example.test`, organizationId: orgOne.id };
const lia = { id: randomUUID(), email: `salas-${suffix}-lia@example.test`, organizationId: orgOne.id };
const caio = { id: randomUUID(), email: `salas-${suffix}-caio@example.test`, organizationId: orgTwo.id };
// nina holds a role of organization one that an owner made: the developer's actions plus `console.salas.access`.
const nina = { id: randomUUID(), email: `salas-${suffix}-nina@example.test`, organizationId: orgOne.id };
const projectA = { id: randomUUID(), slug: `salas-a-${suffix}`, organizationId: orgOne.id };
const projectB = { id: randomUUID(), slug: `salas-b-${suffix}`, organizationId: orgOne.id };
const projectC = { id: randomUUID(), slug: `salas-c-${suffix}`, organizationId: orgTwo.id };
const siteA = { id: randomUUID(), host: `salas-a-${suffix}.pages.example.test`, project: projectA };
const siteB = { id: randomUUID(), host: `salas-b-${suffix}.pages.example.test`, project: projectB };
const siteC = { id: randomUUID(), host: `salas-c-${suffix}.pages.example.test`, project: projectC };

const siteD = { id: randomUUID(), host: `salas-d-${suffix}.pages.example.test`, project: projectC };

type Person = typeof ana;
type Site = typeof siteA;

// This release declares profile and request operations only.
const SALAS_USES = [...SALAS_CONNECTOR_ACTION_IDS].filter((id) => !LIVE_ROOM_ACTIONS.has(id));

/** What `ravi pages ship --uses ravi.salas.*` stores on the release the site serves. */
const declaredUses: PagesConnectorHostDeps["loadUsesSnapshot"] = async () => snapshotConnectorUsesFromManifest(SALAS_USES)!;

/** The host as a deployed Console runs it, with Salas on for the organization and the page declaring `ravi.salas.*`. */
function salasOn(): PagesConnectorHostDeps {
  return { isRateLimited: () => false, loadUsesSnapshot: declaredUses, salasFeatureEnabled: async () => true };
}

/** The viewer signs in to the site as a member does: a claim code for the page, consumed on the page's host. */
async function signIn(person: Person, site: Site): Promise<string> {
  const membership = await pagesPrivateAuthRepositoryForDb().findOrganizationMembership({
    organizationId: person.organizationId,
    userId: person.id,
  });
  if (!membership) throw new Error("The test person has no organization membership.");
  const claim = await createPagesClaimCode({
    auth: {
      mode: "workos",
      initialAuth: { user: { id: person.id }, sessionId: randomUUID() },
    } as ConsoleAuthState,
    requestId: randomUUID(),
    returnTo: `https://${site.host}/`,
    workspace: {
      mode: "workos",
      user: { id: person.id },
      organization: { id: person.organizationId },
      membership: { role: membership.role },
    },
  });
  const code = new URL(claim.claimUrl).searchParams.get("code");
  const session = await consumePagesClaimCode({ code: code ?? "", host: site.host, requestId: randomUUID() });
  if (!session) throw new Error("The claim code was not accepted.");
  return session.sessionToken;
}

/**
 * The hop between the page and the Console. The runtime posts `{ id, input }` to `/_ravi/connectors/exec` on the
 * page's own origin; the Pages Worker adds the host, the Origin and the session cookie and posts them to the Console,
 * whose route answers `execPagesConnector`'s result or its error body.
 */
function workerFetch(input: { site: Site; sessionToken: string | null; origin?: string | null; deps: PagesConnectorHostDeps }) {
  return async (_path: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { id: unknown; input: unknown };
    try {
      const result = await execPagesConnector(
        {
          host: input.site.host,
          id: body.id,
          input: body.input,
          origin: input.origin === undefined ? `https://${input.site.host}` : input.origin,
          pagesSession: input.sessionToken,
          requestId: randomUUID(),
        },
        input.deps,
      );
      return Response.json(result);
    } catch (error) {
      if (error instanceof ConsoleApiError) {
        return Response.json(pagesConnectorExecErrorBody(error), { status: error.status });
      }
      throw error;
    }
  };
}

/** The exec client a page gets from `ravi.js`, for a page whose kit declares the Salas ids. */
function pageClient(input: { site: Site; sessionToken: string | null; origin?: string | null; uses?: string[]; deps?: PagesConnectorHostDeps }): ExecClient {
  const kit: PageKit = { v: 1, runtime: "test", locale: "en", theme: null, widgets: {}, instances: {}, actions: [], uses: input.uses ?? SALAS_USES };
  return createExec(kit, {
    fetch: workerFetch({ ...input, deps: input.deps ?? salasOn() }),
    sleep: async () => {},
    now: () => Date.now(),
    random: () => 0.5,
    version: "test",
  });
}

type Outcome = { ok: true; output: any } | { ok: false; code: string; status: number };

async function call(client: ExecClient, id: string, input: unknown = {}): Promise<Outcome> {
  try {
    return { ok: true, output: await client.exec(id, input) };
  } catch (error) {
    if (error instanceof RaviError) return { ok: false, code: error.code, status: error.status };
    throw error;
  }
}

function refused(code: string, status: number): Outcome {
  return { ok: false, code, status };
}

const key = (label: string) => `${label}-${randomUUID()}`;

async function profileRows(projectId: string) {
  return db.select().from(schema.salasAgentProfiles).where(eq(schema.salasAgentProfiles.projectId, projectId));
}

describeDb("Salas through the Pages SDK (db)", () => {
  let anaA: ExecClient;
  let anaB: ExecClient;
  let biaA: ExecClient;
  let liaA: ExecClient;
  let caioC: ExecClient;
  let anaTokenA = "";

  beforeAll(async () => {
    await db.insert(schema.users).values(
      [ana, bia, lia, caio, nina].map((person) => ({ id: person.id, primaryEmail: person.email, displayName: person.email })),
    );
    await db.insert(schema.organizations).values([
      { id: orgOne.id, slug: orgOne.slug, name: "Salas test one" },
      { id: orgTwo.id, slug: orgTwo.slug, name: "Salas test two" },
    ]);
    await db.insert(schema.organizationMemberships).values(
      await withRoleIds([
        { organizationId: orgOne.id, userId: ana.id, role: "developer" },
        { organizationId: orgOne.id, userId: bia.id, role: "viewer" },
        { organizationId: orgOne.id, userId: lia.id, role: "viewer" },
        { organizationId: orgTwo.id, userId: caio.id, role: "developer" },
      ]),
    );
    const [developer] = await db
      .select({ actions: schema.organizationRoles.actions })
      .from(schema.organizationRoles)
      .where(eq(schema.organizationRoles.id, await roleIdFor(orgOne.id, "developer")));
    const [salasRole] = await db
      .insert(schema.organizationRoles)
      .values({
        organizationId: orgOne.id,
        scope: "organization",
        key: "salas-member",
        label: "Salas member",
        actions: [...(developer?.actions ?? []), "console.salas.access"],
      })
      .returning({ id: schema.organizationRoles.id });
    await db.insert(schema.organizationMemberships).values({ organizationId: orgOne.id, userId: nina.id, roleId: salasRole!.id });
    await db.insert(schema.projects).values(
      [projectA, projectB, projectC].map((project) => ({
        id: project.id,
        organizationId: project.organizationId,
        slug: project.slug,
        name: project.slug,
      })),
    );
    await db.insert(schema.projectMemberships).values(
      await withRoleIds([
        { projectId: projectA.id, userId: bia.id, role: "viewer" },
        { projectId: projectA.id, userId: lia.id, role: "viewer" },
      ]),
    );
    await db.insert(schema.pageSites).values(
      [siteA, siteB, siteC, siteD].map((site) => ({
        id: site.id,
        organizationId: site.project.organizationId,
        projectId: site.project.id,
        slug: site.host.split(".")[0]!,
        defaultHostname: site.host,
      })),
    );

    anaTokenA = await signIn(ana, siteA);
    anaA = pageClient({ site: siteA, sessionToken: anaTokenA });
    anaB = pageClient({ site: siteB, sessionToken: await signIn(ana, siteB) });
    biaA = pageClient({ site: siteA, sessionToken: await signIn(bia, siteA) });
    liaA = pageClient({ site: siteA, sessionToken: await signIn(lia, siteA) });
    caioC = pageClient({ site: siteC, sessionToken: await signIn(caio, siteC) });
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    setEntitlementsForTests(null);
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgOne.id}::uuid, ${orgTwo.id}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, [ana.id, bia.id, lia.id, caio.id, nina.id]));
  });

  test(
    "a page creates the viewer's profile, lists it and edits it by version",
    async () => {
      const createKey = key("create");
      const created = await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, {
        name: "  Nina  ",
        voice: "voz-clara",
        persona: "Fala pouco.\nPergunta antes de responder.",
        idempotencyKey: createKey,
      });
      expect(created).toEqual({ ok: true, output: { agentId: expect.any(String), version: 1 } });
      if (!created.ok) return;
      const agentId = created.output.agentId as string;

      // The owner, the organization and the project are the session's and the site's.
      const [row] = await db.select().from(schema.salasAgentProfiles).where(eq(schema.salasAgentProfiles.id, agentId));
      expect(row).toMatchObject({ ownerUserId: ana.id, organizationId: orgOne.id, projectId: projectA.id, name: "Nina", version: 1 });

      const listed = await call(anaA, SALAS_AGENTS_LIST_ACTION_ID);
      expect(listed).toEqual({ ok: true, output: { items: [{ agentId, version: 1 }] } });

      const updateKey = key("update");
      const update = { agentId, expectedVersion: 1, persona: "Fala pouco.", idempotencyKey: updateKey };
      expect(await call(anaA, SALAS_AGENTS_UPDATE_ACTION_ID, update)).toEqual({ ok: true, output: { agentId, version: 2 } });

      // A stale version changes nothing.
      expect(await call(anaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId, expectedVersion: 1, name: "Outra", idempotencyKey: key("stale") })).toEqual(
        refused("version_conflict", 409),
      );
      // An update has to name something to change, and the version it read.
      expect(await call(anaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId, expectedVersion: 2, idempotencyKey: key("empty") })).toEqual(
        refused("payload_invalid", 400),
      );
      expect(await call(anaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId, name: "Outra", idempotencyKey: key("noversion") })).toEqual(
        refused("payload_invalid", 400),
      );

      const after = await call(anaA, SALAS_AGENTS_LIST_ACTION_ID);
      expect(after.ok && after.output.items).toEqual([{ agentId, version: 2 }]);
      const [updated] = await db.select().from(schema.salasAgentProfiles).where(eq(schema.salasAgentProfiles.id, agentId));
      expect(updated).toMatchObject({ name: "Nina", voice: "voz-clara", persona: "Fala pouco.", version: 2 });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a write repeated with the same key answers the first answer and writes nothing more",
    async () => {
      const createKey = key("create");
      const input = { name: "Teo", voice: "voz-grave", idempotencyKey: createKey };
      const first = await call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, input);
      const again = await call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, input);
      expect(first.ok).toBe(true);
      expect(again).toEqual(first);
      if (!first.ok) return;
      const agentId = first.output.agentId as string;

      // Two pages sending the same create at once still make one profile.
      const sameKey = key("race");
      const race = await Promise.all([
        call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Rui", voice: "voz-grave", idempotencyKey: sameKey }),
        call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Rui", voice: "voz-grave", idempotencyKey: sameKey }),
      ]);
      expect(race[0].ok).toBe(true);
      expect(race[1]).toEqual(race[0]);
      // The same at the service, where nothing retries: both calls answer, with the one profile.
      const liaCaller = salasCallerForPagesViewer({
        organizationId: orgOne.id,
        projectId: projectA.id,
        userId: lia.id,
        siteId: siteA.id,
        pagesSessionId: randomUUID(),
        requestId: randomUUID(),
      });
      const direct = { name: "Lua", voice: "voz-grave", idempotencyKey: key("direct-race") };
      const answers = await Promise.all(Array.from({ length: 6 }, () => createAgentProfile(liaCaller, direct)));
      expect(answers[0]).toEqual({ agentId: expect.any(String), version: 1 });
      for (const answer of answers) expect(answer).toEqual(answers[0]!);

      // The same key with another request is refused, not applied.
      expect(await call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, { ...input, name: "Outro" })).toEqual(refused("idempotency_conflict", 409));

      const updateKey = key("update");
      const update = { agentId, expectedVersion: 1, voice: "voz-leve", idempotencyKey: updateKey };
      const updated = await call(liaA, SALAS_AGENTS_UPDATE_ACTION_ID, update);
      expect(updated).toEqual({ ok: true, output: { agentId, version: 2 } });
      // The repeat names version 1, which is no longer the stored one: it is recognized by its key, not re-applied.
      expect(await call(liaA, SALAS_AGENTS_UPDATE_ACTION_ID, update)).toEqual(updated);

      const lias = (await profileRows(projectA.id)).filter((profile) => profile.ownerUserId === lia.id);
      expect(lias.map((profile) => [profile.name, profile.voice, profile.version]).sort()).toEqual([
        ["Lua", "voz-grave", 1],
        ["Rui", "voz-grave", 1],
        ["Teo", "voz-leve", 2],
      ]);
      const operations = await db.select().from(schema.salasOperations).where(eq(schema.salasOperations.userId, lia.id));
      expect(operations.map((operation) => operation.operation).sort()).toEqual([
        "salas.agents.create",
        "salas.agents.create",
        "salas.agents.create",
        "salas.agents.update",
      ]);
      // What the record keeps is ids, versions and a hash.
      expect(JSON.stringify(operations)).not.toContain("voz-");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "two edits from the same version: one is applied, the other is a version conflict",
    async () => {
      const created = await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Duda", voice: "voz-clara", idempotencyKey: key("create") });
      if (!created.ok) throw new Error("create failed");
      const agentId = created.output.agentId as string;

      const results = await Promise.all([
        call(anaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId, expectedVersion: 1, name: "Duda A", idempotencyKey: key("a") }),
        call(anaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId, expectedVersion: 1, name: "Duda B", idempotencyKey: key("b") }),
      ]);
      const applied: Outcome[] = results.filter((result) => result.ok);
      const conflicted: Outcome[] = results.filter((result) => !result.ok);
      expect(applied).toEqual([{ ok: true, output: { agentId, version: 2 } }]);
      expect(conflicted).toEqual([refused("version_conflict", 409)]);

      const [row] = await db.select().from(schema.salasAgentProfiles).where(eq(schema.salasAgentProfiles.id, agentId));
      expect(row?.version).toBe(2);
      expect(["Duda A", "Duda B"]).toContain(row?.name ?? "");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the input cannot name an owner, an organization or a project",
    async () => {
      const before = (await profileRows(projectA.id)).length;
      for (const extra of [{ ownerUserId: bia.id }, { owner_user_id: bia.id }, { userId: bia.id }, { organizationId: orgTwo.id }, { projectId: projectB.id }]) {
        expect(await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Eva", voice: "voz-clara", idempotencyKey: key("owner"), ...extra })).toEqual(
          refused("payload_invalid", 400),
        );
        expect(await call(anaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Plantão", idempotencyKey: key("owner"), ...extra })).toEqual(
          refused("payload_invalid", 400),
        );
      }
      expect((await profileRows(projectA.id)).length).toBe(before);
      expect((await profileRows(projectB.id)).length).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "two people in one project: each reads and edits only their own",
    async () => {
      const anaProfile = await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Ana 1", voice: "voz-clara", persona: "segredo da ana", idempotencyKey: key("ana") });
      const biaProfile = await call(biaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Bia 1", voice: "voz-grave", persona: "segredo da bia", idempotencyKey: key("bia") });
      const anaRequest = await call(anaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala da Ana", idempotencyKey: key("ana-room") });
      if (!anaProfile.ok || !biaProfile.ok || !anaRequest.ok) throw new Error("setup failed");

      const biaList = await call(biaA, SALAS_AGENTS_LIST_ACTION_ID);
      expect(biaList.ok && biaList.output.items).toEqual([biaProfile.output]);
      expect(JSON.stringify(biaList)).not.toContain("segredo da ana");

      // Bia names Ana's profile: it does not exist for her, with or without the right version.
      for (const expectedVersion of [1, 2]) {
        expect(
          await call(biaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId: anaProfile.output.agentId, expectedVersion, name: "Tomada", idempotencyKey: key("take") }),
        ).toEqual(refused("not_found", 404));
      }
      expect(await call(biaA, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: anaRequest.output.requestId })).toEqual(refused("not_found", 404));

      const [untouched] = await db.select().from(schema.salasAgentProfiles).where(eq(schema.salasAgentProfiles.id, anaProfile.output.agentId));
      expect(untouched).toMatchObject({ ownerUserId: ana.id, name: "Ana 1", persona: "segredo da ana", version: 1 });

      // An idempotency key belongs to the person: Bia reusing Ana's key writes her own profile, never Ana's answer.
      const shared = key("shared");
      const anaShared = await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Mesma", voice: "voz-clara", idempotencyKey: shared });
      const biaShared = await call(biaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Mesma", voice: "voz-clara", idempotencyKey: shared });
      expect(anaShared.ok && biaShared.ok && anaShared.output.agentId !== biaShared.output.agentId).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "two projects: a profile and a request stay in the project of the page that wrote them",
    async () => {
      const inA = await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Só em A", voice: "voz-clara", idempotencyKey: key("a") });
      const requestInA = await call(anaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala de A", idempotencyKey: key("a-room") });
      if (!inA.ok || !requestInA.ok) throw new Error("setup failed");

      // Ana reads both projects, and the page of project B still shows none of what she keeps in project A.
      expect(await call(anaB, SALAS_AGENTS_LIST_ACTION_ID)).toEqual({ ok: true, output: { items: [] } });
      expect(await call(anaB, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId: inA.output.agentId, expectedVersion: 1, name: "Em B", idempotencyKey: key("b") })).toEqual(
        refused("not_found", 404),
      );
      expect(await call(anaB, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: requestInA.output.requestId })).toEqual(refused("not_found", 404));

      const inB = await call(anaB, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Só em B", voice: "voz-clara", idempotencyKey: key("b-create") });
      expect(inB.ok).toBe(true);
      expect((await profileRows(projectB.id)).map((profile) => [profile.name, profile.organizationId, profile.ownerUserId])).toEqual([
        ["Só em B", orgOne.id, ana.id],
      ]);
      const listedInA = await call(anaA, SALAS_AGENTS_LIST_ACTION_ID);
      if (!inB.ok || !listedInA.ok) throw new Error("Expected both calls to succeed");
      expect(listedInA.output.items).not.toContainEqual(inB.output);

      // Another organization's page reaches nothing of organization one.
      expect(await call(caioC, SALAS_AGENTS_LIST_ACTION_ID)).toEqual({ ok: true, output: { items: [] } });
      expect(
        await call(caioC, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId: inA.output.agentId, expectedVersion: 1, name: "De fora", idempotencyKey: key("c") }),
      ).toEqual(refused("not_found", 404));
      expect(await call(caioC, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: requestInA.output.requestId })).toEqual(refused("not_found", 404));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "project access is the Console's own: no membership, no session; membership removed, the session stops",
    async () => {
      // Bia reads project A only: the sign-in to the page of project B is refused before any session exists.
      await expect(signIn(bia, siteB)).rejects.toMatchObject({ status: 403, payload: { error: "pages_access_denied" } });

      // A session Bia holds for project A does not work on the page of project B.
      const biaTokenA = await signIn(bia, siteA);
      expect(await call(pageClient({ site: siteB, sessionToken: biaTokenA }), SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_unauthorized", 401));

      // Remove her project membership: the next exec of the session she already holds is refused and writes nothing.
      const client = pageClient({ site: siteA, sessionToken: biaTokenA });
      expect((await call(client, SALAS_AGENTS_LIST_ACTION_ID)).ok).toBe(true);
      const membership = and(eq(schema.projectMemberships.projectId, projectA.id), eq(schema.projectMemberships.userId, bia.id));
      const [saved] = await db.select().from(schema.projectMemberships).where(membership);
      await db.delete(schema.projectMemberships).where(membership);
      try {
        const before = (await profileRows(projectA.id)).length;
        expect(await call(client, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_unauthorized", 401));
        expect(await call(client, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Sem acesso", voice: "voz-clara", idempotencyKey: key("gone") })).toEqual(
          refused("connector_unauthorized", 401),
        );
        expect((await profileRows(projectA.id)).length).toBe(before);
      } finally {
        if (saved) await db.insert(schema.projectMemberships).values(saved);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the connector admits a signed-in member of a page that declared Salas, with the feature on, and nobody else",
    async () => {
      const input = { name: "Gate", voice: "voz-clara", idempotencyKey: key("gate") };
      const before = (await profileRows(projectA.id)).length;

      // No session.
      expect(await call(pageClient({ site: siteA, sessionToken: null }), SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_session_required", 401));
      // A page that did not declare `ravi.salas.*` in `uses`: the ids are never allowlisted by default.
      const undeclared = pageClient({ site: siteA, sessionToken: anaTokenA, deps: { isRateLimited: () => false, salasFeatureEnabled: async () => true } });
      expect(await call(undeclared, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_not_allowlisted", 403));
      expect(await call(undeclared, SALAS_AGENTS_CREATE_ACTION_ID, input)).toEqual(refused("connector_not_allowlisted", 403));
      // The feature off for the organization or the role.
      const off = pageClient({ site: siteA, sessionToken: anaTokenA, deps: { ...salasOn(), salasFeatureEnabled: async () => false } });
      expect(await call(off, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_permission_required", 403));
      expect(await call(off, SALAS_AGENTS_CREATE_ACTION_ID, input)).toEqual(refused("connector_permission_required", 403));
      // The Console's own gate, with nothing stood in and nothing granted. Ana is a developer, and no default role
      // but the owner holds `console.salas.access`: that refuses her in both compositions. With the billing module
      // the organization has no entitlement either; without it (the open installation) the entitlement is on from
      // the start, and the role alone is what refuses.
      const shipped = pageClient({ site: siteA, sessionToken: anaTokenA, deps: { isRateLimited: () => false, loadUsesSnapshot: declaredUses } });
      expect(await call(shipped, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_permission_required", 403));
      expect(await call(shipped, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala", idempotencyKey: key("shipped") })).toEqual(
        refused("connector_permission_required", 403),
      );
      // A session that is not a person's sign-in: the one the Console opens to capture a page, for the same user.
      const capture = await createPagesCaptureSession({
        requestId: randomUUID(),
        site: { id: siteA.id, organizationId: orgOne.id, projectId: projectA.id, defaultHostname: siteA.host, defaultVisibility: "private", status: "active" },
        userId: ana.id,
      });
      const captured = pageClient({ site: siteA, sessionToken: capture.sessionToken });
      expect(await call(captured, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_permission_required", 403));
      expect(await call(captured, SALAS_AGENTS_CREATE_ACTION_ID, input)).toEqual(refused("connector_permission_required", 403));
      // A write from another origin, or with none.
      for (const origin of ["https://evil.example.test", null]) {
        const foreign = pageClient({ site: siteA, sessionToken: anaTokenA, origin });
        expect(await call(foreign, SALAS_AGENTS_CREATE_ACTION_ID, input)).toEqual(refused("connector_unauthorized", 401));
        expect(await call(foreign, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala", idempotencyKey: key("origin") })).toEqual(
          refused("connector_unauthorized", 401),
        );
      }
      expect((await profileRows(projectA.id)).length).toBe(before);

      // The catalog a page reads says the same: executable for the signed-in member of a page that declared the ids.
      const catalog = await getPagesConnectorCatalog({ host: siteA.host, pagesSession: anaTokenA, requestId: randomUUID() }, salasOn());
      expect(catalog.actions.filter((action) => action.id.startsWith("ravi.salas.")).map((action) => [action.id, action.class, action.executable]).sort()).toEqual([
        [SALAS_AGENTS_CREATE_ACTION_ID, "write", true],
        [SALAS_AGENTS_LIST_ACTION_ID, "read", true],
        [SALAS_AGENTS_UPDATE_ACTION_ID, "write", true],
        [SALAS_ROOMS_REQUEST_ACTION_ID, "write", true],
        [SALAS_ROOMS_REQUESTS_GET_ACTION_ID, "read", true],
      ]);
      // With Salas off for the member the catalog lists the ids and offers none of them, as exec refuses them.
      const offCatalog = await getPagesConnectorCatalog(
        { host: siteA.host, pagesSession: anaTokenA, requestId: randomUUID() },
        { ...salasOn(), salasFeatureEnabled: async () => false },
      );
      expect(offCatalog.actions.filter((action) => action.id.startsWith("ravi.salas.")).map((action) => action.executable)).toEqual([false, false, false, false, false]);
      const shippedCatalog = await getPagesConnectorCatalog(
        { host: siteA.host, pagesSession: anaTokenA, query: { executable: "true" }, requestId: randomUUID() },
        { isRateLimited: () => false, loadUsesSnapshot: declaredUses },
      );
      expect(shippedCatalog.actions.filter((action) => action.id.startsWith("ravi.salas."))).toEqual([]);
      const plain = await getPagesConnectorCatalog({ host: siteA.host, pagesSession: anaTokenA, requestId: randomUUID() }, { isRateLimited: () => false });
      expect(plain.actions.filter((action) => action.id.startsWith("ravi.salas."))).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test("a Page pinned to the previous closed output schema cannot write a request", async () => {
    const client = pageClient({
      site: siteC,
      sessionToken: await signIn(caio, siteC),
      deps: {
        ...salasOn(),
        loadUsesSnapshot: async () => ({ catalogSchemaVersion: 1, uses: [{ id: SALAS_ROOMS_REQUEST_ACTION_ID, revision: 1 }] }),
      },
    });
    const input = { title: "Sala", idempotencyKey: key("old-release") };
    expect(await call(client, SALAS_ROOMS_REQUEST_ACTION_ID, input)).toEqual(refused("connector_capability_unsupported", 400));
    const rows = await db.select().from(schema.salasRoomRequests).where(eq(schema.salasRoomRequests.projectId, projectC.id));
    expect(rows).toHaveLength(0);
  });

  test(
    "a room request is a record: requested, the requester's own, repeatable by key, and nothing else happens",
    async () => {
      const requestKey = key("room");
      const input = { title: "  Plantão de sexta  ", idempotencyKey: requestKey };
      const requested = await call(caioC, SALAS_ROOMS_REQUEST_ACTION_ID, input);
      expect(requested).toEqual({ ok: true, output: { requestId: expect.any(String), status: "requested", link: expect.any(String) } });
      if (!requested.ok) return;
      const requestId = requested.output.requestId as string;
      expect(requested.output.link).toBe(`https://${siteC.host}/salas/${requestId}`);
      const caioD = pageClient({ site: siteD, sessionToken: await signIn(caio, siteD) });
      expect(await call(caioD, SALAS_ROOMS_REQUEST_ACTION_ID, input)).toEqual(refused("idempotency_conflict", 409));
      for (const extra of [{ host: siteD.host }, { link: requested.output.link }, { pageSiteId: siteD.id }]) {
        expect(await call(caioC, SALAS_ROOMS_REQUEST_ACTION_ID, { ...input, ...extra })).toEqual(refused("payload_invalid", 400));
      }

      expect(await call(caioC, SALAS_ROOMS_REQUEST_ACTION_ID, input)).toEqual(requested);
      expect(await call(caioC, SALAS_ROOMS_REQUEST_ACTION_ID, { ...input, title: "Outra" })).toEqual(refused("idempotency_conflict", 409));
      expect(await call(caioC, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId })).toEqual({
        ok: true,
        output: { requestId, title: "Plantão de sexta", status: "requested", createdAt: expect.any(Number) },
      });

      const rows = await db.select().from(schema.salasRoomRequests).where(eq(schema.salasRoomRequests.organizationId, orgTwo.id));
      expect(rows).toEqual([
        expect.objectContaining({ id: requestId, projectId: projectC.id, requestedByUserId: caio.id, title: "Plantão de sexta", status: "requested" }),
      ]);
      // The table accepts no other status.
      const reopen = async () => {
        await db.execute(sql`UPDATE salas_room_requests SET status = 'open' WHERE id = ${requestId}::uuid`);
      };
      await expect(reopen()).rejects.toThrow();

      // What the request left behind in organization two: its row, its idempotency record and its audit event. No usage
      // was recorded (usage is what the organization is charged from), and the audit names nothing but the request.
      const usage = await db.select({ id: schema.usageEvents.id }).from(schema.usageEvents).where(inArray(schema.usageEvents.organizationId, [orgOne.id, orgTwo.id]));
      expect(usage).toEqual([]);
      const salasAudit = await db
        .select({ action: schema.auditEvents.action, actorId: schema.auditEvents.actorId, targetId: schema.auditEvents.targetId, metadataJson: schema.auditEvents.metadataJson })
        .from(schema.auditEvents)
        .where(and(eq(schema.auditEvents.organizationId, orgTwo.id), eq(schema.auditEvents.targetType, "salas_room_request")));
      expect(salasAudit).toEqual([
        { action: "salas.rooms.request", actorId: caio.id, targetId: requestId, metadataJson: { surface: "page", pageSiteId: siteC.id, status: "requested" } },
      ]);
      const otherAudit = await db
        .select({ action: schema.auditEvents.action })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.organizationId, orgTwo.id));
      // Everything else audited for the organization is the page sign-in and the connector calls themselves.
      expect([...new Set(otherAudit.map((event) => event.action.split(".")[0]))].sort()).toEqual(["pages", "salas"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the profile audit names who, what and which version, and never a value",
    async () => {
      const created = await call(anaB, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Auditada", voice: "voz-clara", persona: "nunca no log", idempotencyKey: key("audit") });
      if (!created.ok) throw new Error("create failed");
      const agentId = created.output.agentId as string;
      await call(anaB, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId, expectedVersion: 1, persona: "nem esta", idempotencyKey: key("audit-update") });

      const events = await db
        .select({ action: schema.auditEvents.action, actorType: schema.auditEvents.actorType, actorId: schema.auditEvents.actorId, projectId: schema.auditEvents.projectId, metadataJson: schema.auditEvents.metadataJson })
        .from(schema.auditEvents)
        .where(and(eq(schema.auditEvents.targetType, "salas_agent_profile"), eq(schema.auditEvents.targetId, agentId)))
        .orderBy(schema.auditEvents.createdAt);
      expect(events).toEqual([
        { action: "salas.agents.create", actorType: "user", actorId: ana.id, projectId: projectB.id, metadataJson: { surface: "page", pageSiteId: siteB.id, version: 1 } },
        { action: "salas.agents.update", actorType: "user", actorId: ana.id, projectId: projectB.id, metadataJson: { surface: "page", pageSiteId: siteB.id, version: 2, changed: ["persona"] } },
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a member keeps a bounded number of profiles and of requests",
    async () => {
      // Lia made profiles in an earlier test, or none when this test runs alone: fill up to one short of the limit either way.
      const owned = (await profileRows(projectA.id)).filter((profile) => profile.ownerUserId === lia.id).length;
      for (let index = owned; index < SALAS_LIMITS.agentProfilesPerOwner - 1; index += 1) {
        const made = await call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: `Perfil ${index}`, voice: "voz-clara", idempotencyKey: key("fill") });
        expect(made.ok).toBe(true);
      }
      // One place left and six creates at once, straight at the service (no client retry in between): one takes it.
      const liaCaller = salasCallerForPagesViewer({
        organizationId: orgOne.id,
        projectId: projectA.id,
        userId: lia.id,
        siteId: siteA.id,
        pagesSessionId: randomUUID(),
        requestId: randomUUID(),
      });
      const last = await Promise.allSettled(
        Array.from({ length: 6 }, (_, index) => createAgentProfile(liaCaller, { name: `Última ${index}`, voice: "voz-clara", idempotencyKey: key("last") })),
      );
      expect(last.filter((result) => result.status === "fulfilled").length).toBe(1);
      for (const result of last) {
        if (result.status === "rejected") expect(result.reason).toMatchObject({ status: 409, payload: { error: "limit_exceeded" } });
      }
      expect(await call(liaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Um a mais", voice: "voz-clara", idempotencyKey: key("over") })).toEqual(
        refused("limit_exceeded", 409),
      );
      const listed = await call(liaA, SALAS_AGENTS_LIST_ACTION_ID);
      expect(listed.ok && listed.output.items.length).toBe(SALAS_LIMITS.agentProfilesPerOwner);

      for (let index = 0; index < SALAS_LIMITS.roomRequestsPerMember; index += 1) {
        const made = await call(liaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: `Sala ${index}`, idempotencyKey: key("fill-room") });
        expect(made.ok).toBe(true);
      }
      expect(await call(liaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Uma a mais", idempotencyKey: key("over-room") })).toEqual(refused("limit_exceeded", 409));
      // The limit is the member's own: Bia, in the same project, still writes.
      expect((await call(biaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala da Bia", idempotencyKey: key("bia-room") })).ok).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the service itself refuses a caller whose organization is not the project's, and a body the contract refuses",
    async () => {
      // No envelope builds this caller: the site gives the organization and the project together. The service still
      // checks, so a project that moved to another organization takes no write under the old one.
      const mismatched = salasCallerForPagesViewer({
        organizationId: orgTwo.id,
        projectId: projectA.id,
        userId: caio.id,
        siteId: siteA.id,
        pagesSessionId: randomUUID(),
        requestId: randomUUID(),
      });
      await expect(createAgentProfile(mismatched, { name: "Fora", voice: "voz-clara", idempotencyKey: key("mismatch") })).rejects.toMatchObject({
        status: 404,
        payload: { error: "not_found" },
      });
      await expect(requestRoom(mismatched, { title: "Fora", idempotencyKey: key("mismatch-room") })).rejects.toMatchObject({
        status: 404,
        payload: { error: "not_found" },
      });
      expect(await listAgentProfiles(mismatched)).toEqual({ items: [] });
      expect((await profileRows(projectA.id)).filter((profile) => profile.ownerUserId === caio.id)).toEqual([]);
      expect(await db.select().from(schema.salasOperations).where(and(eq(schema.salasOperations.projectId, projectA.id), eq(schema.salasOperations.userId, caio.id)))).toEqual([]);

      // The service parses what it is given with the contract, whoever the envelope is.
      const anaCaller = salasCallerForPagesViewer({
        organizationId: orgOne.id,
        projectId: projectA.id,
        userId: ana.id,
        siteId: siteA.id,
        pagesSessionId: randomUUID(),
        requestId: randomUUID(),
      });
      await expect(createAgentProfile(anaCaller, { name: "Eva", voice: "voz-clara", idempotencyKey: key("direct"), ownerUserId: bia.id })).rejects.toMatchObject({
        status: 400,
        payload: { error: "payload_invalid" },
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the Console's own gate, nothing stood in: the entitlement and a role that holds the access, and only both",
    async () => {
      // The gate here is the real one (`salasFeatureEnabledFor`): the organization's entitlement through
      // `core/entitlements` and the member's stored role. Nothing in this change gives either to anyone; the test
      // gives the organization the entitlement through the test seam of the entitlements service, and nina's role is
      // a row of her organization.
      const real: PagesConnectorHostDeps = { isRateLimited: () => false, loadUsesSnapshot: declaredUses };
      const ninaToken = await signIn(nina, siteA);
      const ninaA = pageClient({ site: siteA, sessionToken: ninaToken, deps: real });
      const anaReal = pageClient({ site: siteA, sessionToken: anaTokenA, deps: real });
      const executable = async (sessionToken: string) =>
        (await getPagesConnectorCatalog({ host: siteA.host, pagesSession: sessionToken, requestId: randomUUID() }, real)).actions
          .filter((action) => action.id.startsWith("ravi.salas."))
          .map((action) => action.executable);

      setEntitlementsForTests({ [orgOne.id]: { "console.salas": { enabled: false } } });
      try {
        // The role alone is not enough.
        expect(await call(ninaA, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_permission_required", 403));
        expect(await executable(ninaToken)).toEqual([false, false, false, false, false]);

        setEntitlementsForTests({ [orgOne.id]: { "console.salas": { enabled: true } } });
        // The entitlement alone is not enough: ana is a developer, and the developer role does not hold the access.
        expect(await call(anaReal, SALAS_AGENTS_LIST_ACTION_ID)).toEqual(refused("connector_permission_required", 403));
        expect(await call(anaReal, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Sem papel", voice: "voz-clara", idempotencyKey: key("norole") })).toEqual(
          refused("connector_permission_required", 403),
        );
        expect(await executable(anaTokenA)).toEqual([false, false, false, false, false]);

        // Both: the five ids run for nina, and the catalog offers them to her.
        expect(await executable(ninaToken)).toEqual([true, true, true, true, true]);
        const created = await call(ninaA, SALAS_AGENTS_CREATE_ACTION_ID, { name: "Da Nina", voice: "voz-clara", idempotencyKey: key("nina") });
        expect(created).toEqual({ ok: true, output: { agentId: expect.any(String), version: 1 } });
        if (!created.ok) return;
        expect(await call(ninaA, SALAS_AGENTS_UPDATE_ACTION_ID, { agentId: created.output.agentId, expectedVersion: 1, voice: "voz-grave", idempotencyKey: key("nina-u") })).toEqual({
          ok: true,
          output: { agentId: created.output.agentId, version: 2 },
        });
        const listed = await call(ninaA, SALAS_AGENTS_LIST_ACTION_ID);
        expect(listed.ok && listed.output.items).toEqual([{ agentId: created.output.agentId, version: 2 }]);
        const requested = await call(ninaA, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala da Nina", idempotencyKey: key("nina-room") });
        expect(requested.ok).toBe(true);
        if (!requested.ok) return;
        expect((await call(ninaA, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: requested.output.requestId })).ok).toBe(true);
        // The entitlement is the organization's: organization two has none, and its member is refused.
        expect(await call(pageClient({ site: siteC, sessionToken: await signIn(caio, siteC), deps: real }), SALAS_AGENTS_LIST_ACTION_ID)).toEqual(
          refused("connector_permission_required", 403),
        );
      } finally {
        setEntitlementsForTests(null);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test("only an entirely private release offers live actions on the shared origin", async () => {
    const scope = { organizationId: orgOne.id, projectId: projectA.id, siteId: siteA.id };
    const uses = [...LIVE_ROOM_ACTIONS];
    const [artifact] = await db.insert(schema.artifacts)
      .values({ projectId: projectA.id, slug: key("rooms"), name: "Rooms" }).returning();
    const [version] = await db.insert(schema.artifactVersions).values({ artifactId: artifact!.id,
      versionNumber: 1, metadataJson: { connectors: snapshotConnectorUsesFromManifest(uses)! } }).returning();
    const routes = await db.insert(schema.pageRoutes).values(["/room", "/other"].map(path =>
      ({ ...scope, path, matchType: "exact" as const }))).returning();
    const deps: PagesConnectorHostDeps = {
      isRateLimited: () => false,
      salasRooms: { entries: createRoomEntry({}), async send() { throw new Error("unexpected command"); } },
    };
    const token = await signIn(nina, siteA);
    const client = pageClient({ site: siteA, sessionToken: token, uses, deps });
    const link = { requestId: randomUUID() };
    const execution = { ...link, runId: randomUUID() };
    setEntitlementsForTests({ [orgOne.id]: { "console.salas": { enabled: true } } });
    try {
      let releaseNumber = 10;
      for (const visibility of ["private", "public", "password", "protected_link"] as const) {
        const releaseId = randomUUID();
        await db.insert(schema.pageSiteReleases).values({ ...scope, id: releaseId, releaseNumber: releaseNumber++ });
        await db.insert(schema.pageReleaseRoutes).values(routes.map(route => ({
          ...scope, releaseId, routeId: route.id, path: route.path, matchType: "exact" as const,
          assetBase: "/", artifactId: artifact!.id, artifactVersionId: version!.id,
          visibility: route.path === "/room" ? "private" as const : visibility,
        })));
        await db.update(schema.pageSites).set({ activeReleaseId: releaseId }).where(eq(schema.pageSites.id, siteA.id));
        const catalog = await getPagesConnectorCatalog({ host: siteA.host, pagesSession: token, requestId: randomUUID() }, deps);
        const live = catalog.actions.filter(a => LIVE_ROOM_ACTIONS.has(a.id));
        if (visibility === "private") {
          expect(live.filter(a => a.executable).map(a => a.id).sort()).toEqual([...uses].sort());
          expect(await call(client, ROOM_ENTER, link)).toEqual(refused("not_found", 404));
          continue;
        }
        expect(live).toEqual([]);
        const denied = refused("connector_not_allowlisted", 403);
        expect(await call(client, ROOM_ENTER, link)).toEqual(denied);
        expect(await call(client, ROOM_CONDUCT, { ...execution, command: "free", commandId: randomUUID() })).toEqual(denied);
        expect(await call(client, ROOM_END, execution)).toEqual(denied);
      }
    } finally {
      setEntitlementsForTests(null);
      await db.update(schema.pageSites).set({ activeReleaseId: null }).where(eq(schema.pageSites.id, siteA.id));
    }
  }, TEST_TIMEOUT_MS);

  test("a real project reader joins the same run without reading the request and loses the seat on removal", async () => {
    const releaseId = randomUUID();
    await db.insert(schema.pageSiteReleases).values({
      id: releaseId, organizationId: orgOne.id, projectId: projectA.id,
      siteId: siteA.id, releaseNumber: 1, status: "active",
    });
    await db.update(schema.pageSites).set({ activeReleaseId: releaseId }).where(eq(schema.pageSites.id, siteA.id));
    const terminal = Promise.withResolvers<void>();
    const roomId = randomUUID();
    const entries = createRoomEntry({ host: { async start({ requestId }) {
      return { requestId, roomId, closed: terminal.promise, close: async () => terminal.resolve() };
    } } });
    const uses = [...SALAS_CONNECTOR_ACTION_IDS];
    const deps: PagesConnectorHostDeps = {
      salasRooms: { entries, async send() { throw new Error("unexpected command"); } },
      isRateLimited: () => false, loadUsesSnapshot: async () => snapshotConnectorUsesFromManifest(uses)!,
    };
    const owner = pageClient({ site: siteA, sessionToken: await signIn(nina, siteA), uses, deps });
    const token = await signIn(bia, siteA);
    const reader = pageClient({ site: siteA, sessionToken: token, uses, deps });
    const session = await findPagesSessionByToken({ sessionToken: token });
    if (!session) throw new Error("no member session");
    const caller = salasCallerForPagesViewer({ siteId: siteA.id, organizationId: orgOne.id,
      projectId: projectA.id, userId: bia.id, pagesSessionId: session.id, requestId: randomUUID() });
    const membership = and(eq(schema.projectMemberships.projectId, projectA.id), eq(schema.projectMemberships.userId, bia.id));
    setEntitlementsForTests({ [orgOne.id]: { "console.salas": { enabled: true } } });
    try {
      const requested = await call(owner, SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Private", idempotencyKey: key("live") });
      if (!requested.ok) throw new Error(requested.code);
      const link = { requestId: requested.output.requestId };
      const execution = { ...link, runId: roomId };
      expect(await call(reader, ROOM_ENTER, link)).toEqual(refused("not_found", 404));
      expect(await call(owner, ROOM_ENTER, link)).toMatchObject({ ok: true, output: { role: "host", runId: roomId } });
      const admission = await call(reader, ROOM_ENTER, link);
      if (!admission.ok) throw new Error(admission.code);
      const { admissionId } = admission.output;
      expect(typeof admissionId).toBe("string");
      expect(admission.output).toMatchObject({ role: "member", runId: roomId });
      expect(await call(reader, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, link)).toEqual(refused("connector_permission_required", 403));
      expect(await call(reader, ROOM_END, execution)).toEqual(refused("connector_permission_required", 403));
      const lost = Promise.withResolvers<void>();
      const left = Promise.withResolvers<void>();
      const seat = await entries.take(caller, { ...execution, admissionId }, {
        left: left.promise, async renewUntil() {}, async disconnect() { lost.resolve(); left.resolve(); },
      });
      expect(seat).toEqual(admission.output);
      const [saved] = await db.delete(schema.projectMemberships).where(membership).returning();
      if (!saved) throw new Error("no project membership");
      try {
        expect(await call(reader, ROOM_ENTER, link)).toEqual(refused("connector_unauthorized", 401));
        await lost.promise;
        expect(await call(owner, ROOM_END, execution)).toEqual({ ok: true, output: { runId: roomId, closed: true } });
      } finally {
        await db.insert(schema.projectMemberships).values(saved);
      }
    } finally {
      terminal.resolve();
      setEntitlementsForTests(null);
      await db.update(schema.pageSites).set({ activeReleaseId: null }).where(eq(schema.pageSites.id, siteA.id));
    }
  }, 15_000);

  describe("a project that moves to another organization while a member writes", () => {
    // Two connections that overlap on purpose. A third one holds a table lock that parks one of them at a chosen
    // statement, and the other is started while the first is parked.
    const blocker = postgres(url ?? "postgres://unused", { max: 1, onnotice: () => {} });
    const movedProjects: string[] = [];

    afterAll(async () => {
      await blocker.end();
    });

    async function newProject(label: string) {
      const id = randomUUID();
      movedProjects.push(id);
      await db.insert(schema.projects).values({ id, organizationId: orgOne.id, slug: `salas-move-${label}-${suffix}`, name: label });
      return id;
    }

    const callerIn = (organizationId: string, projectId: string): SalasCaller =>
      salasCallerForPagesViewer({ organizationId, projectId, userId: ana.id, siteId: siteA.id, pagesSessionId: randomUUID(), requestId: randomUUID() });

    const move = (projectId: string) =>
      moveAdminProject({
        body: { projectRef: projectId, reason: "salas test move", sourceOrganizationRef: orgOne.id, targetOrganizationRef: orgTwo.id },
        requestId: `req-${randomUUID()}`,
      });

    /** Runs `steps` while `table` is locked against everyone else; `parked(n)` waits until n backends wait on a lock. */
    async function withTableLocked(table: "audit_events" | "salas_agent_profiles", steps: (parked: (count: number) => Promise<void>) => Promise<void>) {
      await blocker.begin(async (tx) => {
        await tx.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        const parked = async (count: number) => {
          for (let attempt = 0; attempt < 400; attempt += 1) {
            const [row] = await tx`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
            if (Number(row?.waiting) >= count) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error(`expected ${count} backend(s) waiting on a lock`);
        };
        await steps(parked);
      });
    }

    const settle = <T,>(promise: Promise<T>) =>
      promise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );

    test(
      "a write under way when the move starts is carried by it: the owner reads it, and its key replays, in the final organization",
      async () => {
        const projectId = await newProject("first");
        const createKey = key("move-first");
        const input = { name: "Antes da mudança", voice: "voz-clara", persona: "segue o projeto", idempotencyKey: createKey };
        let write!: ReturnType<typeof settle<Awaited<ReturnType<typeof createAgentProfile>>>>;
        let moving!: ReturnType<typeof settle<Awaited<ReturnType<typeof move>>>>;
        // The window that only the lock on the project row closes: the write has checked the project and has not
        // inserted anything yet (once it inserts, its foreign key already holds the project row against a move).
        await withTableLocked("salas_agent_profiles", async (parked) => {
          // The write has checked the project and waits to count the member's profiles.
          write = settle(createAgentProfile(callerIn(orgOne.id, projectId), input));
          await parked(1);
          // The move starts now, with the write still open.
          moving = settle(move(projectId));
          await parked(2);
        });
        const written = await write;
        const moved = await moving;
        expect(written.ok).toBe(true);
        expect(moved.ok && moved.value.status).toBe("moved");
        if (!written.ok) return;
        const agentId = written.value.agentId;

        const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
        expect(project?.organizationId).toBe(orgTwo.id);
        // Nothing of Salas stayed behind in the old organization.
        expect((await profileRows(projectId)).map((row) => [row.id, row.organizationId])).toEqual([[agentId, orgTwo.id]]);
        const operations = await db.select().from(schema.salasOperations).where(eq(schema.salasOperations.projectId, projectId));
        expect(operations.map((row) => [row.targetId, row.organizationId])).toEqual([[agentId, orgTwo.id]]);

        // The owner reads it where the project is now, and the same key answers the same profile and writes nothing.
        const after = callerIn(orgTwo.id, projectId);
        const listed = await listAgentProfiles(after);
        expect(listed.items).toEqual([{ agentId, version: 1 }]);
        expect(await profileRows(projectId)).toMatchObject([{ id: agentId, name: "Antes da mudança", persona: "segue o projeto" }]);
        expect(await createAgentProfile(after, input)).toEqual({ agentId, version: 1 });
        expect((await profileRows(projectId)).length).toBe(1);
        // Under the organization the project left, there is nothing to read and nothing can be written.
        expect(await listAgentProfiles(callerIn(orgOne.id, projectId))).toEqual({ items: [] });
        await expect(createAgentProfile(callerIn(orgOne.id, projectId), input)).rejects.toMatchObject({ status: 404, payload: { error: "not_found" } });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a write that starts while the move is under way waits for it and writes nothing under the old organization",
      async () => {
        const projectId = await newProject("second");
        const input = { name: "Durante a mudança", voice: "voz-clara", idempotencyKey: key("move-second") };
        let write!: ReturnType<typeof settle<Awaited<ReturnType<typeof createAgentProfile>>>>;
        let room!: ReturnType<typeof settle<Awaited<ReturnType<typeof requestRoom>>>>;
        let moving!: ReturnType<typeof settle<Awaited<ReturnType<typeof move>>>>;
        // Every insert into `audit_events` waits: it is the last statement of a move.
        await withTableLocked("audit_events", async (parked) => {
          // The move has updated the project and gone through every project-scoped table, and waits to write its audit event.
          moving = settle(move(projectId));
          await parked(1);
          // Two writes start now, as callers of the organization the project is leaving.
          write = settle(createAgentProfile(callerIn(orgOne.id, projectId), input));
          room = settle(requestRoom(callerIn(orgOne.id, projectId), { title: "Durante a mudança", idempotencyKey: key("move-second-room") }));
          await parked(3);
        });
        const moved = await moving;
        expect(moved.ok && moved.value.status).toBe("moved");
        for (const outcome of [await write, await room]) {
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect(outcome.error).toMatchObject({ status: 404, payload: { error: "not_found" } });
        }

        const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
        expect(project?.organizationId).toBe(orgTwo.id);
        expect(await profileRows(projectId)).toEqual([]);
        expect(await db.select().from(schema.salasRoomRequests).where(eq(schema.salasRoomRequests.projectId, projectId))).toEqual([]);
        expect(await db.select().from(schema.salasOperations).where(eq(schema.salasOperations.projectId, projectId))).toEqual([]);

        // The same request, as a caller of the organization the project is in now, is a first write and is readable.
        const after = callerIn(orgTwo.id, projectId);
        const created = await createAgentProfile(after, input);
        expect((await profileRows(projectId)).map((row) => [row.id, row.organizationId])).toEqual([[created.agentId, orgTwo.id]]);
        expect((await listAgentProfiles(after)).items.map((item) => item.agentId)).toEqual([created.agentId]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  test(
    "text a profile cannot hold is refused at the door",
    async () => {
      const base = { voice: "voz-clara", idempotencyKey: key("text") };
      const tooLong = "x".repeat(SALAS_LIMITS.agentNameMaxChars + 1);
      for (const name of ["", "   ", tooLong, "duas\nlinhas", `nul${String.fromCharCode(0)}`]) {
        expect(await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { ...base, name })).toEqual(refused("payload_invalid", 400));
      }
      expect(await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { ...base, name: "Ok", persona: "x".repeat(SALAS_LIMITS.agentPersonaMaxChars + 1) })).toEqual(
        refused("payload_invalid", 400),
      );
      expect(await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { ...base, name: "Ok", persona: `nul${String.fromCharCode(0)}` })).toEqual(
        refused("payload_invalid", 400),
      );
      expect(await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { ...base, name: "Ok", idempotencyKey: "curta" })).toEqual(refused("payload_invalid", 400));
      expect(await call(anaA, SALAS_AGENTS_CREATE_ACTION_ID, { voice: "voz-clara", name: "Ok" })).toEqual(refused("payload_invalid", 400));
      expect(await call(anaA, SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: "não é um id" })).toEqual(refused("payload_invalid", 400));
    },
    TEST_TIMEOUT_MS,
  );
});
