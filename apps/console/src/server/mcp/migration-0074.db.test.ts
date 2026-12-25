import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import * as schema from "@/server/db/schema";

import { mcpToolName } from "./tool-names";

// Migration 0074 (`drizzle/0076_mcp_2026.sql`, `console/mcp-bridges` "Schema" and "Capability classes on the Console
// endpoint") is hand-written and must be safe to run again: the first build that migrates the database runs it (the merge,
// or an earlier build that migrates the same database), and a re-stamped journal `when` runs it again. Its schema statements
// are idempotent and its capability-class backfill is one-shot per bridge.
// Each suite works on scratch databases it creates and drops, never on the shared one: one is migrated straight through
// 0074, the other is stopped at 0075, given bridges, DCR clients, tokens and events, and then taken through 0074 by the
// drizzle migrator, as production does. Both then run 0074 a second time, and their catalogs must not move.
// Runs only with CORE_TEST_DATABASE_URL pointing at a Postgres whose user may create databases.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const ROOT = process.cwd();
const MIGRATIONS = join(ROOT, "drizzle");
const MIGRATION_0074 = join(MIGRATIONS, "0076_mcp_2026.sql");
const FIXTURE = join(ROOT, "src/server/console/operations/operations-parity.fixture.json");
const NEW_EVENT_TYPES = ["discover", "skills_list", "skills_get", "tasks_get", "tasks_update", "tasks_cancel"];

type Sql = ReturnType<typeof postgres>;
type Catalog = { columns: unknown[]; constraints: unknown[]; indexes: unknown[]; enums: unknown[] };

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const freshName = `mcp_0074_fresh_${suffix}`;
const seededName = `mcp_0074_seeded_${suffix}`;

function databaseUrl(base: string, name: string) {
  const target = new URL(base);
  target.pathname = `/${name}`;
  return target.toString();
}

function connect(target: string): Sql {
  return postgres(target, { max: 1, prepare: false, onnotice: () => {} });
}

