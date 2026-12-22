import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";

import { inArray } from "drizzle-orm";
import { NextRequest } from "next/server";

import { roleIdFor } from "@/server/console/authorization/test-helpers";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { signCliAccessToken } from "@/server/cli/tokens";
import { db, schema } from "@/server/db";

import { POST as createSite } from "./[projectRef]/pages/route";
import { POST as bindDomain } from "./[projectRef]/pages/[siteRef]/domains/route";
import { GET as listProjects, POST as createProject } from "./route";

// The oracle test: what a caller learns about a project, a site, a domain or a slug that it cannot see, asked through the
// REAL routes with real CLI sessions, a real database and the real project/membership/domain lookups. Only the DNS answer
// is out of the test's hands (the `.test` TLD never resolves). Runs only with REFUSAL_MATRIX_TEST_DATABASE_URL (and
// DATABASE_URL) pointing at a migrated Console database; it creates and deletes its own fixtures. With
// REFUSAL_MATRIX_OUT=<file> it also writes the table (who x what x status, headers, body).
const url = process.env.REFUSAL_MATRIX_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const SECRET = "refusal-matrix-secret-".padEnd(48, "x");
const REQUEST_ID = "req-refusal-matrix";
const SCOPES = [...DEFAULT_CLI_SCOPES];

type Persona =
  | "member with access"
  | "member without access"
  | "member of another org"
  | "member with write, no project read"
  | "member with write, no read, no domain management"
  | "member with site and domain rights, no project access"
  | "anonymous";
const PERSONAS: Persona[] = [
  "member with access",
  "member without access",
  "member of another org",
  "member with write, no project read",
  "member with write, no read, no domain management",
  "member with site and domain rights, no project access",
  "anonymous",
];

const orgA = { id: randomUUID(), slug: `matrix-a-${suffix}` };
const orgB = { id: randomUUID(), slug: `matrix-b-${suffix}` };
const userIds: string[] = [];
let fixturesStarted = false;
const tokens = new Map<Persona, string>();

const ids = {
  project: `matrix-p-${suffix}`,
  archived: `matrix-arch-${suffix}`,
  missing: `matrix-none-${suffix}`,
  site: `matrix-site-${suffix}`,
  otherSite: `matrix-other-${suffix}`,
};

const host = {
  free: `app.free-${suffix}.test`,
  ownClaimFree: `app.own-${suffix}.test`,
  sameOrgBound: `bound.own-${suffix}.test`,
  otherOrgBound: `app.theirs-${suffix}.test`,
  // Inside a claim of org A, but still bound by org B (a claim that changed hands): the only way the binding step itself
  // meets another organization's binding.
  staleOtherOrgBound: `stale.own-${suffix}.test`,
};

