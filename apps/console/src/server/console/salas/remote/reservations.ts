// Durable, one-time reservation of the execution of a Salas request opened from a Page (SPEC "Room entry":
// "atomic, durable one-time reservation across workers and restarts, set a capacity budget and refuse new starts on
// exhaustion"). The Console reserves before the room host starts anything; the host only reports what happened.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/server/db";

export type ReservationStatus = "starting" | "live" | "uncertain" | "ended" | "failed";
export const ACTIVE: ReservationStatus[] = ["starting", "live", "uncertain"];
const TRANSITIONS: Record<ReservationStatus, ReservationStatus[]> = {
  starting: ["live", "uncertain", "ended", "failed"],
  live: ["uncertain", "ended"],
  uncertain: ["ended", "failed"],
  ended: [],
  failed: [],
};

export type Reservation = { requestId: string; runId: string; host: string; status: ReservationStatus };
type Scope = { requestId: string; organizationId: string; projectId: string; pageSiteId: string };
const t = schema.salasPageRoomReservations;

/**
 * The request's execution: a new one when there was none and the host has capacity, the existing one otherwise.
 * Serialized per host, so concurrent Console instances never over-commit capacity or reserve twice.
 */
export async function reserveRun(scope: Scope, host: string, capacity: number):
  Promise<{ kind: "new" | "existing"; reservation: Reservation } | { kind: "full" }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`salas-host:${host}`}::text))`);
    const [existing] = await tx.select().from(t).where(eq(t.requestId, scope.requestId)).limit(1);
    if (existing) return { kind: "existing" as const, reservation: shape(existing) };
    const [counted] = await tx.select({ n: sql<number>`count(*)::int` }).from(t)
      .where(and(eq(t.host, host), inArray(t.status, ACTIVE)));
    if ((counted?.n ?? 0) >= capacity) return { kind: "full" as const };
    const [row] = await tx.insert(t).values({ ...scope, runId: randomUUID(), host, status: "starting" }).returning();
    return { kind: "new" as const, reservation: shape(row!) };
  });
}

export async function reservationFor(requestId: string): Promise<Reservation | null> {
  const [row] = await db.select().from(t).where(eq(t.requestId, requestId)).limit(1);
  return row ? shape(row) : null;
}

/** A host reports its own run. Terminal states never change; anything else out of order is refused. */
export async function reportRun(host: string, runId: string, status: ReservationStatus): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(t).where(eq(t.runId, runId)).for("update").limit(1);
    if (!row || row.host !== host) return false;
    const current = row.status as ReservationStatus;
    if (current === status) return true;
    if (!TRANSITIONS[current].includes(status)) return false;
    await tx.update(t).set({ status, updatedAt: new Date(),
      endedAt: status === "ended" || status === "failed" ? new Date() : row.endedAt }).where(eq(t.runId, runId));
    return true;
  });
}

/** The host proved it holds no media room and no worker: every active run of that host is over. */
export async function reconcileHost(host: string): Promise<number> {
  const rows = await db.update(t).set({ status: "ended", updatedAt: new Date(), endedAt: new Date() })
    .where(and(eq(t.host, host), inArray(t.status, ACTIVE))).returning({ runId: t.runId });
  return rows.length;
}

function shape(row: typeof t.$inferSelect): Reservation {
  return { requestId: row.requestId, runId: row.runId, host: row.host, status: row.status as ReservationStatus };
}
