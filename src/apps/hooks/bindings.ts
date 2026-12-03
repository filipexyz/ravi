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
}

interface BindingRow {
  app_id: string;
  agent_id: string;
  hook: string;
  enabled_at: number;
  enabled_by: string;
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
}

function toBinding(row: BindingRow): AppHookBinding {
  return {
    appId: row.app_id,
    agentId: row.agent_id,
    hook: row.hook as AppHookName,
    enabledAt: row.enabled_at,
    enabledBy: row.enabled_by,
  };
}

/** Switches the hook on; true when it was off. */
export function enableAppHook(input: {
  appId: string;
  agentId: string;
  hook: AppHookName;
  enabledBy: string;
  now?: number;
}): boolean {
  ensureTable();
  const result = getDb()
    .prepare(
      `INSERT INTO app_hook_bindings (app_id, agent_id, hook, enabled_at, enabled_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (app_id, agent_id, hook) DO NOTHING`,
    )
    .run(input.appId, input.agentId, input.hook, input.now ?? Date.now(), input.enabledBy);
  return Number(result.changes) > 0;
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
      `SELECT app_id, agent_id, hook, enabled_at, enabled_by FROM app_hook_bindings
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY app_id, agent_id, hook`,
    )
    .all(...params) as BindingRow[];
  return rows.map(toBinding);
}

function ensureMuteTable(): void {
  getDb()
    .prepare(
      `CREATE TABLE IF NOT EXISTS app_hook_mutes (
        app_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        hook TEXT NOT NULL,
        muted_at INTEGER NOT NULL,
        muted_by TEXT NOT NULL,
        PRIMARY KEY (app_id, agent_id, hook)
      )`,
    )
    .run();
}

/**
 * Silences the hook of a store app for one agent while the app stays exposed to it (spec apps/hooks, "Where it
 * runs"): a store app's hook runs on the agents it is exposed to, so this is how `apps hooks off` applies to it.
 * Returns true when it was not muted before.
 */
export function muteAppHook(input: {
  appId: string;
  agentId: string;
  hook: AppHookName;
  mutedBy: string;
  now?: number;
}): boolean {
  ensureMuteTable();
  const result = getDb()
    .prepare(
      `INSERT INTO app_hook_mutes (app_id, agent_id, hook, muted_at, muted_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (app_id, agent_id, hook) DO NOTHING`,
    )
    .run(input.appId, input.agentId, input.hook, input.now ?? Date.now(), input.mutedBy);
  return Number(result.changes) > 0;
}

/** Lifts a mute; true when it was muted. */
export function unmuteAppHook(input: { appId: string; agentId: string; hook: AppHookName }): boolean {
  ensureMuteTable();
  const result = getDb()
    .prepare("DELETE FROM app_hook_mutes WHERE app_id = ? AND agent_id = ? AND hook = ?")
    .run(input.appId, input.agentId, input.hook);
  return Number(result.changes) > 0;
}

/** Clears the mutes of an app: for one agent, or every agent. Used when the app is uninstalled. */
export function clearAppHookMutes(input: { appId: string; agentId?: string }): number {
  ensureMuteTable();
  const result = input.agentId
    ? getDb().prepare("DELETE FROM app_hook_mutes WHERE app_id = ? AND agent_id = ?").run(input.appId, input.agentId)
    : getDb().prepare("DELETE FROM app_hook_mutes WHERE app_id = ?").run(input.appId);
  return Number(result.changes);
}

export function isAppHookMuted(appId: string, agentId: string, hook: AppHookName): boolean {
  ensureMuteTable();
  return Boolean(
    getDb()
      .prepare("SELECT 1 FROM app_hook_mutes WHERE app_id = ? AND agent_id = ? AND hook = ?")
      .get(appId, agentId, hook),
  );
}

export function listAppHookMutes(filter: { agentId?: string; appId?: string } = {}): Array<{
  appId: string;
  agentId: string;
  hook: AppHookName;
  mutedAt: number;
  mutedBy: string;
}> {
  ensureMuteTable();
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
      `SELECT app_id, agent_id, hook, muted_at, muted_by FROM app_hook_mutes
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY app_id, agent_id, hook`,
    )
    .all(...params) as Array<{ app_id: string; agent_id: string; hook: string; muted_at: number; muted_by: string }>;
  return rows.map((row) => ({
    appId: row.app_id,
    agentId: row.agent_id,
    hook: row.hook as AppHookName,
    mutedAt: row.muted_at,
    mutedBy: row.muted_by,
  }));
}
