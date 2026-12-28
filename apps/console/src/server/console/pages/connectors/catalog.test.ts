import Ajv from "ajv";
import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import {
  ALWAYS_ALLOWLISTED_ACTION_IDS,
  assertValidCatalogEntry,
  BASES_CHARTS_DATA_ACTION_ID,
  BASES_CONNECTOR_ACTION_IDS,
  BASES_VIEWS_DESCRIBE_ACTION_ID,
  BASES_VIEWS_QUERY_ACTION_ID,
  BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID,
  BASES_VIEWS_ROWS_CREATE_ACTION_ID,
  BASES_VIEWS_ROWS_GET_ACTION_ID,
  BASES_VIEWS_ROWS_UPDATE_ACTION_ID,
  BASES_VIEWS_VERSION_ACTION_ID,
  curatedPlatformUsesSnapshot,
  getPagesConnectorCatalogEntry,
  listPagesConnectorCatalogEntries,
  PAGES_CONNECTOR_CATALOG_SCHEMA_VERSION,
  IDENTITY_ASSERTION_ACTION_ID,
  KNOWLEDGE_SEARCH_ACTION_ID,
  PAGES_PUBLISHED_LIST_ACTION_ID,
  PAGES_SITES_LIST_ACTION_ID,
  PAGES_THEME_GET_ACTION_ID,
  PROJECTS_LIST_ACTION_ID,
  SALAS_AGENTS_CREATE_ACTION_ID,
  SALAS_AGENTS_LIST_ACTION_ID,
  SALAS_AGENTS_UPDATE_ACTION_ID,
  LIVE_ROOM_ACTIONS,
  SALAS_CONNECTOR_ACTION_IDS,
  SALAS_ROOMS_REQUEST_ACTION_ID,
  SALAS_ROOMS_REQUESTS_GET_ACTION_ID,
  pagesPublishedListInputSchema,
  pagesSitesListInputSchema,
  pagesSitesListOutputSchema,
  parseStoredConnectorUsesSnapshot,
  projectBasesErrorDetails,
  projectCatalogOutput,
  projectsListInputSchema,
  projectsListOutputSchema,
  publicCatalogEntry,
  snapshotConnectorUsesFromManifest,
  unionConnectorUsesSnapshots,
  validateCatalogInput,
  withAlwaysAllowlistedUses,
} from "./catalog";

