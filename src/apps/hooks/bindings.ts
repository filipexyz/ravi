/**
 * Which app hooks are on for which agent (spec apps/hooks, "Where it runs"). A hook runs only on an agent it was
 * switched on for, by the operator: a wildcard grant (`use app:*`, full-access) never switches a hook on. Turning it
 * off only takes power away and applies at once.
 */
import { getDb } from "../../router/router-db.js";
import { invalidateAppHookCache } from "./hook-cache.js";
import type { AppHookName } from "./types.js";

export interface AppHookBinding {
  readonly appId: string;
  readonly agentId: string;
  readonly hook: AppHookName;
  readonly enabledAt: number;
  /** Who switched it on: `operator` (the operator's terminal) or `owner` (a request the installation owner approved). */
  readonly enabledBy: string;
  /**
   * What was approved: the sha256 of the manifest file and the hook's command at that moment. The turn runs the hook
   * only while both still match; any edit of the manifest or of the command waits for a new approval.
   */
  readonly manifestSha256: string;
  readonly command: string;
}

interface BindingRow {
  app_id: string;
  agent_id: string;
  hook: string;
  enabled_at: number;
  enabled_by: string;
  manifest_sha256: string;
  command: string;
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
        manifest_sha256 TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (app_id, agent_id, hook)
      )`,
    )
    .run();
  // A table from before the pins: a row with no pins matches no manifest, so it waits for a new approval.
  const columns = getDb().prepare("PRAGMA table_info(app_hook_bindings)").all() as Array<{ name: string }>;
  for (const column of ["manifest_sha256", "command"]) {
    if (!columns.some((existing) => existing.name === column)) {
      getDb().prepare(`ALTER TABLE app_hook_bindings ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`).run();
    }
  }
}

function toBinding(row: BindingRow): AppHookBinding {
  return {
    appId: row.app_id,
    agentId: row.agent_id,
    hook: row.hook as AppHookName,
    enabledAt: row.enabled_at,
    enabledBy: row.enabled_by,
    manifestSha256: row.manifest_sha256,
    command: row.command,
  };
}

/**
 * Switches the hook on, pinned to the manifest's sha256 and the hook's command; true when it was off or pinned to
 * something else (a new approval after the app changed).
 */
export function enableAppHook(input: {
  appId: string;
  agentId: string;
  hook: AppHookName;
  enabledBy: string;
  manifestSha256: string;
  command: string;
  now?: number;
}): boolean {
  ensureTable();
  const result = getDb()
    .prepare(
      `INSERT INTO app_hook_bindings (app_id, agent_id, hook, enabled_at, enabled_by, manifest_sha256, command)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_id, agent_id, hook) DO UPDATE SET
         enabled_at = excluded.enabled_at,
         enabled_by = excluded.enabled_by,
         manifest_sha256 = excluded.manifest_sha256,
         command = excluded.command
       WHERE manifest_sha256 <> excluded.manifest_sha256 OR command <> excluded.command`,
    )
    .run(
      input.appId,
      input.agentId,
      input.hook,
      input.now ?? Date.now(),
      input.enabledBy,
      input.manifestSha256,
      input.command,
    );
  // Switching on starts from nothing: a cached answer of an earlier "on" never serves the new one.
  invalidateAppHookCache(input.appId);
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
  // Off applies at once and also drops what the core kept of the app: cached answers and remembered blocks.
  invalidateAppHookCache(input.appId);
  return Number(result.changes);
}

/** Whether the hook is on; with `pins`, only when it is on for exactly that manifest and command. */
export function isAppHookEnabled(
  appId: string,
  agentId: string,
  hook: AppHookName,
  pins?: { manifestSha256: string; command: string },
): boolean {
  ensureTable();
  const row = getDb()
    .prepare("SELECT manifest_sha256, command FROM app_hook_bindings WHERE app_id = ? AND agent_id = ? AND hook = ?")
    .get(appId, agentId, hook) as Pick<BindingRow, "manifest_sha256" | "command"> | undefined;
  if (!row) return false;
  return !pins || (row.manifest_sha256 === pins.manifestSha256 && row.command === pins.command);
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
      `SELECT app_id, agent_id, hook, enabled_at, enabled_by, manifest_sha256, command FROM app_hook_bindings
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
