/**
 * Distributed Leader Election via NATS JetStream KV
 *
 * Uses NATS KV store as a distributed lock for daemon coordination.
 * Only one daemon per role runs the associated work (e.g. heartbeat, cron runners).
 *
 * How it works:
 *   1. Daemon tries to `create` a KV key with its own ID (atomic — fails if key exists)
 *   2. Success → this daemon is leader, starts runners
 *   3. Failure → another daemon is leader, skips runners and watches for vacancy
 *   4. Leader renews TTL periodically (keepalive)
 *   5. If leader dies, KV entry expires → another daemon wins `create` and takes over
 *
 * TTL is configured via the KV bucket's max_age. Key is recreated on each renewal
 * using `put` (update — doesn't fail if already exists, just resets TTL implicitly
 * by updating the value). The TTL is set at the bucket level.
 */

import { StringCodec, type KV } from "nats";
import { getNats } from "../nats.js";
import { logger } from "../utils/logger.js";

const log = logger.child("leader");
const sc = StringCodec();

/** KV bucket name for all leader elections */
const LEADER_BUCKET = "ravi-leader";

/** How long a leader lease lasts (seconds). If not renewed, another daemon takes over. */
const LEASE_TTL_S = 30;

/** How often the leader renews its lease. Must be < LEASE_TTL_S. */
const RENEWAL_INTERVAL_MS = 10_000; // 10s

let kv: KV | null = null;
let renewalTimer: ReturnType<typeof setInterval> | null = null;

/** Unique ID for this daemon instance */
export const daemonId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Ensure the NATS KV bucket for leader elections exists.
 * Called once during daemon startup.
 */
async function ensureLeaderBucket(): Promise<KV> {
  if (kv) return kv;

  const nc = getNats();
  const js = nc.jetstream();

  try {
    // Try to bind to existing bucket
    kv = await js.views.kv(LEADER_BUCKET, {
      ttl: LEASE_TTL_S * 1000, // ms
    });
  } catch {
    // Create bucket with TTL
    kv = await js.views.kv(LEADER_BUCKET, {
      ttl: LEASE_TTL_S * 1000,
      history: 1,
    });
  }

  return kv;
}

/** JetStream "wrong last sequence": `create` found a value under the key, so another daemon holds the lease. */
const LEASE_HELD_ERR_CODE = 10071;

/** How often the same store failure is logged again at error level while it persists. */
const STORE_FAILURE_RELOG_MS = 5 * 60_000;

const lastStoreFailure = new Map<string, { description: string; at: number }>();

function isLeaseHeld(error: unknown): boolean {
  return (error as { api_error?: { err_code?: unknown } } | null)?.api_error?.err_code === LEASE_HELD_ERR_CODE;
}

