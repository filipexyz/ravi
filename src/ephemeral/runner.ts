/**
 * Ephemeral Session Cleanup Runner
 *
 * Periodically checks for expiring/expired ephemeral sessions.
 * - 10 minutes before expiry: sends warning to session
 * - On expiry: aborts SDK subprocess, deletes session
 */

import { nats } from "../nats.js";
import { publishSessionPrompt } from "../omni/session-stream.js";
import { logger } from "../utils/logger.js";
import {
  expireEphemeralSession,
  getExpiringSessions,
  getExpiredSessions,
  listEphemeralSessionIdentities,
} from "../router/sessions.js";
import { dbCleanupMessageMeta, dbCleanupExpiredSessions, dbPruneStaleRows } from "../router/router-db.js";
import { rollupDailyMetrics } from "../metrics/rollup.js";
import { DEFAULT_CRASH_RECOVERY_LEASE_MS } from "../runtime/crash-recovery.js";
import { isTaskSessionName } from "../runtime/session-pool.js";
import { dbHasServingTaskForSession } from "../tasks/task-db.js";

const log = logger.child("ephemeral");

/** How often to check for expiring sessions (ms) */
const CHECK_INTERVAL_MS = 60_000; // 1 minute

/** How far ahead to look for sessions to warn (ms) */
const WARN_AHEAD_MS = 10 * 60_000; // 10 minutes

/** How often to run the daily-metrics rollup (ms) */
const ROLLUP_INTERVAL_MS = 60 * 60_000; // 1 hour

/** How often to run the full TTL prune (ms). Daily; rollup has run many times by then. */
const PRUNE_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Delay the first TTL prune until the crash-recovery boot lease has been
 * renewed at least once, so a large first prune never competes with boot
 * recovery for the write lock. Derived from `DEFAULT_CRASH_RECOVERY_LEASE_MS`
 * so it always stays above the lease (lease + 30s).
 */
export const PRUNE_BOOT_DELAY_MS = DEFAULT_CRASH_RECOVERY_LEASE_MS + 30_000;

export interface StartEphemeralRunnerOptions {
  /** Override the post-boot delay before the first TTL prune. */
  pruneBootDelayMs?: number;
}

/** Track which sessions we already warned */
const warned = new Set<string>();

let intervalTimer: ReturnType<typeof setInterval> | null = null;
let rollupTimer: ReturnType<typeof setInterval> | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;
let pruneBootTimer: ReturnType<typeof setTimeout> | null = null;
let lastRollupAt = 0;
let lastPruneAt = 0;
let running = false;
let pruneInFlight = false;

/**
 * Run a single cleanup cycle:
 * 1. Warn sessions expiring in the next 10 minutes
 * 2. Delete sessions that have expired
 */
async function tick(): Promise<void> {
  try {
    // 1. Warn sessions expiring soon (but not yet expired)
    const expiring = getExpiringSessions(WARN_AHEAD_MS);
    for (const session of expiring) {
      const key = session.sessionKey;
      if (warned.has(key)) continue;

      const sessionName = session.name ?? key;
      const minutesLeft = Math.max(1, Math.round(((session.expiresAt ?? 0) - Date.now()) / 60_000));

      const prompt = `[System] Inform: ⏳ Esta sessão efêmera "${sessionName}" expira em ~${minutesLeft} minutos. Para agir, use os comandos CLI:
- Estender +5h: ravi sessions extend ${sessionName}
- Tornar permanente: ravi sessions keep ${sessionName}
- Excluir agora: ravi sessions delete ${sessionName} --execute
Sem ação = sessão será excluída automaticamente.`;

      try {
        await publishSessionPrompt(sessionName, { prompt });
        warned.add(key);
        log.info("Sent ephemeral warning", { sessionName, minutesLeft });
      } catch (err) {
        log.warn("Failed to send ephemeral warning", { sessionName, error: err });
      }
    }

    // 2. Abort ephemeral task-work sessions whose task is no longer serving.
    // `blocked`/`done`/`failed` are terminal for cleanup (issue #71). Expire
    // the row in the same tick so the reap is idempotent.
    const orphaned = reapOrphanEphemeralTaskSessions();
    if (orphaned > 0) {
      log.info("Reaped orphan ephemeral task-work sessions", { count: orphaned });
    }

    // 3. Abort and delete expired sessions
    const expired = getExpiredSessions();
    for (const session of expired) {
      // Abort SDK subprocess first
      try {
        await nats.emit("ravi.session.abort", {
          sessionKey: session.sessionKey,
          sessionName: session.name,
          source: "ephemeral-runner",
          action: "expire-session",
          reason: "ephemeral_session_expired",
          actor: "system",
        });
      } catch {
        // Ignore abort errors — session may not be active
      }
      warned.delete(session.sessionKey);
    }
    // Bulk-delete all expired ephemeral sessions (catches any stragglers too)
    const deletedCount = dbCleanupExpiredSessions();
    if (deletedCount > 0) {
      log.info("Deleted expired ephemeral sessions", { count: deletedCount });
    }

    // 4. Cleanup old message metadata (>7 days)
    const cleaned = dbCleanupMessageMeta();
    if (cleaned > 0) {
      log.info("Cleaned up old message metadata", { count: cleaned });
    }
  } catch (err) {
    log.error("Ephemeral cleanup tick failed", err);
  }
}

