import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../utils/logger.js";
import { getRaviStateDir } from "../../utils/paths.js";

type Evidence = { id: string; channel: string; ts: string };
type Scope = { accountId: string; instanceAliases: readonly string[] };

// Each empty directory is one atomic, idempotent marker. This must work even while the
// router database is locked. Never save an envelope, rendered blocks or credentials.
const marker = /^([a-f0-9-]{36})_(D[A-Z0-9]{1,31})_(\d{6,12}\.\d{1,9})$/;
const volatile = new Map<string, Set<string>>();

function directory(account: string, instance: string) {
  const key = createHash("sha256")
    .update(JSON.stringify([account, instance.trim()]))
    .digest("hex");
  return join(getRaviStateDir(), "slack-decision-edits", key);
}

export function deferDecisionEdit(account: string, instance: string, evidence: Evidence) {
  const name = [evidence.id, evidence.channel, evidence.ts].join("_");
  if (!marker.test(name)) return;
  const dir = directory(account, instance);
  try {
    mkdirSync(join(dir, name), { recursive: true, mode: 0o700 });
  } catch (error) {
    // Preserve normal ACK and retry in this process even if both stores are unavailable.
    const pending = volatile.get(dir) ?? new Set<string>();
    pending.add(name);
    volatile.set(dir, pending);
    logger.warn("Private decision edit retry is memory-only", {
      cause: error instanceof Error ? error.name : "unknown",
    });
  }
}

export function retryDecisionEdits(
  scope: Scope,
  accepting: () => boolean,
  observe: (e: Evidence, scope: Scope) => void,
) {
  for (const instance of scope.instanceAliases) {
    const dir = directory(scope.accountId, instance);
    const pending = volatile.get(dir);
    const entries = new Set(pending);
    try {
      for (const name of readdirSync(dir)) entries.add(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        logger.warn("Cannot list private decision edits", { cause: error instanceof Error ? error.name : "unknown" });
    }
    let remaining = 20;
    for (const name of entries) {
      const match = marker.exec(name);
      if (!match) continue;
      if (!accepting() || remaining-- === 0) break;
      const [, id, channel, ts] = match;
      try {
        // Use the live aliases and the original exact-match SQL. A duplicate after a crash
        // cannot rearm a settled receipt. A thrown write leaves the marker for the next tick.
        observe({ id, channel, ts }, scope);
        pending?.delete(name);
        rmdirSync(join(dir, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          logger.warn("Private decision edit retry deferred", {
            cause: error instanceof Error ? error.name : "unknown",
          });
      }
    }
    if (pending?.size === 0) volatile.delete(dir);
  }
}
