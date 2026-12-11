import { getDb } from "../router/router-db.js";

/**
 * The repositories this install has followed a PR of, recorded by the path that confirms a follow
 * (`ensureGhWatchFollow`, before it arms any watch) and kept forever: one `settings` row per repository, written
 * once and never removed by the runtime. The audits read PRs only of followed repositories, and a set built from the
 * live follows and watches lost a repository when its last follow was swept and its watch had never been created
 * (review of #1435, round 8, B1). A wait's ref never writes here.
 */
const PREFIX = "handoffs.followed-repository:";
const REPO = /^[^/\s#]+\/[^/\s#]+$/;

export function recordFollowedRepository(repo: string, now = Date.now()): void {
  const name = repo.trim().toLowerCase();
  if (!REPO.test(name) || name.split("/").some((part) => part === "." || part === "..")) return;
  getDb()
    .prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
    .run(`${PREFIX}${name}`, String(now), now);
}

export function listRecordedFollowedRepositories(): string[] {
  const rows = getDb()
    .prepare("SELECT key FROM settings WHERE substr(key, 1, ?) = ?")
    .all(PREFIX.length, PREFIX) as Array<{ key: string }>;
  return rows.map((row) => row.key.slice(PREFIX.length));
}