function reapOrphanEphemeralTaskSessions(): number {
  let reaped = 0;
  for (const session of listEphemeralSessionIdentities()) {
    const sessionName = session.name ?? session.sessionKey;
    if (!isTaskSessionName(sessionName)) continue;
    if (dbHasServingTaskForSession(sessionName)) continue;
    nats
      .emit("ravi.session.abort", {
        sessionKey: session.sessionKey,
        sessionName,
        source: "ephemeral-runner",
        action: "orphan-reap",
        reason: "task_terminal_no_serving_task",
        actor: "system",
      })
      .catch(() => {});
    if (expireEphemeralSession(session.sessionKey)) {
      reaped += 1;
    }
  }
  return reaped;
}

function rollupTick(): void {
  const now = Date.now();
  if (now - lastRollupAt < ROLLUP_INTERVAL_MS / 2) return;
  lastRollupAt = now;
  try {
    const result = rollupDailyMetrics();
    if (result.rowsWritten > 0) {
      log.info("Daily metrics rollup", { dayCount: result.dates.length, rowsWritten: result.rowsWritten });
    }
  } catch (err) {
    log.error("Daily metrics rollup failed", err);
  }
}

/**
 * Run TTL prune on stale rows. Safe to run regularly because:
 * - rollup runs hourly (well before any data hits its TTL), so daily_metrics
 *   already preserves aggregates
 * - deletes run in bounded batches and yield between them (no long write lock
 *   and the crash-recovery heartbeat can renew the boot lease)
 * - WAL checkpoint drains the WAL after pruning so the file actually shrinks
 */
async function pruneTick(): Promise<void> {
  if (pruneInFlight) return;
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS / 2) return;
  lastPruneAt = now;
  pruneInFlight = true;
  try {
    const result = await dbPruneStaleRows({ walCheckpoint: true });
    const total =
      result.messageMetadata +
      result.sessionEvents +
      result.sessionTraceBlobs +
      result.auditLog +
      result.costEvents +
      result.expiredSessions;
    if (total > 0) {
      log.info("TTL prune", {
        sessionEvents: result.sessionEvents,
        sessionTraceBlobs: result.sessionTraceBlobs,
        messageMetadata: result.messageMetadata,
        auditLog: result.auditLog,
        costEvents: result.costEvents,
        expiredSessions: result.expiredSessions,
      });
    }
  } catch (err) {
    log.error("TTL prune failed", err);
  } finally {
    pruneInFlight = false;
  }
}

export async function runEphemeralCleanupTick(): Promise<void> {
  await tick();
}

export async function startEphemeralRunner(options: StartEphemeralRunnerOptions = {}): Promise<void> {
  if (running) return;
  running = true;

  log.info("Starting ephemeral session cleanup runner");

  // Run first tick immediately
  await tick();
  // Kick off an initial rollup so a freshly-restarted daemon backfills any
  // missing days from the last shutdown without waiting an hour.
  rollupTick();

  const pruneBootDelayMs = options.pruneBootDelayMs ?? PRUNE_BOOT_DELAY_MS;
  // Do not prune on the boot stack. A large session_events DELETE can occupy
  // this event loop for a long time while boot recovery still needs the write lock.
  pruneBootTimer = setTimeout(() => {
    pruneBootTimer = null;
    void pruneTick();
  }, pruneBootDelayMs);

  // Then run periodically
  intervalTimer = setInterval(tick, CHECK_INTERVAL_MS);
  rollupTimer = setInterval(rollupTick, ROLLUP_INTERVAL_MS);
  pruneTimer = setInterval(() => {
    void pruneTick();
  }, PRUNE_INTERVAL_MS);

  log.info("Ephemeral runner started", {
    checkIntervalMs: CHECK_INTERVAL_MS,
    rollupIntervalMs: ROLLUP_INTERVAL_MS,
    pruneIntervalMs: PRUNE_INTERVAL_MS,
    pruneBootDelayMs,
  });
}

export async function stopEphemeralRunner(): Promise<void> {
  if (!running) return;
  running = false;

  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
  if (rollupTimer) {
    clearInterval(rollupTimer);
    rollupTimer = null;
  }
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
  if (pruneBootTimer) {
    clearTimeout(pruneBootTimer);
    pruneBootTimer = null;
  }

  lastPruneAt = 0;
  pruneInFlight = false;
  warned.clear();
  log.info("Ephemeral runner stopped");
}