describe("Pages connector catalog", () => {
  test("exposes unified platform entries for projects.list, sites.list, and published.list", () => {
    const entries = listPagesConnectorCatalogEntries();
    expect(entries.map((entry) => entry.id)).toEqual([
      PROJECTS_LIST_ACTION_ID,
      PAGES_SITES_LIST_ACTION_ID,
      PAGES_PUBLISHED_LIST_ACTION_ID,
      IDENTITY_ASSERTION_ACTION_ID,
      BASES_VIEWS_DESCRIBE_ACTION_ID,
      BASES_VIEWS_QUERY_ACTION_ID,
      BASES_VIEWS_VERSION_ACTION_ID,
      BASES_VIEWS_ROWS_GET_ACTION_ID,
      BASES_VIEWS_ROWS_CREATE_ACTION_ID,
      BASES_VIEWS_ROWS_UPDATE_ACTION_ID,
      BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID,
      BASES_CHARTS_DATA_ACTION_ID,
      PAGES_THEME_GET_ACTION_ID,
      KNOWLEDGE_SEARCH_ACTION_ID,
      SALAS_AGENTS_LIST_ACTION_ID,
      SALAS_AGENTS_CREATE_ACTION_ID,
      SALAS_AGENTS_UPDATE_ACTION_ID,
      SALAS_ROOMS_REQUEST_ACTION_ID,
      SALAS_ROOMS_REQUESTS_GET_ACTION_ID,
      ...LIVE_ROOM_ACTIONS,
    ]);

    const projectsList = getPagesConnectorCatalogEntry(PROJECTS_LIST_ACTION_ID);
    expect(projectsList).toMatchObject({
      id: PROJECTS_LIST_ACTION_ID,
      title: "List Console projects",
      auth: "platform",
      providerId: "ravi",
      class: "read",
      revision: 1,
      status: "implemented",
      requiresStepUp: false,
      requiredRoles: [],
      requiredScopes: ["console.projects.read"],
      backedBy: "listProjects",
    });
    expect(projectsList).not.toHaveProperty("connect");
    assertValidCatalogEntry(projectsList!);

    const sitesList = getPagesConnectorCatalogEntry(PAGES_SITES_LIST_ACTION_ID);
    expect(sitesList).toMatchObject({
      id: PAGES_SITES_LIST_ACTION_ID,
      title: "List Pages sites",
      auth: "platform",
      providerId: "ravi",
      class: "read",
      revision: 1,
      status: "implemented",
      requiresStepUp: false,
      requiredRoles: [],
      requiredScopes: ["console.projects.read"],
    });
    expect(sitesList).not.toHaveProperty("connect");
    expect(sitesList?.inputSchema.additionalProperties).toBe(false);
    expect(sitesList?.inputSchema.properties).toHaveProperty("projectRef");
    expect(sitesList?.outputSchema.required).toEqual(["items"]);
    assertValidCatalogEntry(sitesList!);
  });

  test("snapshots manifesto uses to catalog revisions", () => {
    expect(snapshotConnectorUsesFromManifest(undefined)).toBeUndefined();
    expect(snapshotConnectorUsesFromManifest([PAGES_SITES_LIST_ACTION_ID, PAGES_SITES_LIST_ACTION_ID])).toEqual({
      catalogSchemaVersion: PAGES_CONNECTOR_CATALOG_SCHEMA_VERSION,
      uses: [{ id: PAGES_SITES_LIST_ACTION_ID, revision: 1 }],
    });
  });

  test("rejects unknown, planned, or secret-like uses ids", () => {
    expect(() => snapshotConnectorUsesFromManifest(["not.a.tool"])).toThrow(ConsoleApiError);
    expect(() => snapshotConnectorUsesFromManifest(["https://www.googleapis.com/auth/gmail.readonly"])).toThrow(
      ConsoleApiError,
    );
    try {
      snapshotConnectorUsesFromManifest(["gmail.message.send"]);
      throw new Error("expected unknown oauth id to fail in this slice");
    } catch (error) {
      expect(error).toBeInstanceOf(ConsoleApiError);
      expect((error as ConsoleApiError).payload.error).toBe("connector_capability_unsupported");
    }
  });

  test("validates sites.list input against the locked schema", () => {
    expect(validateCatalogInput(getPagesConnectorCatalogEntry(PAGES_SITES_LIST_ACTION_ID)!, {})).toEqual({
      limit: 50,
    });
    expect(pagesSitesListInputSchema.parse({ limit: 10 })).toEqual({ limit: 10 });
    expect(pagesSitesListInputSchema.parse({ projectRef: " other-project " })).toEqual({
      limit: 50,
      projectRef: "other-project",
    });
    expect(() => pagesSitesListInputSchema.parse({ limit: 0 })).toThrow();
    expect(() => pagesSitesListInputSchema.parse({ projectId: "proj_other" })).toThrow();
    expect(() => pagesPublishedListInputSchema.parse({ projectId: "proj_other" })).toThrow();
  });

  test("validates projects.list input and projects a tight output", () => {
    expect(validateCatalogInput(getPagesConnectorCatalogEntry(PROJECTS_LIST_ACTION_ID)!, {})).toEqual({
      limit: 50,
    });
    expect(projectsListInputSchema.parse({ limit: 10 })).toEqual({ limit: 10 });
    expect(() => projectsListInputSchema.parse({ projectRef: "proj_other" })).toThrow();
    expect(
      projectsListOutputSchema.parse({
        items: [
          {
            id: "proj_1",
            slug: "demo",
            name: "Demo",
            description: "Hub",
            orgId: "org_1",
          },
        ],
        extra: true,
      }),
    ).toEqual({
      items: [{ id: "proj_1", slug: "demo", name: "Demo", description: "Hub" }],
    });
  });

  test("projects sites.list output and drops extra fields", () => {
    const parsed = pagesSitesListOutputSchema.parse({
      items: [
        {
          id: "site_1",
          slug: "demo",
          defaultHostname: "demo.servico.example.test",
          defaultVisibility: "private",
          status: "active",
          updatedAt: 1,
          extra: "nope",
        },
      ],
      extra: true,
    });
    expect(parsed).toEqual({
      items: [
        {
          id: "site_1",
          slug: "demo",
          defaultHostname: "demo.servico.example.test",
          defaultVisibility: "private",
          status: "active",
          updatedAt: 1,
        },
      ],
    });
  });

  test("reads stored release snapshots from artifact or publish metadata", () => {
    expect(
      parseStoredConnectorUsesSnapshot({
        connectors: {
          catalogSchemaVersion: 1,
          uses: [{ id: PAGES_SITES_LIST_ACTION_ID, revision: 1 }],
        },
      }),
    ).toEqual({
      catalogSchemaVersion: 1,
      uses: [{ id: PAGES_SITES_LIST_ACTION_ID, revision: 1 }],
    });
    expect(curatedPlatformUsesSnapshot().uses.map((item) => item.id)).toContain(PAGES_SITES_LIST_ACTION_ID);
    expect(curatedPlatformUsesSnapshot().uses.map((item) => item.id)).not.toContain(IDENTITY_ASSERTION_ACTION_ID);
  });

  test("the host allowlist is the union of route snapshots, highest revision per id", () => {
    const routeA = {
      catalogSchemaVersion: 1,
      uses: [
        { id: BASES_VIEWS_DESCRIBE_ACTION_ID, revision: 1 },
        { id: BASES_VIEWS_ROWS_CREATE_ACTION_ID, revision: 1 },
      ],
    };
    const routeB = {
      catalogSchemaVersion: 1,
      uses: [
        { id: BASES_VIEWS_DESCRIBE_ACTION_ID, revision: 2 },
        { id: BASES_VIEWS_QUERY_ACTION_ID, revision: 1 },
      ],
    };
    expect(unionConnectorUsesSnapshots([routeA, null, routeB, undefined])).toEqual({
      catalogSchemaVersion: 1,
      uses: [
        { id: BASES_VIEWS_DESCRIBE_ACTION_ID, revision: 2 },
        { id: BASES_VIEWS_ROWS_CREATE_ACTION_ID, revision: 1 },
        { id: BASES_VIEWS_QUERY_ACTION_ID, revision: 1 },
      ],
    });
    // A route without uses adds nothing and removes nothing.
    expect(unionConnectorUsesSnapshots([routeA, null])).toEqual(routeA);
    expect(unionConnectorUsesSnapshots([null, undefined])).toBeNull();
    expect(unionConnectorUsesSnapshots([])).toBeNull();
  });

  test("a Salas pin mismatch survives either order, repeated current pins and unrelated upgrades", () => {
    for (const id of SALAS_CONNECTOR_ACTION_IDS) {
      const revision = getPagesConnectorCatalogEntry(id)!.revision;
      const current = { catalogSchemaVersion: 1, uses: [{ id, revision }, { id: BASES_VIEWS_QUERY_ACTION_ID, revision: 1 }] };
      for (const incompatible of revision === 1 ? [2] : [1, revision + 1]) {
        const other = { catalogSchemaVersion: 1, uses: [{ id, revision: incompatible }, { id: BASES_VIEWS_QUERY_ACTION_ID, revision: 2 }] };
        for (const routes of [[current, other], [other, current], [current, other, null, current]]) {
          expect(unionConnectorUsesSnapshots(routes)?.uses).toEqual(other.uses);
        }
      }
    }
  });

  test("publicCatalogEntry copies the public fields by name and drops every other entry field", () => {
    const entry = getPagesConnectorCatalogEntry(PAGES_SITES_LIST_ACTION_ID)!;
    // A field added to entries later (an implementer note like backedBy) must not reach Pages by default.
    const withNotes = { ...entry, backedBy: "listPageSitesForProject", reviewNotes: "internal" } as typeof entry;
    const projected = publicCatalogEntry(withNotes);
    expect(Object.keys(projected).sort()).toEqual(
      [
        "auth",
        "class",
        "description",
        "id",
        "inputSchema",
        "outputSchema",
        "providerId",
        "requiredRoles",
        "requiredScopes",
        "requiresStepUp",
        "revision",
        "status",
        "title",
      ].sort(),
    );
    const connect = { connectionProviderId: "google", requiredProviderScopes: ["gmail.send"], resourceTypes: ["mailbox"] };
    expect(publicCatalogEntry({ ...withNotes, auth: "oauth", providerId: "google", connect }).connect).toEqual(connect);
  });

  test("keeps viewer assertion output to the token and opts it out of the curated allowlist", () => {
    const entry = getPagesConnectorCatalogEntry(IDENTITY_ASSERTION_ACTION_ID);
    expect(entry).toMatchObject({
      id: IDENTITY_ASSERTION_ACTION_ID,
      auth: "platform",
      providerId: "ravi",
      class: "read",
      revision: 1,
      status: "implemented",
      requiredScopes: ["console.projects.read"],
    });
    expect(entry).not.toHaveProperty("connect");
    expect(validateCatalogInput(entry!, { aud: " https://api.customer.example " })).toEqual({
      aud: "https://api.customer.example",
    });
    expect(() => validateCatalogInput(entry!, { aud: "https://api.customer.example/*" })).toThrow();
    expect(() =>
      projectCatalogOutput(entry!, {
        token: "aaa.bbb.ccc",
        consoleUserId: "nope",
      }),
    ).toThrow();
    expect(projectCatalogOutput(entry!, { token: "aaa.bbb.ccc" })).toEqual({ token: "aaa.bbb.ccc" });
    expect(snapshotConnectorUsesFromManifest([IDENTITY_ASSERTION_ACTION_ID])).toEqual({
      catalogSchemaVersion: PAGES_CONNECTOR_CATALOG_SCHEMA_VERSION,
      uses: [{ id: IDENTITY_ASSERTION_ACTION_ID, revision: 1 }],
    });
  });

  describe("Bases actions", () => {
    const VIEW_ID = "6e0b4f3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
    const ROW_ID = "0c7a4f3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
    const entry = (id: string) => getPagesConnectorCatalogEntry(id)!;

    test("are valid implemented platform entries with locked classes and JSON Schemas", () => {
      const classes: Record<string, string> = {
        [BASES_VIEWS_DESCRIBE_ACTION_ID]: "read",
        [BASES_VIEWS_QUERY_ACTION_ID]: "read",
        [BASES_VIEWS_VERSION_ACTION_ID]: "read",
        [BASES_VIEWS_ROWS_GET_ACTION_ID]: "read",
        [BASES_VIEWS_ROWS_CREATE_ACTION_ID]: "write",
        [BASES_VIEWS_ROWS_UPDATE_ACTION_ID]: "write",
        [BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID]: "write",
        [BASES_CHARTS_DATA_ACTION_ID]: "read",
      };
      expect([...BASES_CONNECTOR_ACTION_IDS].sort()).toEqual(Object.keys(classes).sort());
      for (const [id, actionClass] of Object.entries(classes)) {
        const action = entry(id);
        expect(action).toMatchObject({
          id,
          auth: "platform",
          providerId: "ravi",
          class: actionClass,
          revision: 1,
          status: "implemented",
          requiresStepUp: false,
          requiredRoles: [],
          requiredScopes: [actionClass === "read" ? "console.bases.read" : "console.bases.write"],
        });
        expect(action).not.toHaveProperty("connect");
        assertValidCatalogEntry(action);
        expect(action.inputSchema).toMatchObject({ $id: `${id}.input.1`, type: "object", additionalProperties: false });
        expect(action.outputSchema).toMatchObject({ $id: `${id}.output.1`, type: "object", additionalProperties: false });
        expect(JSON.parse(JSON.stringify(action.inputSchema))).toEqual(action.inputSchema);
        expect(JSON.parse(JSON.stringify(action.outputSchema))).toEqual(action.outputSchema);
      }
      expect(entry(BASES_VIEWS_QUERY_ACTION_ID).inputSchema.required).toEqual(["viewId"]);
      expect(entry(BASES_VIEWS_ROWS_CREATE_ACTION_ID).inputSchema.required).toEqual(["viewId", "values", "idempotencyKey"]);
      expect(entry(BASES_VIEWS_ROWS_UPDATE_ACTION_ID).inputSchema.required).toEqual([
        "viewId",
        "rowId",
        "values",
        "expectedVersion",
        "idempotencyKey",
      ]);
      expect(entry(BASES_VIEWS_ROWS_UPDATE_ACTION_ID).inputSchema.properties).not.toHaveProperty("lastWriteWins");
      expect(entry(BASES_VIEWS_ROWS_GET_ACTION_ID).inputSchema.required).toEqual(["viewId", "rowId"]);
      expect(entry(BASES_VIEWS_ROWS_GET_ACTION_ID).outputSchema.required).toEqual(["rowId", "version", "values", "users"]);
      expect(entry(BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID).inputSchema.required).toEqual(["viewId", "rowId", "expectedVersion"]);
      expect(entry(BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID).inputSchema.properties).not.toHaveProperty("lastWriteWins");
      expect(entry(BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID).outputSchema.required).toEqual(["rowId", "version"]);
      expect(entry(BASES_VIEWS_QUERY_ACTION_ID).inputSchema.$defs).toHaveProperty("filter");
    });

    test("are excluded from the curated implicit allowlist and must be declared in uses", () => {
      const curated = curatedPlatformUsesSnapshot().uses.map((item) => item.id);
      for (const id of BASES_CONNECTOR_ACTION_IDS) expect(curated).not.toContain(id);
      expect(snapshotConnectorUsesFromManifest([BASES_VIEWS_QUERY_ACTION_ID, BASES_VIEWS_ROWS_CREATE_ACTION_ID])).toEqual({
        catalogSchemaVersion: PAGES_CONNECTOR_CATALOG_SCHEMA_VERSION,
        uses: [
          { id: BASES_VIEWS_QUERY_ACTION_ID, revision: 1 },
          { id: BASES_VIEWS_ROWS_CREATE_ACTION_ID, revision: 1 },
        ],
      });
    });

    test("validate input strictly", () => {
      expect(validateCatalogInput(entry(BASES_VIEWS_DESCRIBE_ACTION_ID), { viewId: VIEW_ID })).toEqual({ viewId: VIEW_ID });
      expect(() => validateCatalogInput(entry(BASES_VIEWS_DESCRIBE_ACTION_ID), { viewId: "view_1" })).toThrow();
      expect(() => validateCatalogInput(entry(BASES_VIEWS_DESCRIBE_ACTION_ID), { viewId: VIEW_ID, projectId: "p" })).toThrow();

      const query = entry(BASES_VIEWS_QUERY_ACTION_ID);
      expect(
        validateCatalogInput(query, {
          viewId: VIEW_ID,
          filter: { and: [{ prop: "status", op: "eq", value: "Open" }] },
          sort: [{ prop: "amount" }],
          limit: 20,
          cursor: null,
        }),
      ).toEqual({
        viewId: VIEW_ID,
        filter: { and: [{ prop: "status", op: "eq", value: "Open" }] },
        sort: [{ prop: "amount", dir: "asc" }],
        limit: 20,
        cursor: null,
      });
      expect(() => validateCatalogInput(query, { viewId: VIEW_ID, sql: "select 1" })).toThrow();
      expect(() => validateCatalogInput(query, { viewId: VIEW_ID, limit: 501 })).toThrow();
      expect(() => validateCatalogInput(query, { viewId: VIEW_ID, includeArchived: true })).toThrow();
      expect(validateCatalogInput(query, { viewId: VIEW_ID, search: "  acme " })).toEqual({ viewId: VIEW_ID, search: "acme" });
      expect(() => validateCatalogInput(query, { viewId: VIEW_ID, search: "x".repeat(201) })).toThrow();
      expect(() => validateCatalogInput(query, { viewId: VIEW_ID, asUserId: VIEW_ID })).toThrow();

      const version = entry(BASES_VIEWS_VERSION_ACTION_ID);
      expect(version).toMatchObject({ class: "read", revision: 1, requiredScopes: ["console.bases.read"] });
      expect(validateCatalogInput(version, { viewId: VIEW_ID })).toEqual({ viewId: VIEW_ID });
      expect(() => validateCatalogInput(version, {})).toThrow();
      expect(() => validateCatalogInput(version, { viewId: VIEW_ID, filter: null })).toThrow();
      expect(projectCatalogOutput(version, { fingerprint: "ab".repeat(16), extra: 1 })).toEqual({ fingerprint: "ab".repeat(16) });
      // The filter grammar (operators, node keys, depth) is left to the Bases compiler, which
      // answers invalid_filter as on every other surface, not payload_invalid here.
      let deep: unknown = { prop: "a", op: "is_empty" };
      for (let i = 0; i < 8; i += 1) deep = { not: deep };
      for (const filter of [{ prop: "a", op: "like", value: "%" }, { prop: "a", op: "eq", value: 1, extra: true }, deep]) {
        expect(validateCatalogInput(query, { viewId: VIEW_ID, filter })).toEqual({ viewId: VIEW_ID, filter });
      }

      const create = entry(BASES_VIEWS_ROWS_CREATE_ACTION_ID);
      expect(
        validateCatalogInput(create, { viewId: VIEW_ID, values: { name: "Ada" }, idempotencyKey: "form-submit-0001" }),
      ).toEqual({ viewId: VIEW_ID, values: { name: "Ada" }, idempotencyKey: "form-submit-0001" });
      expect(() => validateCatalogInput(create, { viewId: VIEW_ID, values: {} })).toThrow();
      expect(() => validateCatalogInput(create, { viewId: VIEW_ID, values: {}, idempotencyKey: "short" })).toThrow();
      expect(() =>
        validateCatalogInput(create, { viewId: VIEW_ID, rows: [{ values: {} }], idempotencyKey: "form-submit-0001" }),
      ).toThrow();

      const update = entry(BASES_VIEWS_ROWS_UPDATE_ACTION_ID);
      const updateInput = { viewId: VIEW_ID, rowId: ROW_ID, values: { status: "Won" }, expectedVersion: 3, idempotencyKey: "row-edit-00001" };
      expect(validateCatalogInput(update, updateInput)).toEqual(updateInput);
      expect(() => validateCatalogInput(update, { ...updateInput, expectedVersion: undefined })).toThrow();
      expect(() => validateCatalogInput(update, { ...updateInput, lastWriteWins: true })).toThrow();

      const get = entry(BASES_VIEWS_ROWS_GET_ACTION_ID);
      expect(validateCatalogInput(get, { viewId: VIEW_ID, rowId: ROW_ID })).toEqual({ viewId: VIEW_ID, rowId: ROW_ID });
      expect(() => validateCatalogInput(get, { viewId: VIEW_ID })).toThrow();
      expect(() => validateCatalogInput(get, { viewId: VIEW_ID, rowId: "row_1" })).toThrow();
      expect(() => validateCatalogInput(get, { viewId: VIEW_ID, rowId: ROW_ID, includeArchived: true })).toThrow();

      const archive = entry(BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID);
      const archiveInput = { viewId: VIEW_ID, rowId: ROW_ID, expectedVersion: 2 };
      expect(validateCatalogInput(archive, archiveInput)).toEqual(archiveInput);
      expect(() => validateCatalogInput(archive, { viewId: VIEW_ID, rowId: ROW_ID })).toThrow();
      expect(() => validateCatalogInput(archive, { viewId: VIEW_ID, rowId: ROW_ID, lastWriteWins: true })).toThrow();
      expect(() => validateCatalogInput(archive, { ...archiveInput, expectedVersion: 0 })).toThrow();
      expect(() => validateCatalogInput(archive, { ...archiveInput, idempotencyKey: "row-archive-0001" })).toThrow();

      expect(validateCatalogInput(entry(BASES_CHARTS_DATA_ACTION_ID), { chartId: VIEW_ID })).toEqual({ chartId: VIEW_ID });
      expect(() => validateCatalogInput(entry(BASES_CHARTS_DATA_ACTION_ID), { chartId: VIEW_ID, filter: null })).toThrow();
    });

    test("project outputs to the declared shapes", () => {
      expect(
        projectCatalogOutput(entry(BASES_VIEWS_DESCRIBE_ACTION_ID), {
          id: VIEW_ID,
          baseId: ROW_ID,
          name: "Pipeline",
          description: null,
          layout: { type: "table" },
          version: 2,
          columns: [{ key: "name", name: "Name", type: "text", config: {}, required: true }],
          capabilities: { read: true, aggregateOnly: false, writeColumns: [], create: false, archive: false, manage: false, approve: [] },
          valid: true,
          view: { query: { filter: { prop: "owner", op: "eq", value: "secret" } }, access: {} },
        }),
      ).toEqual({
        id: VIEW_ID,
        baseId: ROW_ID,
        name: "Pipeline",
        description: null,
        layout: { type: "table" },
        version: 2,
        columns: [{ key: "name", name: "Name", type: "text", config: {}, required: true }],
        capabilities: { read: true, aggregateOnly: false, writeColumns: [], create: false, archive: false, approve: [] },
        valid: true,
      });

      expect(
        projectCatalogOutput(entry(BASES_VIEWS_QUERY_ACTION_ID), {
          columns: ["name"],
          rows: [{ rowId: ROW_ID, version: 1, values: { name: "Ada" }, archivedAt: null }],
          nextCursor: null,
          users: {},
        }),
      ).toEqual({ columns: ["name"], rows: [{ rowId: ROW_ID, version: 1, values: { name: "Ada" } }], nextCursor: null, users: {} });

      expect(
        projectCatalogOutput(entry(BASES_VIEWS_ROWS_CREATE_ACTION_ID), { rowId: ROW_ID, version: 1, values: { name: "Ada" } }),
      ).toEqual({ rowId: ROW_ID, version: 1 });

      const users = { user_1: { id: "user_1", displayName: "Ada", avatarUrl: null } };
      expect(
        projectCatalogOutput(entry(BASES_VIEWS_ROWS_GET_ACTION_ID), {
          rowId: ROW_ID,
          version: 3,
          values: { name: "Ada", owner: ["user_1"] },
          body: "Notes",
          archivedAt: null,
          users,
          idempotentReplay: false,
        }),
      ).toEqual({ rowId: ROW_ID, version: 3, values: { name: "Ada", owner: ["user_1"] }, body: "Notes", users });
      expect(() => projectCatalogOutput(entry(BASES_VIEWS_ROWS_GET_ACTION_ID), { rowId: ROW_ID, version: 3, values: {} })).toThrow();

      expect(
        projectCatalogOutput(entry(BASES_VIEWS_ROWS_ARCHIVE_ACTION_ID), { rowId: ROW_ID, version: 4, values: { name: "Ada" } }),
      ).toEqual({ rowId: ROW_ID, version: 4 });

      expect(
        projectCatalogOutput(entry(BASES_CHARTS_DATA_ACTION_ID), {
          chart: {
            id: VIEW_ID,
            baseId: ROW_ID,
            viewId: VIEW_ID,
            name: "By status",
            description: null,
            spec: { mark: "bar", encoding: {} },
            version: 1,
            status: "active",
          },
          groups: [{ x: "opt_1", y: 7 }],
          fields: {},
          suppressedGroups: 1,
          users: {},
          data: [{ x: "leak" }],
        }),
      ).toEqual({
        chart: {
          id: VIEW_ID,
          baseId: ROW_ID,
          viewId: VIEW_ID,
          name: "By status",
          description: null,
          spec: { mark: "bar", encoding: {} },
          version: 1,
        },
        groups: [{ x: "opt_1", y: 7 }],
        fields: {},
        suppressedGroups: 1,
        users: {},
      });
    });

    test("project error details by code", () => {
      const current = { rowId: ROW_ID, version: 5, values: { status: "opt_1" } };
      expect(projectBasesErrorDetails({ error: "validation_failed", fieldErrors: { email: "Invalid." } })).toEqual({
        fieldErrors: { email: "Invalid." },
      });
      expect(projectBasesErrorDetails({ error: "version_conflict", current: { ...current, archivedAt: null } })).toEqual({ current });
      expect(projectBasesErrorDetails({ error: "validation_failed", current })).toEqual({});
      expect(projectBasesErrorDetails({ error: "version_conflict", fieldErrors: { email: "Invalid." } })).toEqual({});
      expect(projectBasesErrorDetails({ error: "payload_invalid", fieldErrors: { values: "Bad." } })).toEqual({});
      expect(projectBasesErrorDetails({ error: "validation_failed", fieldErrors: { email: ["Invalid."] } })).toEqual({});
      expect(projectBasesErrorDetails({ error: "version_conflict", current: { rowId: ROW_ID } })).toEqual({});
    });
  });

  describe("ravi.pages.theme.get", () => {
    const entry = () => getPagesConnectorCatalogEntry(PAGES_THEME_GET_ACTION_ID)!;
    const theme = { hash: "a".repeat(64), css: "@layer ravi.theme;", locale: "pt-BR", version: 3, ref: "org/marca" };

    test("is a platform read with a strict empty input and the theme or { none: true } as output", () => {
      expect(entry()).toMatchObject({
        id: PAGES_THEME_GET_ACTION_ID,
        auth: "platform",
        providerId: "ravi",
        class: "read",
        revision: 1,
        status: "implemented",
        requiredRoles: [],
        requiredScopes: ["console.projects.read"],
        requiresStepUp: false,
      });
      expect(entry().inputSchema).toEqual({ $id: "ravi.pages.theme.get.input.1", type: "object", additionalProperties: false, properties: {} });
      expect(entry().outputSchema.oneOf?.map((shape) => shape.required)).toEqual([["hash", "css", "locale", "version", "ref"], ["none"]]);
      expect(validateCatalogInput(entry(), undefined)).toEqual({});
      expect(() => validateCatalogInput(entry(), { project: "other" })).toThrow();
      expect(projectCatalogOutput(entry(), theme)).toEqual(theme);
      expect(projectCatalogOutput(entry(), { none: true })).toEqual({ none: true });
      expect(() => projectCatalogOutput(entry(), { ...theme, files: [] })).toThrow();
      expect(() => projectCatalogOutput(entry(), { none: false })).toThrow();
      expect(() => projectCatalogOutput(entry(), { ...theme, hash: "not-a-hash" })).toThrow();
    });

    test("is always allowlisted: in the curated fallback and added to every stored snapshot", () => {
      expect([...ALWAYS_ALLOWLISTED_ACTION_IDS]).toEqual([PAGES_THEME_GET_ACTION_ID]);
      expect(curatedPlatformUsesSnapshot().uses).toContainEqual({ id: PAGES_THEME_GET_ACTION_ID, revision: 1 });
      const stored = { catalogSchemaVersion: 1, uses: [{ id: BASES_VIEWS_DESCRIBE_ACTION_ID, revision: 1 }] };
      expect(withAlwaysAllowlistedUses(stored)).toEqual({
        catalogSchemaVersion: 1,
        uses: [
          { id: BASES_VIEWS_DESCRIBE_ACTION_ID, revision: 1 },
          { id: PAGES_THEME_GET_ACTION_ID, revision: 1 },
        ],
      });
      expect(withAlwaysAllowlistedUses({ catalogSchemaVersion: 1, uses: [] }).uses).toEqual([{ id: PAGES_THEME_GET_ACTION_ID, revision: 1 }]);
      // An id the snapshot already lists keeps the snapshot's revision; nothing else is added.
      const pinned = { catalogSchemaVersion: 1, uses: [{ id: PAGES_THEME_GET_ACTION_ID, revision: 7 }] };
      expect(withAlwaysAllowlistedUses(pinned)).toEqual(pinned);
      const everything = withAlwaysAllowlistedUses({ catalogSchemaVersion: 1, uses: [] }).uses.map((item) => item.id);
      for (const id of [...BASES_CONNECTOR_ACTION_IDS, IDENTITY_ASSERTION_ACTION_ID]) expect(everything).not.toContain(id);
    });
  });

  test("ravi.knowledge.search is a platform read built-in, never implicitly allowlisted", () => {
    const entry = getPagesConnectorCatalogEntry(KNOWLEDGE_SEARCH_ACTION_ID);
    expect(entry).toMatchObject({
      id: "ravi.knowledge.search",
      auth: "platform",
      providerId: "ravi",
      class: "read",
      requiredRoles: [],
      requiredScopes: [],
      revision: 1,
      status: "implemented",
      backedBy: "searchMarkedPagesForViewer",
    });
    assertValidCatalogEntry(entry!);
    expect(publicCatalogEntry(entry!)).not.toHaveProperty("backedBy");
    expect(curatedPlatformUsesSnapshot().uses.map((item) => item.id)).not.toContain(KNOWLEDGE_SEARCH_ACTION_ID);

    expect(validateCatalogInput(entry!, { query: "  prazo de troca " })).toEqual({ query: "prazo de troca", limit: 4 });
    expect(validateCatalogInput(entry!, { query: "x", limit: 5 })).toEqual({ query: "x", limit: 5 });
    for (const bad of [{}, { query: "" }, { query: "a".repeat(501) }, { query: "x", limit: 6 }, { query: "x", extra: 1 }]) {
      expect(() => validateCatalogInput(entry!, bad)).toThrow();
    }
    expect(
      projectCatalogOutput(entry!, {
        results: [{ path: "/trocas", url: "https://demo.servico.example.test/trocas#prazo", anchor: "prazo", heading: "Prazo", text: "30 dias" }],
        issues: [],
      }),
    ).toEqual({
      results: [{ path: "/trocas", url: "https://demo.servico.example.test/trocas#prazo", anchor: "prazo", heading: "Prazo", text: "30 dias" }],
      issues: [],
    });
  });
});