function describeStoreFailure(error: unknown): string {
  const api = (error as { api_error?: { err_code?: unknown; description?: unknown } } | null)?.api_error;
  if (api && typeof api.description === "string") return `err_code=${String(api.err_code)} ${api.description}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * A lease write the store did not confirm is not a lease someone else holds. When JetStream cannot write the
 * leader stream (13/12: a full disk left KV_ravi-leader answering every write with err_code 10077), no daemon
 * could take the lease and every leader-only runner (cron, heartbeat, jobs, local watch) stayed stopped, while
 * the log said "Leadership already held, currentLeader=unknown". This line says only what this daemon knows:
 * it did not get the lease, why, and that it stays standby and retries. Whether another daemon leads is not
 * known here (a timeout can lose only the ack), so the line does not claim it either way.
 *
 * The reason travels as the error's message: the error-level log projection keeps the error chain and drops
 * other fields, so a `cause` field next to `error` would be overwritten by the generic diagnostic.
 */
function reportStoreFailure(role: string, error: unknown): void {
  const description = describeStoreFailure(error);
  const now = Date.now();
  const previous = lastStoreFailure.get(role);
  if (previous && previous.description === description && now - previous.at < STORE_FAILURE_RELOG_MS) {
    log.debug(`Leader store still does not confirm the ${role} lease write`, { role, daemonId, reason: description });
    return;
  }
  lastStoreFailure.set(role, { description, at: now });
  log.error(
    `Daemon ${daemonId} did not take the ${role} lease: the leader store did not confirm the write. ` +
      "It stays standby and retries; leader-only runners do not start on this daemon",
    { error: new Error(`Lease write not confirmed: ${description}`, { cause: error }) },
  );
}

/**
 * Try to acquire leadership for a role.
 *
 * Returns true if this daemon is now leader.
 * Returns false if another daemon already holds the lease, or if the store did not confirm the lease
 * write (reported at error level with the store's reason; this daemon stays standby).
 */
export async function tryAcquireLeadership(role: string): Promise<boolean> {
  const store = await ensureLeaderBucket();

  try {
    // `create` is atomic — succeeds only if key doesn't exist
    await store.create(role, sc.encode(daemonId));
    lastStoreFailure.delete(role);
    log.info("Acquired leadership", { role, daemonId });
    return true;
  } catch (error) {
    if (!isLeaseHeld(error)) {
      reportStoreFailure(role, error);
      return false;
    }
    lastStoreFailure.delete(role);
    const entry = await store.get(role).catch(() => null);
    const currentLeader = entry ? sc.decode(entry.value) : "unknown";
    log.info("Leadership already held", { role, currentLeader, daemonId });
    return false;
  }
}

/**
 * Start renewing leadership for a role every RENEWAL_INTERVAL_MS.
 * Call this after successfully acquiring leadership.
 *
 * The renewal uses `put` to update the key (resets TTL on the value revision).
 * If renewal fails, logs a warning but keeps trying.
 */
export function startLeadershipRenewal(role: string): void {
  if (renewalTimer) return;

  renewalTimer = setInterval(async () => {
    try {
      const store = await ensureLeaderBucket();
      await store.put(role, sc.encode(daemonId));
      log.debug("Leadership renewed", { role, daemonId });
    } catch (err) {
      log.warn("Failed to renew leadership", { role, daemonId, error: err });
    }
  }, RENEWAL_INTERVAL_MS);

  log.debug("Leadership renewal started", { role, intervalMs: RENEWAL_INTERVAL_MS });
}

/**
 * One vacancy check: if the role's key is missing, try to take it. Returns true when this daemon became
 * leader (renewal started and `onVacancy` ran). Lost races and store failures return false; the caller polls again.
 */
export async function pollLeadershipVacancyOnce(role: string, onVacancy: () => Promise<void>): Promise<boolean> {
  const store = await ensureLeaderBucket();
  // no-cause: a failed read counts as a missing key; the atomic create below decides and reports its own failure.
  const entry = await store.get(role).catch(() => null);
  // A key present means some daemon holds the lease; keep polling in case it dies.
  if (entry) return false;
  // Key is gone — leader's TTL expired (or leader cleanly released it). While a store failure for this role is
  // already reported, do not repeat this line every poll.
  if (lastStoreFailure.has(role)) log.debug("Leadership vacancy detected (key missing), attempting takeover", { role });
  else log.info("Leadership vacancy detected (key missing), attempting takeover", { role });
  if (!(await tryAcquireLeadership(role))) return false;
  startLeadershipRenewal(role);
  await onVacancy();
  return true;
}

/**
 * Watch for leadership vacancy on a role by polling.
 *
 * NATS KV TTL expiry does NOT emit DEL/PURGE events — the key simply disappears.
 * Polling with kv.get() is the only reliable way to detect expired leases.
 *
 * Poll interval is set to RENEWAL_INTERVAL_MS so we detect vacancies within
 * one renewal cycle (≤ 10s after the leader's lease expires).
 */
export async function watchForLeadershipVacancy(role: string, onVacancy: () => Promise<void>): Promise<void> {
  log.info("Polling for leadership vacancy", { role, pollIntervalMs: RENEWAL_INTERVAL_MS });

  (async () => {
    while (true) {
      await new Promise((r) => setTimeout(r, RENEWAL_INTERVAL_MS));

      try {
        if (await pollLeadershipVacancyOnce(role, onVacancy)) return; // Done polling — we're now leader
      } catch (err) {
        log.warn("Leadership poll error, will retry", { role, error: err });
      }
    }
  })();
}

/**
 * Release leadership and stop renewal timer.
 * Called during graceful shutdown.
 */
export async function releaseLeadership(role: string): Promise<void> {
  if (renewalTimer) {
    clearInterval(renewalTimer);
    renewalTimer = null;
  }

  try {
    const store = await ensureLeaderBucket();
    await store.delete(role);
    log.info("Leadership released", { role, daemonId });
  } catch (err) {
    log.warn("Failed to release leadership", { role, error: err });
    throw err;
  }
}