async function newSession(input: { organizationId: string; roleKey: string; label: string; projectRole?: string; projectId?: string }) {
  const userId = randomUUID();
  userIds.push(userId);
  await db.insert(schema.users).values({ id: userId, primaryEmail: `${input.label}-${suffix}@matrix.test`, displayName: input.label });
  await db.insert(schema.organizationMemberships).values({
    organizationId: input.organizationId,
    userId,
    roleId: await roleIdFor(input.organizationId, input.roleKey, "organization"),
  });
  if (input.projectRole && input.projectId) {
    await db.insert(schema.projectMemberships).values({
      projectId: input.projectId,
      userId,
      roleId: await roleIdFor(input.organizationId, input.projectRole, "project"),
    });
  }
  const installationId = randomUUID();
  await db.insert(schema.localInstallations).values({
    id: installationId,
    organizationId: input.organizationId,
    userId,
    name: `matrix-${input.label}`,
  });
  const sessionId = randomUUID();
  const signed = await signCliAccessToken({
    secret: SECRET,
    sessionId,
    localInstallationId: installationId,
    organizationId: input.organizationId,
    userId,
    scopes: SCOPES,
  });
  await db.insert(schema.cliSessions).values({
    id: sessionId,
    localInstallationId: installationId,
    organizationId: input.organizationId,
    userId,
    refreshTokenHash: `matrix-refresh-${randomUUID()}`,
    accessTokenJti: signed.accessTokenJti,
    scopesJson: SCOPES,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return signed.accessToken;
}

function headersFor(persona: Persona) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-request-id": REQUEST_ID };
  const token = tokens.get(persona);
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

type Seen = { status: number; headers: string; body: string };

async function seen(response: Response): Promise<Seen> {
  const headers = [...response.headers.entries()]
    .filter(([name]) => !["date", "content-length"].includes(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
  return { status: response.status, headers, body: await response.text() };
}

async function domains(persona: Persona, projectRef: string, siteRef: string, hostname: string) {
  const request = new Request(`https://console.test/api/cli/projects/${projectRef}/pages/${siteRef}/domains`, {
    method: "POST",
    headers: headersFor(persona),
    body: JSON.stringify({ hostname }),
  });
  return seen(await bindDomain(request as never, { params: Promise.resolve({ projectRef, siteRef }) }));
}

async function projectsCreate(persona: Persona, slug: string) {
  const request = new Request("https://console.test/api/cli/projects", {
    method: "POST",
    headers: headersFor(persona),
    body: JSON.stringify({ slug, name: slug }),
  });
  return seen(await createProject(request as never));
}

async function sitesCreate(persona: Persona, projectRef: string, slug: string) {
  const request = new Request(`https://console.test/api/cli/projects/${projectRef}/pages`, {
    method: "POST",
    headers: headersFor(persona),
    body: JSON.stringify({ slug }),
  });
  return seen(await createSite(request as never, { params: Promise.resolve({ projectRef }) }));
}

type Handler = (request: never, context: { params: Promise<{ projectRef: string; siteRef: string }> }) => Promise<Response>;
type RouteProbe = {
  name: string;
  load: () => Promise<Record<string, unknown>>;
  method: string;
  /** The path after /api/cli/projects/:projectRef/pages */
  path: (siteRef: string) => string;
  body?: (siteRef: string) => unknown;
};

// Every CLI route that takes a project (and, for most, a site) in its path, with a request that reaches the lookup.
const ROUTES: RouteProbe[] = [
  { name: "pages: create site", load: () => import("./[projectRef]/pages/route"), method: "POST", path: () => "", body: () => ({ slug: "ravi" }) },
  { name: "pages: update site", load: () => import("./[projectRef]/pages/route"), method: "PATCH", path: () => "", body: (siteRef) => ({ siteRef, defaultVisibility: "public" }) },
  { name: "pages: list sites", load: () => import("./[projectRef]/pages/route"), method: "GET", path: () => "" },
  { name: "domains: bind", load: () => import("./[projectRef]/pages/[siteRef]/domains/route"), method: "POST", path: (siteRef) => `/${siteRef}/domains`, body: () => ({ hostname: "app.free-matrix.test" }) },
  { name: "chat: show", load: () => import("./[projectRef]/pages/[siteRef]/chat/route"), method: "GET", path: (siteRef) => `/${siteRef}/chat` },
  { name: "chat: update", load: () => import("./[projectRef]/pages/[siteRef]/chat/route"), method: "PATCH", path: (siteRef) => `/${siteRef}/chat`, body: () => ({ enabled: true }) },
  { name: "viewer audiences: list", load: () => import("./[projectRef]/pages/[siteRef]/viewer-assertion-audiences/route"), method: "GET", path: (siteRef) => `/${siteRef}/viewer-assertion-audiences` },
  { name: "viewer audiences: put", load: () => import("./[projectRef]/pages/[siteRef]/viewer-assertion-audiences/route"), method: "PUT", path: (siteRef) => `/${siteRef}/viewer-assertion-audiences`, body: () => ({ audience: "https://a.example" }) },
  { name: "viewer audiences: delete", load: () => import("./[projectRef]/pages/[siteRef]/viewer-assertion-audiences/route"), method: "DELETE", path: (siteRef) => `/${siteRef}/viewer-assertion-audiences`, body: () => ({ audience: "https://a.example" }) },
  { name: "password: status", load: () => import("./[projectRef]/pages/password/route"), method: "POST", path: () => "/password", body: (siteRef) => ({ action: "status", siteRef, path: "/" }) },
  { name: "password: set", load: () => import("./[projectRef]/pages/password/route"), method: "POST", path: () => "/password", body: (siteRef) => ({ action: "set", siteRef, path: "/", password: "matrix-password-1" }) },
  { name: "visibility", load: () => import("./[projectRef]/pages/visibility/route"), method: "PATCH", path: () => "/visibility", body: (siteRef) => ({ siteRef, path: "/", visibility: "public" }) },
  { name: "captures: create", load: () => import("./[projectRef]/pages/captures/route"), method: "POST", path: () => "/captures", body: (siteRef) => ({ siteRef, path: "/" }) },
  { name: "comments: list", load: () => import("./[projectRef]/pages/comments/route"), method: "GET", path: (siteRef) => `/comments?siteRef=${siteRef}&path=%2F` },
  { name: "comments: add", load: () => import("./[projectRef]/pages/comments/route"), method: "POST", path: () => "/comments", body: (siteRef) => ({ siteRef, path: "/", body: "hello" }) },
  { name: "published: list", load: () => import("./[projectRef]/pages/published/route"), method: "GET", path: () => "/published" },
  { name: "access diagnose", load: () => import("./[projectRef]/pages/access/diagnose/route"), method: "GET", path: (siteRef) => `/access/diagnose?url=https%3A%2F%2F${siteRef}.pages.test%2F&user=someone%40matrix.test` },
];

async function probe(route: RouteProbe, persona: Persona, projectRef: string, siteRef: string) {
  const routeModule = await route.load();
  const handler = routeModule[route.method] as Handler | undefined;
  if (!handler) throw new Error(`${route.name}: no ${route.method} handler`);
  const url = `https://console.test/api/cli/projects/${projectRef}/pages${route.path(siteRef)}`;
  const body = route.body?.(siteRef);
  const request = new NextRequest(url, {
    method: route.method,
    headers: headersFor(persona),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const result = await seen(await handler(request as never, { params: Promise.resolve({ projectRef, siteRef }) }));
  // A route may echo what the caller itself sent (the project and site refs it asked about): that is not a lookup result.
  return {
    ...result,
    body: result.body.split(projectRef).join("<projectRef>").split(siteRef).join("<siteRef>"),
  };
}

const routeRows: { route: string; who: string; state: string; seen: Seen }[] = [];

const rows: { who: string; what: string; seen: Seen }[] = [];
async function record(who: Persona, what: string, run: () => Promise<Seen>) {
  const result = await run();
  rows.push({ who, what, seen: result });
  return result;
}

describeDb("what a caller learns through the CLI routes (real routes, real database)", () => {
  beforeAll(async () => {
    // The fixtures are written through the connection of `@/server/db`: it must be the database the gate names.
    // Nothing is created, and `afterAll` deletes nothing, until this has passed.
    const gate = new URL(url!);
    const connected = new URL(process.env.DATABASE_URL ?? "postgres://unset");
    expect(`${connected.hostname}:${connected.port}${connected.pathname}`).toBe(`${gate.hostname}:${gate.port}${gate.pathname}`);
    fixturesStarted = true;
    process.env.RAVI_CLI_ACCESS_TOKEN_SECRET = SECRET;
    await db.insert(schema.organizations).values([
      { id: orgA.id, slug: orgA.slug, name: "Matrix A" },
      { id: orgB.id, slug: orgB.slug, name: "Matrix B" },
    ]);

    const [project] = await db
      .insert(schema.projects)
      .values({ organizationId: orgA.id, slug: ids.project, name: "project" })
      .returning({ id: schema.projects.id });
    const [archived] = await db
      .insert(schema.projects)
      .values({ organizationId: orgA.id, slug: ids.archived, name: "archived", status: "archived" })
      .returning({ id: schema.projects.id });
    const projectId = project!.id;
    void archived;

    const [site] = await db
      .insert(schema.pageSites)
      .values({ organizationId: orgA.id, projectId, slug: ids.site, defaultHostname: `${ids.site}.pages.test` })
      .returning({ id: schema.pageSites.id });
    const [otherSite] = await db
      .insert(schema.pageSites)
      .values({ organizationId: orgA.id, projectId, slug: ids.otherSite, defaultHostname: `${ids.otherSite}.pages.test` })
      .returning({ id: schema.pageSites.id });

    tokens.set("member with access", await newSession({ organizationId: orgA.id, roleKey: "developer", label: "dev" }));
    tokens.set("member without access", await newSession({ organizationId: orgA.id, roleKey: "viewer", label: "viewer" }));
    tokens.set("member of another org", await newSession({ organizationId: orgB.id, roleKey: "developer", label: "other" }));

    // A valid custom role that may write to projects and manage Pages and domains but holds no `project.read`: it acts on
    // the project and does not see it in the listings.
    await db.insert(schema.organizationRoles).values({
      organizationId: orgA.id,
      scope: "organization",
      key: "writer-no-read",
      label: "Writer without read",
      actions: ["project.write", "organization.pages_sites.create", "organization.domains.manage", "console.projects.access"],
    });
    // The same without the right to manage domains, and one with site and domain rights but no project action at all.
    for (const [key, label, actions] of [
      ["writer-no-read-no-domains", "Writer, no read, no domains", ["project.write", "organization.pages_sites.create", "console.projects.access"]],
      ["creator-no-project", "Creator, no project access", ["organization.pages_sites.create", "organization.domains.manage", "console.projects.access"]],
    ] as const) {
      await db.insert(schema.organizationRoles).values({
        organizationId: orgA.id,
        scope: "organization",
        key,
        label,
        actions: [...actions],
      });
    }
    tokens.set(
      "member with write, no read, no domain management",
      await newSession({ organizationId: orgA.id, roleKey: "writer-no-read-no-domains", label: "writer-no-domains" }),
    );
    tokens.set(
      "member with site and domain rights, no project access",
      await newSession({ organizationId: orgA.id, roleKey: "creator-no-project", label: "creator" }),
    );
    tokens.set(
      "member with write, no project read",
      await newSession({ organizationId: orgA.id, roleKey: "writer-no-read", label: "writer" }),
    );

    // A verified claim of org A over `own-<suffix>.test`, with one hostname already bound to the other site.
    const [ownClaim] = await db
      .insert(schema.domainClaims)
      .values({
        organizationId: orgA.id,
        normalizedDomain: `own-${suffix}.test`,
        displayDomain: `own-${suffix}.test`,
        status: "active",
        verificationStatus: "verified",
        verifiedAt: new Date(),
      })
      .returning({ id: schema.domainClaims.id });
    const [ownBinding] = await db
      .insert(schema.domainBindings)
      .values({
        organizationId: orgA.id,
        domainClaimId: ownClaim!.id,
        product: "pages",
        hostname: host.sameOrgBound,
        status: "active",
      })
      .returning({ id: schema.domainBindings.id });
    await db.insert(schema.pageDomainBindings).values({
      domainBindingId: ownBinding!.id,
      pageSiteId: otherSite!.id,
      hostname: host.sameOrgBound,
    });

    // Org B owns `theirs-<suffix>.test` and has a hostname of it bound.
    const [theirClaim] = await db
      .insert(schema.domainClaims)
      .values({
        organizationId: orgB.id,
        normalizedDomain: `theirs-${suffix}.test`,
        displayDomain: `theirs-${suffix}.test`,
        status: "active",
        verificationStatus: "verified",
        verifiedAt: new Date(),
      })
      .returning({ id: schema.domainClaims.id });
    await db.insert(schema.domainBindings).values({
      organizationId: orgB.id,
      domainClaimId: theirClaim!.id,
      product: "pages",
      hostname: host.otherOrgBound,
      status: "active",
    });
    await db.insert(schema.domainBindings).values({
      organizationId: orgB.id,
      domainClaimId: theirClaim!.id,
      product: "pages",
      hostname: host.staleOtherOrgBound,
      status: "active",
    });
    void site;
  });

  afterAll(async () => {
    if (process.env.REFUSAL_MATRIX_OUT) {
      const lines = [
        "| who | what | status | headers | body |",
        "|---|---|---|---|---|",
        ...rows.map(
          ({ who, what, seen: s }) =>
            `| ${who} | ${what} | ${s.status} | ${s.headers.replace(/\n/g, "<br>").replace(/\|/g, "\\|")} | \`${s.body.replace(/\|/g, "\\|")}\` |`,
        ),
      ];
      writeFileSync(process.env.REFUSAL_MATRIX_OUT, `${lines.join("\n")}\n`);
    }
    if (process.env.REFUSAL_MATRIX_ROUTES_OUT) {
      const lines = [
        "| route | who | state | status | code / details |",
        "|---|---|---|---|---|",
        ...routeRows.map(({ route, who, state, seen: s }) => {
          let short = s.body.slice(0, 90);
          try {
            const e = JSON.parse(s.body).error;
            short = `${e.code}${e.details ? ` ${JSON.stringify(e.details)}` : ""}`;
          } catch {}
          return `| ${route} | ${who} | ${state} | ${s.status} | \`${short}\` |`;
        }),
      ];
      writeFileSync(process.env.REFUSAL_MATRIX_ROUTES_OUT, `${lines.join("\n")}\n`);
    }
    if (!fixturesStarted) return;
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgA.id, orgB.id]));
    if (userIds.length > 0) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
  });

  test("project: missing, hidden (archived) and not allowed read the same to a caller that cannot see it", async () => {
    for (const persona of ["member without access", "member of another org"] as const) {
      const missing = await record(persona, "domains: project does not exist", () => domains(persona, ids.missing, ids.site, host.free));
      const exists = await record(persona, "domains: project exists (no access / other org)", () => domains(persona, ids.project, ids.site, host.free));
      const archived = await record(persona, "domains: project archived", () => domains(persona, ids.archived, ids.site, host.free));
      expect(exists).toEqual(missing);
      expect(archived).toEqual(missing);
    }
  });

  test("project: missing and not allowed read the same to a member without access, even for a site that is not there", async () => {
    const persona = "member without access";
    const projectMissing = await record(persona, "domains: no project, no site", () => domains(persona, ids.missing, ids.missing, host.free));
    const siteMissing = await record(persona, "domains: project exists, site does not", () => domains(persona, ids.project, ids.missing, host.free));
    expect(siteMissing).toEqual(projectMissing);
  });

  test("anonymous callers learn nothing about any of it", async () => {
    const persona = "anonymous";
    const a = await record(persona, "domains: project does not exist", () => domains(persona, ids.missing, ids.site, host.free));
    const b = await record(persona, "domains: project and site exist", () => domains(persona, ids.project, ids.site, host.free));
    const c = await record(persona, "projects create: reserved slug", () => projectsCreate(persona, "blog"));
    expect(b).toEqual(a);
    expect(c.status).toBe(a.status);
  });

  test("a caller with access sees its own state, and a domain bound in another org reads like one that is merely not theirs", async () => {
    const persona = "member with access";
    await record(persona, "domains: site does not exist (in a project it can see)", () => domains(persona, ids.project, ids.missing, host.free));
    await record(persona, "domains: hostname in an own verified claim, free", () => domains(persona, ids.project, ids.site, host.ownClaimFree));
    await record(persona, "domains: hostname bound in the same org (other site)", () => domains(persona, ids.project, ids.site, host.sameOrgBound));
    const other = await record(persona, "domains: hostname bound in ANOTHER org", () => domains(persona, ids.project, ids.site, host.otherOrgBound));
    const unclaimedElsewhere = await record(persona, "domains: hostname of a domain claimed in ANOTHER org, not bound", () =>
      domains(persona, ids.project, ids.site, `other.theirs-${suffix}.test`),
    );
    const stale = await record(persona, "domains: hostname inside an own claim, still bound by ANOTHER org", () =>
      domains(persona, ids.project, ids.site, host.staleOtherOrgBound),
    );
    expect(stale.status).toBe(other.status);
    expect(stale.body).toBe(other.body);
    expect(other.body).not.toContain(orgB.slug);
    expect(other.body).not.toContain(orgB.id);
    expect(other.body).not.toContain("bound");
    expect(unclaimedElsewhere.body).not.toContain(orgB.slug);
    // What the other org has bound and what it merely claims read the same.
    expect(other.status).toBe(unclaimedElsewhere.status);
    expect(other.body).toBe(unclaimedElsewhere.body);
  });

  test("projects create: a reserved slug and a taken slug read the same, and say nothing of the policy", async () => {
    const persona = "member with access";
    const reserved = await record(persona, "projects create: reserved slug", () => projectsCreate(persona, "blog"));
    const taken = await record(persona, "projects create: slug taken in the org", () => projectsCreate(persona, ids.project));
    expect(taken).toEqual(reserved);
    expect(reserved.status).toBe(400);
    expect(reserved.body).toContain("slug_unavailable");
    expect(reserved.body).not.toMatch(/reserved|taken|policy/i);
    const viewer = await record("member without access", "projects create: any slug, role cannot create", () => projectsCreate("member without access", `new-${suffix}`));
    expect(viewer.status).toBe(403);
  });

  test("a role that can write but not read the project learns nothing about its sites that it could not list", async () => {
    const persona = "member with write, no project read";
    // The premise: the ordinary listing does not show it the project.
    const listed = await seen(
      await listProjects(
        new Request("https://console.test/api/cli/projects", { headers: headersFor(persona) }) as never,
      ),
    );
    expect(listed.status).toBe(200);
    expect(listed.body).not.toContain(ids.project);
    const missingProject = await record(persona, "domains: project does not exist", () => domains(persona, ids.missing, ids.site, host.free));
    const missingSite = await record(persona, "domains: project exists, site does not", () => domains(persona, ids.project, ids.missing, host.free));
    expect(missingSite).toEqual(missingProject);
    expect(missingSite.body).not.toContain("site_not_found");
    const reservedMissingProject = await record(persona, "pages create: project does not exist, reserved slug", () =>
      sitesCreate(persona, ids.missing, "ravi"),
    );
    const reserved = await record(persona, "pages create: project exists, reserved slug", () => sitesCreate(persona, ids.project, "ravi"));
    expect(reserved).toEqual(reservedMissingProject);
    expect(reserved.body).not.toContain("pages_host_slug_unavailable");
    // What the role may do is unchanged: it writes to a site that exists.
    const works = await record(persona, "domains: site exists (the write the role holds)", () =>
      domains(persona, ids.project, ids.site, host.ownClaimFree),
    );
    expect(works.body).not.toContain("project_unavailable");
    expect(works.body).not.toContain("site_not_found");
  });

  test("pages create: the reserved slug names the slug, to a caller that can see the project", async () => {
    const persona = "member with access";
    const reserved = await record(persona, "pages create: reserved slug", () => sitesCreate(persona, ids.project, "ravi"));
    expect(reserved.status).toBe(400);
    expect(reserved.body).toContain('"field":"slug"');
    expect(reserved.body).not.toContain('"field":"project"');
    const other = await record("member of another org", "pages create: project of another org, reserved slug", () => sitesCreate("member of another org", ids.project, "ravi"));
    const gone = await record("member of another org", "pages create: project does not exist, reserved slug", () => sitesCreate("member of another org", ids.missing, "ravi"));
    expect(other).toEqual(gone);
  });

  test("every CLI route that takes a project reads the same to a caller that cannot read it", async () => {
    const unreadable: Persona[] = [
      "member without access",
      "member of another org",
      "member with write, no project read",
      "member with write, no read, no domain management",
      "member with site and domain rights, no project access",
    ];
    const writers: Persona[] = ["member with write, no project read", "member with write, no read, no domain management"];
    for (const route of ROUTES) {
      for (const persona of unreadable) {
        const states = {
          "project missing": await probe(route, persona, ids.missing, ids.site),
          "project exists, site missing": await probe(route, persona, ids.project, ids.missing),
          "project and site exist": await probe(route, persona, ids.project, ids.site),
        };
        for (const [state, result] of Object.entries(states)) routeRows.push({ route: route.name, who: persona, state, seen: result });
        const label = `${route.name} / ${persona}`;
        expect({ label, ...states["project exists, site missing"] }).toEqual({ label, ...states["project missing"] });
        // A caller that holds no write either learns nothing from the site existing; the writer's own writes may differ.
        if (!writers.includes(persona)) {
          expect({ label, ...states["project and site exist"] }).toEqual({ label, ...states["project missing"] });
        }
      }
    }
    // Every route, five personas and three states against the real database: well past Bun's 5 s default on a busy runner.
  }, 60_000);

  test("a role that may not manage domains reads the same whatever the project and the site are", async () => {
    const persona = "member with write, no read, no domain management";
    const route = ROUTES.find((candidate) => candidate.name === "domains: bind")!;
    const seenBy = [
      await probe(route, persona, ids.missing, ids.missing),
      await probe(route, persona, ids.project, ids.missing),
      await probe(route, persona, ids.project, ids.site),
    ];
    for (const result of seenBy) {
      expect(result).toEqual(seenBy[0]!);
      expect(result.status).toBe(403);
      expect(result.body).toContain('"reason":"forbidden"');
    }
  });

  test("covers every persona listed in the matrix", () => {
    const covered = new Set([...rows.map((row) => row.who), ...routeRows.map((row) => row.who)]);
    expect(covered).toEqual(new Set(PERSONAS));
  });
});
