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
  /** sha256 of the manifest file the operator or owner approved; null on a binding made before the pin existed. */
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
 * Switches the hook on; true when it was off. `manifestSha256` is the manifest the approval was given for: a hook that
 * reads it at run time (`toolAfter`) runs only while the file on disk still has this hash. Switching on again over a
 * hook that is already on re-pins it to the manifest approved now.
 */
export function enableAppHook(input: {
  appId: string;
  agentId: string;
  hook: AppHookName;
  enabledBy: string;
  manifestSha256?: string;
  now?: number;
}): boolean {
  ensureTable();
  const pin = input.manifestSha256 ?? null;
  const wasOn = isAppHookEnabled(input.appId, input.agentId, input.hook);
  getDb()
    .prepare(
      `INSERT INTO app_hook_bindings (app_id, agent_id, hook, enabled_at, enabled_by, manifest_sha256)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_id, agent_id, hook) DO UPDATE SET manifest_sha256 = excluded.manifest_sha256
       WHERE excluded.manifest_sha256 IS NOT NULL`,
    )
    .run(input.appId, input.agentId, input.hook, input.now ?? Date.now(), input.enabledBy, pin);
  return !wasOn;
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