describe("ravi.salas.* catalog entries", () => {
  const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const KEY = "page-0001-abcdef";
  const entry = (id: string) => getPagesConnectorCatalogEntry(id)!;

  test("eight platform entries, opt-in: a release runs them only when its uses name them", () => {
    expect([...SALAS_CONNECTOR_ACTION_IDS]).toEqual([
      SALAS_AGENTS_LIST_ACTION_ID,
      SALAS_AGENTS_CREATE_ACTION_ID,
      SALAS_AGENTS_UPDATE_ACTION_ID,
      SALAS_ROOMS_REQUEST_ACTION_ID,
      SALAS_ROOMS_REQUESTS_GET_ACTION_ID,
      ...LIVE_ROOM_ACTIONS,
    ]);
    const curated = curatedPlatformUsesSnapshot().uses.map((item) => item.id);
    const always = withAlwaysAllowlistedUses({ catalogSchemaVersion: PAGES_CONNECTOR_CATALOG_SCHEMA_VERSION, uses: [] }).uses.map((item) => item.id);
    for (const id of SALAS_CONNECTOR_ACTION_IDS) {
      const revision = id === SALAS_ROOMS_REQUEST_ACTION_ID || id === SALAS_AGENTS_LIST_ACTION_ID ? 2 : 1;
      expect(entry(id)).toMatchObject({ auth: "platform", providerId: "ravi", status: "implemented", revision, requiredRoles: [], requiresStepUp: false });
      expect(curated).not.toContain(id);
      expect(always).not.toContain(id);
      expect(ALWAYS_ALLOWLISTED_ACTION_IDS.has(id)).toBe(false);
    }
    expect([...SALAS_CONNECTOR_ACTION_IDS].map((id) => entry(id).class)).toEqual(["read", "write", "write", "write", "read", "write", "write", "write"]);
    expect(snapshotConnectorUsesFromManifest([SALAS_AGENTS_LIST_ACTION_ID])).toEqual({
      catalogSchemaVersion: PAGES_CONNECTOR_CATALOG_SCHEMA_VERSION,
      uses: [{ id: SALAS_AGENTS_LIST_ACTION_ID, revision: 2 }],
    });
  });

  test("no input names an owner, an organization or a project, in the schema a page reads or in the one the host applies", () => {
    for (const id of SALAS_CONNECTOR_ACTION_IDS) {
      const schema = entry(id).inputSchema;
      expect(schema.additionalProperties).toBe(false);
      for (const forbidden of ["ownerUserId", "owner", "userId", "organizationId", "projectId", "status"]) {
        expect(Object.keys(schema.properties ?? {})).not.toContain(forbidden);
      }
    }
    const create = { name: "Nina", voice: "voz-clara", idempotencyKey: KEY };
    expect(validateCatalogInput(entry(SALAS_AGENTS_CREATE_ACTION_ID), create)).toEqual({ ...create, persona: "" });
    for (const extra of [{ ownerUserId: UUID }, { userId: UUID }, { organizationId: UUID }, { projectId: UUID }, { version: 7 }]) {
      expect(() => validateCatalogInput(entry(SALAS_AGENTS_CREATE_ACTION_ID), { ...create, ...extra })).toThrow();
      expect(() => validateCatalogInput(entry(SALAS_ROOMS_REQUEST_ACTION_ID), { title: "Sala", idempotencyKey: KEY, ...extra })).toThrow();
    }
    expect(() => validateCatalogInput(entry(SALAS_ROOMS_REQUEST_ACTION_ID), { title: "Sala", idempotencyKey: KEY, status: "open" })).toThrow();
    expect(() => validateCatalogInput(entry(SALAS_AGENTS_LIST_ACTION_ID), { ownerUserId: UUID })).toThrow();
  });

  test("an update names the version it read and at least one thing to change; every write carries a key", () => {
    const update = entry(SALAS_AGENTS_UPDATE_ACTION_ID);
    expect(validateCatalogInput(update, { agentId: UUID, expectedVersion: 3, voice: "voz-grave", idempotencyKey: KEY })).toEqual({
      agentId: UUID,
      expectedVersion: 3,
      voice: "voz-grave",
      idempotencyKey: KEY,
    });
    expect(() => validateCatalogInput(update, { agentId: UUID, voice: "voz-grave", idempotencyKey: KEY })).toThrow();
    expect(() => validateCatalogInput(update, { agentId: UUID, expectedVersion: 0, voice: "voz-grave", idempotencyKey: KEY })).toThrow();
    expect(() => validateCatalogInput(update, { agentId: UUID, expectedVersion: 3, idempotencyKey: KEY })).toThrow();
    expect(() => validateCatalogInput(update, { agentId: "nope", expectedVersion: 3, voice: "voz-grave", idempotencyKey: KEY })).toThrow();
    for (const id of [SALAS_AGENTS_CREATE_ACTION_ID, SALAS_AGENTS_UPDATE_ACTION_ID, SALAS_ROOMS_REQUEST_ACTION_ID]) {
      expect(entry(id).inputSchema.required).toContain("idempotencyKey");
    }
    expect(() => validateCatalogInput(entry(SALAS_AGENTS_CREATE_ACTION_ID), { name: "Nina", voice: "voz-clara" })).toThrow();
    expect(() => validateCatalogInput(entry(SALAS_ROOMS_REQUEST_ACTION_ID), { title: "Sala" })).toThrow();
  });

  test("outputs are projected to the contract: a request is requested and a write answers id and version only", () => {
    expect(projectCatalogOutput(entry(SALAS_AGENTS_CREATE_ACTION_ID), { agentId: UUID, version: 1, persona: "leak", ownerUserId: UUID })).toEqual({
      agentId: UUID,
      version: 1,
    });
    const request = entry(SALAS_ROOMS_REQUEST_ACTION_ID);
    const result = { requestId: UUID, status: "requested", link: `https://lab.example.test/salas/${UUID}` };
    expect(request.outputSchema.required).toContain("link");
    expect(projectCatalogOutput(request, { ...result, requestedByUserId: UUID })).toEqual(result);
    expect(() => projectCatalogOutput(request, { ...result, status: "open" })).toThrow();
    for (const link of [undefined, result.link + "?x", result.link.replace("https:", "http:"), result.link.replace(UUID, "a" + UUID.slice(1))]) {
      expect(() => projectCatalogOutput(request, { ...result, link })).toThrow();
    }
    expect(() => projectCatalogOutput(entry(SALAS_ROOMS_REQUESTS_GET_ACTION_ID), { requestId: UUID, title: "Sala", status: "accepted", createdAt: 1 })).toThrow();
    const listed = projectCatalogOutput(entry(SALAS_AGENTS_LIST_ACTION_ID), {
      items: [{ agentId: UUID, name: "Nina", voice: "voz-clara", persona: "", version: 2, createdAt: 1, updatedAt: 2, ownerUserId: UUID, organizationId: UUID }],
    });
    expect(listed).toEqual({ items: [{ agentId: UUID, version: 2 }] });
    expect(JSON.stringify(entry(SALAS_AGENTS_LIST_ACTION_ID).outputSchema)).not.toContain("persona");
  });

  test("the public entry of a Salas action carries no implementer note", () => {
    for (const id of SALAS_CONNECTOR_ACTION_IDS) {
      expect(entry(id).backedBy).toBeTruthy();
      expect(publicCatalogEntry(entry(id))).not.toHaveProperty("backedBy");
    }
  });

  test("the schema a page reads and the validator the host applies give the same answer", () => {
    // A real JSON Schema validator (draft-07, the one the toolchain already carries), as a page or an agent would
    // apply the published schema. It counts string length in code points, as the JSON Schema specification says.
    const ajv = new Ajv();
    const compiled = new Map<string, ReturnType<typeof ajv.compile>>();
    const accepts = (id: string, value: unknown): boolean => {
      if (!compiled.has(id)) compiled.set(id, ajv.compile(publicCatalogEntry(entry(id)).inputSchema));
      return compiled.get(id)!(value) === true;
    };
    const validates = (id: string, value: unknown) => {
      try {
        validateCatalogInput(entry(id), value);
        return true;
      } catch {
        return false;
      }
    };
    const UPPER = UUID.toUpperCase();
    const update = { agentId: UUID, expectedVersion: 2, idempotencyKey: KEY };
    const cases: Array<[string, unknown, boolean]> = [
      [SALAS_AGENTS_LIST_ACTION_ID, {}, true],
      [SALAS_AGENTS_LIST_ACTION_ID, { ownerUserId: UUID }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", idempotencyKey: KEY }, true],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", persona: "", idempotencyKey: KEY }, true],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", persona: "p".repeat(900), idempotencyKey: KEY }, true],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", persona: "p".repeat(901), idempotencyKey: KEY }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "n".repeat(24), voice: "v".repeat(40), idempotencyKey: KEY }, true],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "n".repeat(25), voice: "voz-clara", idempotencyKey: KEY }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "v".repeat(41), idempotencyKey: KEY }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "", voice: "voz-clara", idempotencyKey: KEY }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", idempotencyKey: KEY }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara" }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", idempotencyKey: "short" }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", idempotencyKey: "has space 123" }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: 7, voice: "voz-clara", idempotencyKey: KEY }, false],
      [SALAS_AGENTS_CREATE_ACTION_ID, { name: "Nina", voice: "voz-clara", idempotencyKey: KEY, ownerUserId: UUID }, false],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, name: "Nina" }, true],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, voice: "voz-grave" }, true],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, persona: "" }, true],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, agentId: UPPER, name: "Nina" }, true],
      // Nothing to change: refused by both.
      [SALAS_AGENTS_UPDATE_ACTION_ID, update, false],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, expectedVersion: 0, name: "Nina" }, false],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, expectedVersion: 1.5, name: "Nina" }, false],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, agentId: "nope", name: "Nina" }, false],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { agentId: UUID, idempotencyKey: KEY, name: "Nina" }, false],
      [SALAS_AGENTS_UPDATE_ACTION_ID, { ...update, name: "Nina", version: 9 }, false],
      [SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala", idempotencyKey: KEY }, true],
      [SALAS_ROOMS_REQUEST_ACTION_ID, { title: "t".repeat(80), idempotencyKey: KEY }, true],
      [SALAS_ROOMS_REQUEST_ACTION_ID, { title: "t".repeat(81), idempotencyKey: KEY }, false],
      [SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala" }, false],
      [SALAS_ROOMS_REQUEST_ACTION_ID, { title: "Sala", idempotencyKey: KEY, status: "open" }, false],
      [SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: UUID }, true],
      [SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: UPPER }, true],
      [SALAS_ROOMS_REQUESTS_GET_ACTION_ID, { requestId: "nope" }, false],
      [SALAS_ROOMS_REQUESTS_GET_ACTION_ID, {}, false],
    ];
    for (const [id, value, expected] of cases) {
      const label = `${id} ${JSON.stringify(value).slice(0, 80)}`;
      expect([label, accepts(id, value)]).toEqual([label, expected]);
      expect([label, validates(id, value)]).toEqual([label, expected]);
    }

    // The version bound: the schema publishes the largest safe integer, and both stop there.
    const SAFE = Number.MAX_SAFE_INTEGER;
    for (const [expectedVersion, expected] of [[SAFE, true], [SAFE + 1, false], [SAFE + 3, false], [2 ** 60, false]] as const) {
      const value = { ...update, expectedVersion, name: "Nina" };
      expect([expectedVersion, accepts(SALAS_AGENTS_UPDATE_ACTION_ID, value)]).toEqual([expectedVersion, expected]);
      expect([expectedVersion, validates(SALAS_AGENTS_UPDATE_ACTION_ID, value)]).toEqual([expectedVersion, expected]);
    }
    expect((entry(SALAS_AGENTS_UPDATE_ACTION_ID).inputSchema.properties as Record<string, { maximum?: number }>).expectedVersion?.maximum).toBe(SAFE);

    // Text is where the two cannot agree, in both directions, and the published descriptions say so. The host is the
    // authority: nothing here changes what it stores.
    const texts: Array<{ id: string; field: "name" | "voice" | "persona" | "title"; max: number; trimmed: boolean; base: Record<string, unknown> }> = [
      { id: SALAS_AGENTS_CREATE_ACTION_ID, field: "name", max: 24, trimmed: true, base: { voice: "voz-clara", idempotencyKey: KEY } },
      { id: SALAS_AGENTS_CREATE_ACTION_ID, field: "voice", max: 40, trimmed: true, base: { name: "Nina", idempotencyKey: KEY } },
      { id: SALAS_AGENTS_CREATE_ACTION_ID, field: "persona", max: 900, trimmed: false, base: { name: "Nina", voice: "voz-clara", idempotencyKey: KEY } },
      { id: SALAS_AGENTS_UPDATE_ACTION_ID, field: "name", max: 24, trimmed: true, base: update },
      { id: SALAS_AGENTS_UPDATE_ACTION_ID, field: "voice", max: 40, trimmed: true, base: update },
      { id: SALAS_AGENTS_UPDATE_ACTION_ID, field: "persona", max: 900, trimmed: false, base: update },
      { id: SALAS_ROOMS_REQUEST_ACTION_ID, field: "title", max: 80, trimmed: true, base: { idempotencyKey: KEY } },
    ];
    const answers = (id: string, value: unknown) => ({ schema: accepts(id, value), host: validates(id, value) });
    const ASTRAL = String.fromCodePoint(0x1f331);
    expect(ASTRAL.length).toBe(2);
    for (const { id, field, max, trimmed, base } of texts) {
      const with_ = (text: string) => ({ ...base, [field]: text });
      const label = `${id} ${field}`;
      // Inside the Basic Multilingual Plane a code point is one unit, and the two agree at the limit and past it.
      expect([label, answers(id, with_("é".repeat(max)))]).toEqual([label, { schema: true, host: true }]);
      expect([label, answers(id, with_("é".repeat(max + 1)))]).toEqual([label, { schema: false, host: false }]);
      // Outside it a character is one code point and two units: the schema counts fewer than the host does.
      const half = Math.floor(max / 2);
      expect([label, answers(id, with_(ASTRAL.repeat(half)))]).toEqual([label, { schema: true, host: true }]);
      expect([label, answers(id, with_(ASTRAL.repeat(half + 1)))]).toEqual([label, { schema: true, host: false }]);
      expect([label, answers(id, with_(ASTRAL.repeat(max)))]).toEqual([label, { schema: true, host: false }]);
      expect([label, answers(id, with_(ASTRAL.repeat(max + 1)))]).toEqual([label, { schema: false, host: false }]);
      if (trimmed) {
        // A label is trimmed by the host before it is measured: the schema measures the raw value.
        expect([label, answers(id, with_(` ${"n".repeat(max)} `))]).toEqual([label, { schema: false, host: true }]);
        expect([label, answers(id, with_(` ${"n".repeat(max + 1)} `))]).toEqual([label, { schema: false, host: false }]);
        expect([label, answers(id, with_("   "))]).toEqual([label, { schema: true, host: false }]);
      } else {
        // Free text is not trimmed: padding counts for both.
        expect([label, answers(id, with_(` ${"n".repeat(max - 2)} `))]).toEqual([label, { schema: true, host: true }]);
        expect([label, answers(id, with_(` ${"n".repeat(max)} `))]).toEqual([label, { schema: false, host: false }]);
      }
      // What a page is told, read from the projection the catalog route serves.
      const description = (publicCatalogEntry(entry(id)).inputSchema.properties as Record<string, { description?: string }>)[field]?.description ?? "";
      expect([label, description.includes("JSON Schema maxLength counts Unicode code points of the value as sent, before any trimming.")]).toEqual([label, true]);
      expect([label, /UTF-16 code units/.test(description)]).toEqual([label, true]);
      expect([label, /control characters are refused/.test(description)]).toEqual([label, true]);
      expect([label, /trimmed/i.test(description)]).toEqual([label, true]);
      expect([label, /a padded value this schema refuses may be accepted/.test(description)]).toEqual([label, trimmed]);
    }
  });
});
