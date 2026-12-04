/**
 * Revoking a context must not load the whole `contexts` table into the event
 * loop. On 04/12 every turn end did (48k rows, 2-6 s of synchronous work each),
 * the daemon event loop stalled for up to 27 s every few seconds and every
 * session looked dead. The lineage walks now go through two indexes; these
 * tests pin the index use, the walk itself, and that one malformed metadata row
 * cannot break the lookup or the index build.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  CONTEXT_PARENT_ID_EXPR,
  CONTEXT_PROJECTION_SOURCE_EXPR,
  dbCreateAgent,
  dbDeleteAgent,
  dbGetContext,
  dbListActiveActorProjections,
  dbListChildContexts,
  getDb,
} from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createRuntimeContext, issueRuntimeContext, revokeRuntimeContext } from "./context-registry.js";

const AGENT = "test-context-revoke-indexed";
let stateDir: string | null = null;

function plan(sql: string, ...params: Array<string | number>): string {
  const rows = getDb()
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

function parent() {
  return createRuntimeContext({
    kind: "agent-runtime",
    agentId: AGENT,
    capabilities: [{ permission: "execute", objectType: "group", objectId: "daemon" }],
    ttlMs: 60 * 60 * 1000,
  });
}

function child(of: ReturnType<typeof parent>, name: string) {
  return issueRuntimeContext({
    parent: of,
    cliName: name,
    capabilities: [{ permission: "execute", objectType: "group", objectId: "daemon" }],
  });
}

describe("context revocation walks indexes, not the whole table", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-context-revoke-indexed-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/test-context-revoke-indexed" });
  });

  afterEach(async () => {
    getDb().prepare("DELETE FROM contexts WHERE agent_id = ?").run(AGENT);
    dbDeleteAgent(AGENT);
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("the child lookup uses idx_contexts_parent", () => {
    const detail = plan(`SELECT * FROM contexts WHERE ${CONTEXT_PARENT_ID_EXPR} = ?`, "ctx_x");
    // SEARCH, not SCAN: a scan of a partial index still walks every child row.
    expect(detail).toMatch(/SEARCH contexts USING INDEX idx_contexts_parent \(/);
  });

  it("the actor projection lookup uses idx_contexts_projection_source", () => {
    const detail = plan(`SELECT * FROM contexts WHERE ${CONTEXT_PROJECTION_SOURCE_EXPR} IN (?, ?)`, "ctx_a", "ctx_b");
    expect(detail).toMatch(/SEARCH contexts USING INDEX idx_contexts_projection_source \(/);
  });

  it("finds direct children only, live or revoked on request", () => {
    const root = parent();
    const a = child(root, "a");
    const b = child(root, "b");
    const grandchild = child(a, "grandchild");
    const other = child(parent(), "other");

    const ids = dbListChildContexts(root.contextId).map((ctx) => ctx.contextId);
    expect(ids.sort()).toEqual([a.contextId, b.contextId].sort());
    expect(ids).not.toContain(grandchild.contextId);
    expect(ids).not.toContain(other.contextId);

    revokeRuntimeContext(b.contextId, { cascade: false });
    expect(dbListChildContexts(root.contextId).map((ctx) => ctx.contextId)).toEqual([a.contextId]);
    expect(
      dbListChildContexts(root.contextId, { includeInactive: true })
        .map((ctx) => ctx.contextId)
        .sort(),
    ).toEqual([a.contextId, b.contextId].sort());
  });

  it("cascades through three levels without touching unrelated contexts", () => {
    const root = parent();
    const a = child(root, "a");
    const b = child(a, "b");
    const c = child(b, "c");
    const unrelated = child(parent(), "unrelated");

    const result = revokeRuntimeContext(root.contextId, { reason: "indexed-walk" });

    expect(result.cascaded.map((ctx) => ctx.contextId).sort()).toEqual([a.contextId, b.contextId, c.contextId].sort());
    for (const id of [a.contextId, b.contextId, c.contextId]) {
      expect(dbGetContext(id)?.revokedAt).toBe(result.revokedAt);
    }
    expect(dbGetContext(unrelated.contextId)?.revokedAt).toBeUndefined();
  });

  it("finds a live actor projection by its source and ignores a revoked one", () => {
    const db = getDb();
    const source = parent();
    const projection = child(parent(), "projection");
    const revokedProjection = child(parent(), "revoked-projection");
    const metadata = JSON.stringify({ actorProjection: { sourceContextId: source.contextId } });
    db.prepare("UPDATE contexts SET metadata_json = ? WHERE context_id IN (?, ?)").run(
      metadata,
      projection.contextId,
      revokedProjection.contextId,
    );
    revokeRuntimeContext(revokedProjection.contextId, { cascade: false });

    const ids = dbListActiveActorProjections([source.contextId]).map((ctx) => ctx.contextId);
    expect(ids).toEqual([projection.contextId]);
    expect(dbListActiveActorProjections([])).toEqual([]);
  });

  it("a malformed metadata row breaks neither the lookup nor the cascade", () => {
    const root = parent();
    const a = child(root, "a");
    const broken = child(parent(), "broken");
    getDb().prepare("UPDATE contexts SET metadata_json = ? WHERE context_id = ?").run("{not json", broken.contextId);

    expect(dbListChildContexts(root.contextId).map((ctx) => ctx.contextId)).toEqual([a.contextId]);
    const result = revokeRuntimeContext(root.contextId);
    expect(result.cascaded.map((ctx) => ctx.contextId)).toEqual([a.contextId]);
    // Rebuilding the indexes over the malformed row must not throw (boot path).
    expect(() => getDb().exec("REINDEX idx_contexts_parent; REINDEX idx_contexts_projection_source")).not.toThrow();
  });
});
