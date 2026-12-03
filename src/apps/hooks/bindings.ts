/**
 * Which app hooks are on for which agent (spec apps/hooks, "Where it runs"). A hook runs only on an agent it was
 * switched on for, by the operator: a wildcard grant (`use app:*`, full-access) never switches a hook on. Turning it
 * off only takes power away and applies at once.
 */
import { getDb } from "../../router/router-db.js";
import type { AppHookName } from "./types.js";

export interface AppHookBinding {
  readonly appId: string;
  readonly agentId: string;
  readonly hook: AppHookName;
  readonly enabledAt: number;
  /** Who switched it on: `operator` (terminal) or `owner:<contact id>` (approved request). */
  readonly enabledBy: string;
  /**
   * The sha256 of the manifest file approved with it (PR 6). A hook whose manifest no longer has this sha runs without
   * a context key until it is approved again; null for a binding written before the sha was kept.
   */
  readonly manifestSha256: string | null;
}

interface BindingRow {
  app_id: string;
  agent_id: string;
  hook: string;
  enabled_at: number;
  enabled_by: string;
  manifest_sha256: string | null;
}

function ensureTable(): void {
  getDb()
    .prepare(
      `CREATE TABLE IF NOT EXISTS app_hook_bindings (
        app_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        hook TEXT NOT NULL,
        enabled_at INTEGER NOT NULL,
        enabled_by TEXT NOT NULL,
        PRIMARY KEY (app_id, agent_id, hook)
      )`,
    )
    .run();
  const columns = getDb().prepare("PRAGMA table_info(app_hook_bindings)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "manifest_sha256")) {
    getDb().prepare("ALTER TABLE app_hook_bindings ADD COLUMN manifest_sha256 TEXT").run();
  }
}

function toBinding(row: BindingRow): AppHookBinding {
  return {
    appId: row.app_id,
    agentId: row.agent_id,
    hook: row.hook as AppHookName,
    enabledAt: row.enabled_at,
    enabledBy: row.enabled_by,
    manifestSha256: row.manifest_sha256 ?? null,
  };
}

/**
 * Switches the hook on, pinned to the approved manifest sha; true when it was off or pinned to another manifest (the
 * new approval replaces the pin and who gave it).
 */
export function enableAppHook(input: {
  appId: string;
  agentId: string;
  hook: AppHookName;
  enabledBy: string;
  manifestSha256?: string | null;
  now?: number;
}): boolean {
  ensureTable();
  const sha = input.manifestSha256 ?? null;
  const result = getDb()
    .prepare(
      `INSERT INTO app_hook_bindings (app_id, agent_id, hook, enabled_at, enabled_by, manifest_sha256)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_id, agent_id, hook) DO UPDATE SET
         manifest_sha256 = excluded.manifest_sha256,
         enabled_by = excluded.enabled_by
       WHERE app_hook_bindings.manifest_sha256 IS NOT excluded.manifest_sha256`,
    )
    .run(input.appId, input.agentId, input.hook, input.now ?? Date.now(), input.enabledBy, sha);
  return Number(result.changes) > 0;
}

/** The manifest sha approved with the hook, or null when it is off or was switched on before the sha was kept. */
export function appHookApprovedSha256(appId: string, agentId: string, hook: AppHookName): string | null {
  ensureTable();
  const row = getDb()
    .prepare("SELECT manifest_sha256 FROM app_hook_bindings WHERE app_id = ? AND agent_id = ? AND hook = ?")
    .get(appId, agentId, hook) as { manifest_sha256: string | null } | undefined;
  return row?.manifest_sha256 ?? null;
}

/** Switches hooks off: one agent or every agent, one hook or all of them. Returns how many were on. */
export function disableAppHooks(input: { appId: string; agentId?: string; hook?: AppHookName }): number {
  ensureTable();
  const where = ["app_id = ?"];
  const params: string[] = [input.appId];
  if (input.agentId) {
    where.push("agent_id = ?");
    params.push(input.agentId);
  }
  if (input.hook) {
    where.push("hook = ?");
    params.push(input.hook);
  }
  const result = getDb()
    .prepare(`DELETE FROM app_hook_bindings WHERE ${where.join(" AND ")}`)
    .run(...params);
  return Number(result.changes);
}

export function isAppHookEnabled(appId: string, agentId: string, hook: AppHookName): boolean {
  ensureTable();
  return Boolean(
    getDb()
      .prepare("SELECT 1 FROM app_hook_bindings WHERE app_id = ? AND agent_id = ? AND hook = ?")
      .get(appId, agentId, hook),
  );
}

/** The hooks on for one agent, or every binding. */
export function listAppHookBindings(filter: { agentId?: string; appId?: string } = {}): AppHookBinding[] {
  ensureTable();
  const where: string[] = [];
  const params: string[] = [];
  if (filter.agentId) {
    where.push("agent_id = ?");
    params.push(filter.agentId);
  }
  if (filter.appId) {
    where.push("app_id = ?");
    params.push(filter.appId);
  }
  const rows = getDb()
    .prepare(
      `SELECT app_id, agent_id, hook, enabled_at, enabled_by, manifest_sha256 FROM app_hook_bindings
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY app_id, agent_id, hook`,
    )
    .all(...params) as BindingRow[];
  return rows.map(toBinding);
}
