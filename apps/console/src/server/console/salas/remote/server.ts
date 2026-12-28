// Room host side: the live #202 registry (`bindRooms`) with every check answered by the Console.
// Holds only the Console's public order key and its own private identity key. No database, no Pages cookie,
// no Pages session key, no Console-wide token.
//
// Runs: the Console reserves each run durably before ordering a start (`run.start`); the host never invents one and
// reports every transition (`live`, `ended`, `failed`, `uncertain`). A run whose retirement is uncertain stays
// counted until the host proves its media room is gone. At startup the host proves it holds no run room and asks the
// Console to close every run it had; until then it starts nothing.
import type { KeyObject } from "node:crypto";
import { roomConduct, roomEnter, roomPickup, roomRun } from "@/shared/salas/contract";
import { RoomEntryError, type RoomCheck, type RoomDecision, type RoomScope } from "@/server/console/salas/room-entry";
import { bindRooms, type Channel } from "@/server/console/salas/hosted/binding";
import { workers, type Reserve } from "@/server/console/salas/hosted/channel";
import { ORDER_HEADER, replayGuard, salasCaller, signOrder, verifyOrder } from "./protocol";

export const CHECK_PATH = "/api/internal/salas/rooms/check";
export const REPORT_PATH = "/api/internal/salas/rooms/report";
export const RECONCILE_PATH = "/api/internal/salas/rooms/reconcile";
/** The #202 lease: a decision is never valid longer than this after the host asked for it. */
export const CHECK_LEASE_MS = 7000;
const FIELDS = ["organizationId", "projectId", "pageSiteId", "pagesSessionId", "userId", "requestId",
  "releaseId", "requestedByUserId"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A well-formed decision, or null. `createRoomEntry` then checks every field against the scope it asked about. */
export function decisionFrom(json: unknown): RoomDecision | null {
  const decision = (json as { decision?: Record<string, unknown> | null } | null)?.decision;
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return null;
  if (!FIELDS.every((field) => typeof decision[field] === "string")) return null;
  if (!(decision.runId === null || typeof decision.runId === "string")) return null;
  if (!Number.isSafeInteger(decision.expiresAt)) return null;
  return decision as unknown as RoomDecision;
}

/** Caps a decision at `sentAt + 7 s` and drops it if it is already over on arrival. */
export function leasedDecision(decision: RoomDecision | null, sentAt: number, now: number): RoomDecision | null {
  if (!decision) return null;
  const expiresAt = Math.min(decision.expiresAt, sentAt + CHECK_LEASE_MS);
  return expiresAt > now ? { ...decision, expiresAt } : null;
}

const opaque = (ref: unknown) => {
  if (typeof ref !== "string" || ref.length > 4096) throw new RoomEntryError("not_found");
  return ref;
};

type Media = { runRooms(names?: string[]): Promise<string[]>; remove(name: string): Promise<boolean> };
type RunStatus = "live" | "ended" | "failed" | "uncertain";

export function roomHost(options: {
  consoleUrl: string; orderPublicKey: KeyObject; identityKey: KeyObject; media: Media;
  reserve: (roomIdFor: (requestId: string) => string | undefined) => Reserve;
  fetch?: typeof fetch; now?: () => number; retryMs?: number;
}) {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? 5000;
  const starting = new Map<string, string>(); // requestId -> run id the Console just reserved
  const pool = workers(options.reserve((requestId) => starting.get(requestId)));
  const live = new Set<string>();
  const uncertain = new Set<string>();
  // Runs whose process start was attempted. A start order that ends without one provably started nothing.
  const launched = new Set<string>();
  // Cleanups after a failed process start, awaited by shutdown.
  const cleanups = new Set<Promise<void>>();
  let ready = false, stopping = false;

  async function toConsole(path: string, payload: object) {
    const body = JSON.stringify(payload);
    return doFetch(new URL(path, options.consoleUrl), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json",
        [ORDER_HEADER]: signOrder(options.identityKey, "room-host", "console", path, body) },
      body,
    });
  }

  async function report(runId: string, status: RunStatus) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        if ((await toConsole(REPORT_PATH, { runId, status })).ok) return true;
      } catch { /* no-cause: retried below; the run stays counted in the Console until reported */ }
      await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 8000)));
    }
    console.error("salas room host could not report a run", { status });
    return false;
  }

  // An uncertain run stays retained and counted until LiveKit lists its room no more.
  async function retire(runId: string) {
    uncertain.add(runId);
    void report(runId, "uncertain");
    while (uncertain.has(runId)) {
      try {
        if (await options.media.remove(runId)) {
          uncertain.delete(runId);
          await report(runId, "ended");
          return;
        }
      } catch { /* no-cause: LiveKit unreachable; keep the run retained and try again */ }
      if (stopping) return;
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }

  const binding = bindRooms(async (scope, left) => {
    const runId = starting.get(scope.requestId);
    if (!runId) throw new RoomEntryError("not_found");
    let channel: Channel;
    launched.add(runId);
    try {
      channel = await pool.start(scope, left);
    } catch (cause) {
      // The process may have created the media room before failing: it stays counted (uncertain, from before the
      // first await, so a shutdown sees it) until the media room is proven gone, and only then is it called failed.
      uncertain.add(runId);
      const cleanup = (async () => {
        try {
          if (await options.media.remove(runId)) {
            uncertain.delete(runId);
            await report(runId, "failed");
            return;
          }
        } catch { /* no-cause: handled by retire */ }
        await retire(runId);
      })();
      cleanups.add(cleanup);
      void cleanup.finally(() => cleanups.delete(cleanup));
      throw cause;
    } finally {
      starting.delete(scope.requestId);
    }
    // `live` is reported only once the registry confirmed the opening (see /v1/enter): the Console admits the
    // opening's second check (runId null) only while the run is still `starting`.
    live.add(channel.roomId);
    channel.closed.then(
      () => { live.delete(channel.roomId); void report(channel.roomId, "ended"); },
      () => { live.delete(channel.roomId); void retire(channel.roomId); },
    );
    return channel;
  });
  const { entries, send } = binding.salasRooms;
  const once = replayGuard();

  // The Console re-runs the check. Each decision is capped at the time this host asked plus the #202 lease.
  function remoteCheck(ref: unknown): RoomCheck {
    const sealed = opaque(ref);
    return async (scope: RoomScope): Promise<RoomDecision | null> => {
      const sentAt = now();
      try {
        const response = await toConsole(CHECK_PATH, { ref: sealed, scope });
        if (!response.ok) return null;
        return leasedDecision(decisionFrom(await response.json()), sentAt, now());
      } catch {
        return null;
      }
    };
  }

  /** Verifies a Console order for `path` and consumes it. */
  function accept(path: string, body: string, header: string | null) {
    const order = verifyOrder(options.orderPublicKey, "console", "room-host", path, body, header);
    return Boolean(order && once(order));
  }

  async function handle(path: string, payload: Record<string, unknown>): Promise<unknown> {
    if (!ready || stopping) throw new Error("unavailable");
    const caller = salasCaller.parse(payload.caller);
    switch (path) {
      case "/v1/enter": {
        const { requestId } = roomEnter.parse(payload.input);
        const run = payload.run as { runId?: unknown; start?: unknown } | undefined;
        if (!run || typeof run.runId !== "string" || !UUID.test(run.runId)) throw new RoomEntryError("not_found");
        if (run.start === true) {
          if (live.has(run.runId) || uncertain.has(run.runId) || starting.has(requestId)) throw new RoomEntryError("not_found");
          starting.set(requestId, run.runId);
        } else if (!live.has(run.runId)) {
          // A run the Console still lists as active but this host no longer holds (restart): never restart it.
          throw new RoomEntryError("not_found");
        }
        try {
          return await entries.enter(caller, payload.input, remoteCheck(payload.check), remoteCheck(payload.owner));
        } finally {
          if (run.start === true) {
            // The registry is done with the opening: its post-start checks passed (room confirmed) or the room is
            // already closing, in which case `ended` was or will be reported and a late `live` is refused.
            if (live.has(run.runId)) void report(run.runId, "live");
            // No process start was attempted: nothing runs and no media room exists. Retire the run (terminal, the
            // request is never reused) and free its capacity.
            else if (!launched.has(run.runId)) void report(run.runId, "failed");
            launched.delete(run.runId);
          }
          if (starting.get(requestId) === run.runId && !live.has(run.runId)) starting.delete(requestId);
        }
      }
      case "/v1/issue": {
        const command = roomConduct.parse(payload.input);
        await entries.issue(caller, command, remoteCheck(payload.check), send);
        return { runId: command.runId, accepted: true };
      }
      case "/v1/end": {
        const run = roomRun.parse(payload.input);
        await entries.end(caller, run, remoteCheck(payload.check));
        return { runId: run.runId, closed: true };
      }
      case "/v1/seat":
        return binding.seat(caller, roomPickup.parse(payload.input));
      default:
        throw new Error("unknown");
    }
  }

  /** Proves no run room survives from a previous process, then lets the Console close what this host had. */
  async function start() {
    for (const room of await options.media.runRooms()) {
      if (!(await options.media.remove(room))) throw new Error("a run room could not be removed");
    }
    if ((await options.media.runRooms()).length) throw new Error("run rooms remain");
    const response = await toConsole(RECONCILE_PATH, {});
    if (!response.ok) throw new Error(`reconcile refused ${response.status}`);
    ready = true;
  }

  async function shutdown() {
    stopping = true;
    let failed = false;
    try {
      await pool.shutdown();
    } catch {
      failed = true;
    }
    // A failed start may still be proving its media room gone; its run stays in `uncertain` until then.
    await Promise.allSettled([...cleanups]);
    for (const runId of [...uncertain, ...live]) {
      try {
        if (await options.media.remove(runId)) {
          uncertain.delete(runId);
          live.delete(runId);
          await report(runId, "ended");
          continue;
        }
      } catch { /* no-cause: stays retained; the next start reconciles */ }
      failed = true;
    }
    if (failed) throw new Error("runs left uncertain");
  }

  return { handle, accept, start, shutdown, state: () => ({ ready, live: [...live], uncertain: [...uncertain] }) };
}