/** Runs the migrator over the repository's migrations, or over a copy that stops at the given tag. */
async function migrateTo(target: string, lastTag?: string) {
  let folder = MIGRATIONS;
  let scratch: string | null = null;
  if (lastTag) {
    scratch = mkdtempSync(join(tmpdir(), "mcp-0074-"));
    cpSync(MIGRATIONS, scratch, { recursive: true });
    const journalPath = join(scratch, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    const last = journal.entries.findIndex((entry) => entry.tag === lastTag);
    if (last < 0) throw new Error(`no migration ${lastTag}`);
    journal.entries = journal.entries.slice(0, last + 1);
    writeFileSync(journalPath, JSON.stringify(journal));
    folder = scratch;
  }
  const client = connect(target);
  try {
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await client.end();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs 0074 again, statement by statement in one transaction, as the migrator would if its record were lost. */
async function rerun0074(sql: Sql) {
  const statements = readFileSync(MIGRATION_0074, "utf8").split("--> statement-breakpoint");
  await sql.begin(async (tx) => {
    for (const statement of statements) await tx.unsafe(statement);
  });
}

async function catalog(sql: Sql): Promise<Catalog> {
  const columns = await sql`
    select table_name, column_name, data_type, udt_name, is_nullable, column_default
    from information_schema.columns
    where table_schema = 'public'
    order by table_name, column_name
  `;
  const constraints = await sql`
    select conrelid::regclass::text as table_name, conname, pg_get_constraintdef(oid) as definition
    from pg_constraint
    where connamespace = 'public'::regnamespace
    order by 1, 2
  `;
  const indexes = await sql`
    select tablename, indexname, indexdef
    from pg_indexes
    where schemaname = 'public'
    order by tablename, indexname
  `;
  const enums = await sql`
    select t.typname, e.enumlabel, e.enumsortorder
    from pg_enum e join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
    order by t.typname, e.enumsortorder
  `;
  return { columns: [...columns], constraints: [...constraints], indexes: [...indexes], enums: [...enums] };
}

async function bridgeClasses(sql: Sql) {
  const rows = await sql<{ name: string; classes: unknown }[]>`
    select name, allowed_capability_classes_json as classes from mcp_bridges order by name
  `;
  return Object.fromEntries(rows.map((row) => [row.name, row.classes]));
}

/** The literal tool names of the backfill's `IN (...)` list. */
function backfillToolNames() {
  const text = readFileSync(MIGRATION_0074, "utf8");
  const list = text.match(/"tool_name" IN \(([^)]*)\)/);
  if (!list?.[1]) throw new Error("no tool_name list in 0074");
  return [...list[1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
}

const ids = {
  org: randomUUID(),
  user: randomUUID(),
  project: randomUUID(),
};

/**
 * Bridges of the seeded database: stored classes, status, and the tool_name of a tools_call event, its age in days and its
 * status class (`ok` unless named).
 */
const BRIDGES = [
  { name: "read-recent-mcp-write", classes: ["read"], status: "active", calls: [{ tool: "ravi_pages_ship", days: 3 }] },
  { name: "read-recent-dotted-write", classes: ["read"], status: "active", calls: [{ tool: "ravi.cloud_agents.runs.start", days: 30 }] },
  { name: "read-recent-doubled-write", classes: ["read"], status: "active", calls: [{ tool: "ravi_bases_rows_agent__fill", days: 89 }] },
  { name: "read-old-write", classes: ["read"], status: "active", calls: [{ tool: "ravi_mail_send", days: 91 }] },
  { name: "read-recent-reads", classes: ["read"], status: "active", calls: [{ tool: "ravi_bases_views_query", days: 1 }, { tool: "ravi_pages_read", days: 2 }] },
  { name: "read-unknown-tool", classes: ["read"], status: "active", calls: [{ tool: "ravi_cloud_agents_runs_start", days: 1 }] },
  { name: "read-no-calls", classes: ["read"], status: "active", calls: [] },
  { name: "read-refused-write", classes: ["read"], status: "active", calls: [{ tool: "ravi_pages_ship", days: 1, status: "client_error" }] },
  { name: "revoked-recent-write", classes: ["read"], status: "revoked", calls: [{ tool: "ravi_pages_ship", days: 1 }] },
  { name: "paused-recent-write", classes: ["read"], status: "paused", calls: [{ tool: "ravi_pages_ship", days: 1 }] },
  { name: "write-already", classes: ["read", "write"], status: "active", calls: [{ tool: "ravi_pages_ship", days: 1 }] },
  { name: "empty-recent-write", classes: [], status: "active", calls: [{ tool: "ravi_mail_send", days: 1 }] },
  { name: "malformed-recent-write", classes: { read: true }, status: "active", calls: [{ tool: "ravi_mail_send", days: 1 }] },
  { name: "destructive-recent-write", classes: ["read", "destructive"], status: "active", calls: [{ tool: "ravi_bugs_create", days: 1 }] },
] as const;

const bridgeIds = new Map(BRIDGES.map((bridge) => [bridge.name, randomUUID()]));
const clientIds = new Map(BRIDGES.map((bridge) => [bridge.name, randomUUID()]));

/** What 0075 holds before 0076: one organization, project and person, the bridges above with a DCR client and a token each. */
async function seedAt0073(sql: Sql) {
  await sql`insert into users (id, primary_email) values (${ids.user}, ${`mcp-0074-${suffix}@example.test`})`;
  await sql`insert into organizations (id, slug, name) values (${ids.org}, ${`mcp-0074-${suffix}`}, 'MCP 0074')`;
  await sql`insert into projects (id, organization_id, slug, name) values (${ids.project}, ${ids.org}, 'mcp-0074', 'MCP 0074')`;
  for (const bridge of BRIDGES) {
    const bridgeId = bridgeIds.get(bridge.name)!;
    const clientId = clientIds.get(bridge.name)!;
    await sql`
      insert into mcp_bridges (id, organization_id, project_id, created_by_user_id, session_ref, channel_id, name, status,
        bridge_token_hash, allowed_capability_classes_json)
      values (${bridgeId}, ${ids.org}, ${ids.project}, ${ids.user}, ${`session-${bridge.name}`}, ${`channel-${bridge.name}`},
        ${bridge.name}, ${bridge.status}, ${`hash-${bridgeId}`}, ${sql.json(bridge.classes as never)})
    `;
    await sql`
      insert into mcp_oauth_clients (id, organization_id, project_id, bridge_id, client_id, client_name, redirect_uris_json)
      values (${clientId}, ${ids.org}, ${ids.project}, ${bridgeId}, ${`dcr-${clientId}`}, 'Claude', ${sql.json(["http://127.0.0.1:33418/callback"])})
    `;
    await sql`
      insert into mcp_oauth_tokens (organization_id, project_id, bridge_id, oauth_client_id, subject_user_id, access_token_hash,
        refresh_token_hash, access_token_expires_at, refresh_token_expires_at, scopes_json)
      values (${ids.org}, ${ids.project}, ${bridgeId}, ${clientId}, ${ids.user}, ${`access-${clientId}`}, ${`refresh-${clientId}`},
        now() + interval '1 hour', now() + interval '30 days', ${sql.json(["mcp.console.tools.read", "mcp.console.tools.write"])})
    `;
    for (const call of bridge.calls) {
      await sql`
        insert into mcp_bridge_events (bridge_id, organization_id, project_id, event_type, tool_name, duration_ms, status_class,
          request_id, oauth_client_id, occurred_at)
        values (${bridgeId}, ${ids.org}, ${ids.project}, 'tools_call', ${call.tool}, 12, ${"status" in call ? call.status : "ok"},
          ${randomUUID()}, ${clientId}, now() - make_interval(days => ${call.days}))
      `;
    }
    // A write tool named by an event that is not a call does not count either.
    await sql`
      insert into mcp_bridge_events (bridge_id, organization_id, project_id, event_type, tool_name, duration_ms, status_class, request_id)
      values (${bridgeId}, ${ids.org}, ${ids.project}, 'tools_list', 'ravi_mail_send', 5, 'ok', ${randomUUID()})
    `;
  }
}

describeDb("migration 0074", () => {
  let admin: Sql;
  let fresh: Sql;
  let seeded: Sql;
  let freshFirst: Catalog;
  let seededFirst: Catalog;
  let classesFirst: Record<string, unknown>;
  let clientsAt0073: unknown[];

  beforeAll(async () => {
    admin = connect(url!);
    await admin.unsafe(`create database "${freshName}"`);
    await admin.unsafe(`create database "${seededName}"`);

    await migrateTo(databaseUrl(url!, freshName));
    fresh = connect(databaseUrl(url!, freshName));
    freshFirst = await catalog(fresh);

    await migrateTo(databaseUrl(url!, seededName), "0075_authority_documents");
    seeded = connect(databaseUrl(url!, seededName));
    const [before] = await seeded`select to_regclass('mcp_tasks') as tasks`;
    expect(before?.tasks).toBeNull();
    await seedAt0073(seeded);
    clientsAt0073 = [...(await seeded`select id, client_id, bridge_id from mcp_oauth_clients order by id`)];
    await migrateTo(databaseUrl(url!, seededName));
    seededFirst = await catalog(seeded);
    classesFirst = await bridgeClasses(seeded);
  }, 180_000);

  afterAll(async () => {
    await fresh?.end();
    await seeded?.end();
    if (admin) {
      await admin.unsafe(`drop database if exists "${freshName}" with (force)`);
      await admin.unsafe(`drop database if exists "${seededName}" with (force)`);
      await admin.end();
    }
  }, 60_000);

  test("the migrator recorded it after 0075, with the journal's timestamp", async () => {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number; idx: number }[] };
    const entry = journal.entries.find((candidate) => candidate.tag === "0076_mcp_2026");
    const previous = journal.entries.find((candidate) => candidate.tag === "0075_authority_documents");
    expect(entry && previous && entry.when > previous.when && entry.idx === previous.idx + 1).toBe(true);
    // Never stamped in the future: the migrator applies a migration only when its `when` is above the last applied one, so a
    // later migration that drizzle-kit stamps with the clock before that moment would be skipped without a word.
    expect(entry!.when).toBeLessThanOrEqual(Date.now());
    // The row of this migration, by its stamp: later migrations (0077 on) are applied after it and are not this test's.
    for (const sql of [fresh, seeded]) {
      const [row] = await sql`select count(*)::int as n from drizzle.__drizzle_migrations where created_at = ${entry!.when}`;
      expect(row?.n).toBe(1);
    }
  });

  test("a fresh database and one taken from 0073 end with the same catalog", () => {
    expect(seededFirst).toEqual(freshFirst);
  });

  test("running it a second time changes nothing, on either database", async () => {
    await rerun0074(fresh);
    expect(await catalog(fresh)).toEqual(freshFirst);

    await rerun0074(seeded);
    expect(await catalog(seeded)).toEqual(seededFirst);
    expect(await bridgeClasses(seeded)).toEqual(classesFirst);
  });

  test("adds write only to active bridges that called a write tool in the last 90 days", () => {
    expect(classesFirst).toEqual({
      "destructive-recent-write": ["read", "destructive", "write"],
      "empty-recent-write": ["read", "write"],
      "malformed-recent-write": ["read", "write"],
      "paused-recent-write": ["read"],
      "read-no-calls": ["read"],
      "read-old-write": ["read"],
      "read-recent-doubled-write": ["read", "write"],
      "read-recent-dotted-write": ["read", "write"],
      "read-recent-mcp-write": ["read", "write"],
      "read-recent-reads": ["read"],
      "read-refused-write": ["read"],
      "read-unknown-tool": ["read"],
      "revoked-recent-write": ["read"],
      "write-already": ["read", "write"],
    });
  });

  test("audits each bridge it changes once, as the system, with what it replaced", async () => {
    const rows = await seeded<{ target_id: string; actor_type: string; before_json: unknown; after_json: unknown; metadata_json: unknown }[]>`
      select target_id, actor_type, before_json, after_json, metadata_json from audit_events
      where action = 'mcp.bridge.classes_updated' and target_type = 'mcp_bridge' order by target_id
    `;
    const changed = BRIDGES.filter((bridge) => JSON.stringify(classesFirst[bridge.name]) !== JSON.stringify(bridge.classes));
    expect(rows.map((row) => row.target_id).sort()).toEqual(changed.map((bridge) => bridgeIds.get(bridge.name)!).sort());
    const malformed = rows.find((row) => row.target_id === bridgeIds.get("malformed-recent-write"));
    expect(malformed).toEqual({
      target_id: bridgeIds.get("malformed-recent-write")!,
      actor_type: "system",
      before_json: { allowedCapabilityClasses: { read: true } },
      after_json: { allowedCapabilityClasses: ["read", "write"] },
      metadata_json: { source: "migration.0074" },
    });
  });

  test("a later run never gives write back to a bridge a person turned changes off on, nor to a refused write call", async () => {
    const bridgeId = bridgeIds.get("read-recent-mcp-write")!;
    // What the "Allow changes" switch writes (`updateBridgeCapabilityClasses`): the classes and their audit event, in one go.
    await seeded`update mcp_bridges set allowed_capability_classes_json = ${seeded.json(["read"])}, updated_at = now() where id = ${bridgeId}`;
    await seeded`
      insert into audit_events (organization_id, project_id, actor_type, actor_id, target_type, target_id, action, before_json, after_json, metadata_json)
      values (${ids.org}, ${ids.project}, 'user', ${ids.user}, 'mcp_bridge', ${bridgeId}, 'mcp.bridge.classes_updated',
        ${seeded.json({ allowedCapabilityClasses: ["read", "write"] })}, ${seeded.json({ allowedCapabilityClasses: ["read"] })},
        ${seeded.json({ source: "console.mcp.bridges" })})
    `;
    // The bridge keeps calling: one write refused for its class, one that went through before the switch.
    for (const statusClass of ["client_error", "ok"]) {
      await seeded`
        insert into mcp_bridge_events (bridge_id, organization_id, project_id, event_type, tool_name, duration_ms, status_class, request_id)
        values (${bridgeId}, ${ids.org}, ${ids.project}, 'tools_call', 'ravi_pages_ship', 9, ${statusClass}, ${randomUUID()})
      `;
    }
    const [auditsBefore] = await seeded`select count(*)::int as n from audit_events where action = 'mcp.bridge.classes_updated'`;

    await rerun0074(seeded);
    await rerun0074(seeded);

    const classes = await bridgeClasses(seeded);
    expect(classes["read-recent-mcp-write"]).toEqual(["read"]);
    expect(classes["read-refused-write"]).toEqual(["read"]);
    const others: Record<string, unknown> = { ...classes, "read-recent-mcp-write": classesFirst["read-recent-mcp-write"] };
    expect(others).toEqual(classesFirst);
    const [auditsAfter] = await seeded`select count(*)::int as n from audit_events where action = 'mcp.bridge.classes_updated'`;
    expect(auditsAfter?.n).toBe(auditsBefore?.n);

    // Put back as the first run left it, for the tests below.
    await seeded`update mcp_bridges set allowed_capability_classes_json = ${seeded.json(["read", "write"])} where id = ${bridgeId}`;
  });

  test("the backfill names every MCP write of the operations fixture, by tool name and by dotted id, and nothing else", () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { definitions: { id: string; class: string; surfaces: string[] }[] };
    const writes = fixture.definitions.filter((definition) => definition.class === "write" && definition.surfaces.includes("mcp")).map((definition) => definition.id);
    expect(writes.length).toBe(28);
    expect(backfillToolNames()).toEqual(writes.flatMap((id) => [mcpToolName(id), id]).sort());
  });

  test("existing clients, tokens and events keep their rows: clients become dcr, events get no protocol version", async () => {
    const clientsAfter: unknown[] = [...(await seeded`select id, client_id, bridge_id from mcp_oauth_clients order by id`)];
    expect(clientsAfter).toEqual(clientsAt0073);
    const kinds = await seeded`select distinct registration_kind, metadata_fetched_at from mcp_oauth_clients`;
    expect([...kinds]).toEqual([{ registration_kind: "dcr", metadata_fetched_at: null }]);
    const [tokens] = await seeded`select count(*)::int as n from mcp_oauth_tokens`;
    expect(tokens?.n).toBe(BRIDGES.length);
    const [versions] = await seeded`select count(*)::int as n, count(protocol_version)::int as versioned from mcp_bridge_events`;
    expect(versions?.n).toBeGreaterThan(BRIDGES.length);
    expect(versions?.versioned).toBe(0);
  });

  test("client_id is unique per bridge, no longer across bridges, and still indexed on its own", async () => {
    const indexes = await fresh<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes where tablename = 'mcp_oauth_clients' order by indexname
    `;
    const names = indexes.map((index) => index.indexname);
    expect(names).not.toContain("mcp_oauth_clients_client_id_unique");
    expect(indexes.find((index) => index.indexname === "mcp_oauth_clients_bridge_client_unique")?.indexdef).toContain(
      "CREATE UNIQUE INDEX mcp_oauth_clients_bridge_client_unique ON public.mcp_oauth_clients USING btree (bridge_id, client_id)",
    );
    expect(indexes.find((index) => index.indexname === "mcp_oauth_clients_client_id_idx")?.indexdef).toContain("USING btree (client_id)");

    const cimd = "https://client.example.test/oauth/metadata.json";
    const [first, second] = [bridgeIds.get("read-no-calls")!, bridgeIds.get("write-already")!];
    const insert = (bridgeId: string) => seeded`
      insert into mcp_oauth_clients (organization_id, project_id, bridge_id, client_id, client_name, registration_kind, metadata_fetched_at)
      values (${ids.org}, ${ids.project}, ${bridgeId}, ${cimd}, 'CIMD client', 'cimd', now())
    `;
    await insert(first);
    await insert(second);
    // A postgres.js query only starts when something awaits it. The Bun of CI (1.3.3) waits on a promise handed to `expect`
    // without awaiting it: the bare query never ran, the test timed out and `bun test` never returned (the first run of
    // this suite in CI). `Promise.resolve` awaits it, as the Drizzle inserts below are.
    await expect(Promise.resolve(insert(first))).rejects.toThrow(/mcp_oauth_clients_bridge_client_unique/);
    await expect(
      Promise.resolve(
        seeded`insert into mcp_oauth_clients (organization_id, project_id, bridge_id, client_id, client_name, registration_kind)
          values (${ids.org}, ${ids.project}, ${first}, 'other', 'x', 'ldap')`,
      ),
    ).rejects.toThrow(/mcp_oauth_clients_registration_kind_check/);
  });

  test("adds the six event types after the existing ones", async () => {
    const labels = (await fresh<{ enumlabel: string }[]>`
      select e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid
      where t.typname = 'mcp_bridge_event_type' order by e.enumsortorder
    `).map((row) => row.enumlabel);
    expect(labels.slice(-NEW_EVENT_TYPES.length)).toEqual(NEW_EVENT_TYPES);
    expect(labels).toEqual([...schema.mcpBridgeEventType.enumValues]);
  });

  test("the Drizzle schema names the same columns, indexes and checks as the database", async () => {
    const tables = [schema.mcpConfirmations, schema.mcpTasks, schema.mcpOrgSettings, schema.mcpOAuthClients, schema.mcpBridgeEvents];
    for (const table of tables) {
      const config = getTableConfig(table);
      const columns = await fresh<{ column_name: string; is_nullable: string }[]>`
        select column_name, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = ${config.name} order by column_name
      `;
      expect(columns.map((column) => [column.column_name, column.is_nullable === "NO"])).toEqual(
        config.columns.map((column) => [column.name, column.notNull] as [string, boolean]).sort((a, b) => a[0].localeCompare(b[0])),
      );
      const indexes = await fresh<{ indexname: string }[]>`
        select indexname from pg_indexes where schemaname = 'public' and tablename = ${config.name} and indexname not like '%_pkey'
      `;
      expect(indexes.map((index) => index.indexname).sort()).toEqual(config.indexes.map((index) => index.config.name!).sort());
      const checks = await fresh<{ conname: string }[]>`
        select conname from pg_constraint where conrelid = ${config.name}::regclass and contype = 'c'
      `;
      expect(checks.map((check) => check.conname).sort()).toEqual(config.checks.map((check) => check.name).sort());
      const foreignKeys = await fresh<{ conname: string; definition: string }[]>`
        select conname, pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = ${config.name}::regclass and contype = 'f'
      `;
      expect(foreignKeys.map((fk) => fk.conname).sort()).toEqual(config.foreignKeys.map((fk) => fk.getName()).sort());
      for (const fk of config.foreignKeys) {
        const onDelete = (fk.onDelete ?? "no action").toUpperCase();
        const definition = foreignKeys.find((row) => row.conname === fk.getName())?.definition ?? "";
        if (onDelete === "NO ACTION") expect(definition).not.toContain("ON DELETE");
        else expect(definition).toContain(`ON DELETE ${onDelete}`);
      }
    }
  });

  test("the new tables take rows through Drizzle and enforce their checks and bindings", async () => {
    const orm = drizzle(seeded, { schema });
    const bridgeId = bridgeIds.get("write-already")!;
    const clientId = clientIds.get("write-already")!;
    const jti = randomUUID();
    const confirmation = {
      jti,
      organizationId: ids.org,
      bridgeId,
      subjectUserId: ids.user,
      oauthClientId: clientId,
      operationId: "ravi.pages.ship",
      stage: "confirm" as const,
      outcome: "used" as const,
      expiresAt: new Date(Date.now() + 5 * 60_000),
    };
    const firstConsume = await orm.insert(schema.mcpConfirmations).values(confirmation).onConflictDoNothing().returning({ jti: schema.mcpConfirmations.jti });
    expect(firstConsume).toEqual([{ jti }]);
    const secondConsume = await orm.insert(schema.mcpConfirmations).values(confirmation).onConflictDoNothing().returning({ jti: schema.mcpConfirmations.jti });
    expect(secondConsume).toEqual([]);
    await expect(Promise.resolve(orm.insert(schema.mcpConfirmations).values({ ...confirmation, jti: randomUUID(), stage: "other" as never }))).rejects.toThrow();
    await expect(Promise.resolve(orm.insert(schema.mcpConfirmations).values({ ...confirmation, jti: randomUUID(), outcome: "other" as never }))).rejects.toThrow();

    const task = {
      taskIdHash: `sha256-${randomUUID()}`,
      organizationId: ids.org,
      bridgeId,
      oauthClientId: clientId,
      subjectUserId: ids.user,
      operationId: "ravi.cloud_agents.runs.start",
      inputHash: "input-hash",
      kind: "cloud_run" as const,
      refId: randomUUID(),
      pollIntervalMs: 10_000,
      ttlMs: 86_400_000,
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    const [created] = await orm.insert(schema.mcpTasks).values(task).returning();
    expect(created).toMatchObject({ status: "working", resultJson: null, errorJson: null, cancelRequestedAt: null });
    await expect(Promise.resolve(orm.insert(schema.mcpTasks).values(task))).rejects.toThrow();
    await expect(Promise.resolve(orm.insert(schema.mcpTasks).values({ ...task, taskIdHash: `sha256-${randomUUID()}`, kind: "other" as never }))).rejects.toThrow();
    await expect(Promise.resolve(orm.insert(schema.mcpTasks).values({ ...task, taskIdHash: `sha256-${randomUUID()}`, status: "done" as never }))).rejects.toThrow();
    await expect(Promise.resolve(orm.insert(schema.mcpTasks).values({ ...task, taskIdHash: `sha256-${randomUUID()}`, ttlMs: 0 }))).rejects.toThrow();

    await orm.insert(schema.mcpOrgSettings).values({ organizationId: ids.org, updatedByUserId: ids.user });
    const [settings] = await seeded`select skills_enabled from mcp_org_settings where organization_id = ${ids.org}`;
    expect(settings?.skills_enabled).toBe(true);

    // Deleting the OAuth client keeps the consumed confirmation (single use outlives the client) and drops its tasks.
    await seeded`delete from mcp_oauth_clients where id = ${clientId}`;
    const [kept] = await seeded`select oauth_client_id from mcp_confirmations where jti = ${jti}`;
    expect(kept?.oauth_client_id).toBeNull();
    const [tasks] = await seeded`select count(*)::int as n from mcp_tasks where bridge_id = ${bridgeId}`;
    expect(tasks?.n).toBe(0);

    // Deleting the organization takes every row of the three tables with it.
    await seeded`delete from organizations where id = ${ids.org}`;
    for (const table of ["mcp_confirmations", "mcp_tasks", "mcp_org_settings"]) {
      const [left] = await seeded.unsafe(`select count(*)::int as n from ${table}`);
      expect(left?.n).toBe(0);
    }
  });

  test("bounds its own lock waits to 5 s and leaves the session's lock timeout to what runs after it in the transaction", async () => {
    const statements = readFileSync(MIGRATION_0074, "utf8").split("--> statement-breakpoint");
    const [session] = await fresh<{ value: string }[]>`select current_setting('lock_timeout') as value`;
    const seen = await fresh.begin(async (tx) => {
      const values: string[] = [];
      for (const [index, statement] of statements.entries()) {
        await tx.unsafe(statement);
        if (index === 0 || index === statements.length - 1) {
          const [row] = await tx.unsafe<{ value: string }[]>("select current_setting('lock_timeout') as value");
          values.push(row!.value);
        }
      }
      return values;
    });
    // The migrator applies a later migration of the same run in this transaction: it must not inherit the 5 s.
    expect(seen).toEqual(["5s", session!.value]);
    expect(session!.value).not.toBe("5s");
  });
});
