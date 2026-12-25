// Console side of the remote room registry: `salasRooms` for connector exec when the registry lives on the room host.
// - Every check handed to the host travels as the sealed reference attached by `roomAccess`; a check without one is
//   refused here, so the host can never be asked to trust a decision the Console did not make.
// - Opening a request reserves its single execution durably here first (owner only, capacity budget); the host is
//   then told the reserved run id and never invents one. A request whose run is over never opens again.
import type { KeyObject } from "node:crypto";
import { RoomEntryError, type RoomCheck, type RoomCommand, type createRoomEntry } from "@/server/console/salas/room-entry";
import type { SalasCaller } from "@/server/console/salas/context";
import { roomEnter, roomRun } from "@/shared/salas/contract";
import { ORDER_HEADER, ROOM_HOST_ERRORS, roomHostEnabledFor, signOrder } from "./protocol";
import * as durable from "./reservations";

type Entries = ReturnType<typeof createRoomEntry>;
type Reservations = Pick<typeof durable, "reservationFor" | "reserveRun">;

export function remoteSalasRooms(options: {
  url: string; orderKey: KeyObject; host: string; capacity: number;
  fetch?: typeof fetch; timeoutMs?: number; reservations?: Reservations;
}) {
  const base = new URL(options.url);
  if (base.protocol !== "https:") throw new Error("salas room host must be https");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const reservations = options.reservations ?? durable;

  async function call(path: string, payload: unknown): Promise<unknown> {
    const body = JSON.stringify(payload);
    let response: Response;
    try {
      response = await doFetch(new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base.origin), {
        method: "POST",
        headers: { "content-type": "application/json", [ORDER_HEADER]: signOrder(options.orderKey, "console", "room-host", path, body) },
        body, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new RoomEntryError("unavailable", { cause });
    }
    const result = (await response.json().catch(() => null)) as { ok?: boolean; output?: unknown; error?: unknown } | null;
    if (response.ok && result?.ok === true) return result.output;
    const named = typeof result?.error === "string" && ROOM_HOST_ERRORS.has(result.error) ? result.error : "unavailable";
    throw new RoomEntryError(named);
  }

  const refOf = (check: RoomCheck): string => {
    const ref = (check as RoomCheck & { ref?: string }).ref;
    if (typeof ref !== "string") throw new RoomEntryError("unavailable");
    return ref;
  };

  async function runFor(viewer: SalasCaller, requestId: string, ownerCheck: RoomCheck) {
    const existing = await reservations.reservationFor(requestId);
    if (existing) {
      if (existing.host !== options.host || (existing.status !== "starting" && existing.status !== "live")) {
        throw new RoomEntryError("not_found");
      }
      return { runId: existing.runId, start: false };
    }
    // Only the person who asked for the room opens it, decided now by the real #202 check.
    const { organizationId, projectId, pageSiteId, pagesSessionId, userId } = viewer;
    const grant = await ownerCheck({ organizationId, projectId, pageSiteId, pagesSessionId, userId, requestId, runId: null });
    if (!grant || grant.requestedByUserId !== userId) throw new RoomEntryError("not_found");
    const reserved = await reservations.reserveRun({ requestId, organizationId, projectId, pageSiteId },
      options.host, options.capacity);
    if (reserved.kind === "full") throw new RoomEntryError("limit_exceeded");
    if (reserved.reservation.host !== options.host ||
        (reserved.reservation.status !== "starting" && reserved.reservation.status !== "live")) {
      throw new RoomEntryError("not_found");
    }
    return { runId: reserved.reservation.runId, start: reserved.kind === "new" };
  }

  const entries = {
    async enter(viewer: SalasCaller | null, input: unknown, check: RoomCheck, ownerCheck = check) {
      const parsed = roomEnter.safeParse(input);
      if (!viewer || !parsed.success) throw new RoomEntryError("not_found");
      const run = await runFor(viewer, parsed.data.requestId, ownerCheck);
      return call("/v1/enter", { caller: viewer, input: parsed.data, run, check: refOf(check), owner: refOf(ownerCheck) });
    },
    async issue(viewer: SalasCaller | null, input: RoomCommand, check: RoomCheck) {
      const result = await call("/v1/issue", { caller: viewer, input, check: refOf(check) }) as { runId?: unknown; accepted?: unknown };
      if (result?.runId !== input.runId || result.accepted !== true) throw new RoomEntryError("unavailable");
    },
    async end(viewer: SalasCaller | null, input: unknown, check: RoomCheck) {
      const run = roomRun.parse(input);
      const result = await call("/v1/end", { caller: viewer, input: run, check: refOf(check) }) as { runId?: unknown; closed?: unknown };
      // Success only with the host's terminal confirmation for this run.
      if (result?.runId !== run.runId || result.closed !== true) throw new RoomEntryError("close_unconfirmed");
    },
    async take() {
      throw new RoomEntryError("unavailable");
    },
    async conduct() {
      throw new RoomEntryError("unavailable");
    },
  } as unknown as Entries;

  return {
    entries,
    // The host sends conduct commands to its own worker inside `/v1/issue`.
    async send() {},
    // The host re-runs the check it stored with the pending admission before seating.
    async seat(viewer: SalasCaller, input: unknown) {
      return call("/v1/seat", { caller: viewer, input });
    },
  };
}

/** `salasRooms` for this Pages host, or null when the room host is not configured or this site is not enabled. */
export function remoteSalasRoomsFor(host: string, env: NodeJS.ProcessEnv = process.env) {
  const config = roomHostEnabledFor(host, env);
  if (!config) return null;
  try {
    return { ...remoteSalasRooms({ url: config.url, orderKey: config.orderKey, host: config.host, capacity: config.capacity }),
      mediaUrl: config.mediaUrl };
  } catch {
    return null;
  }
}
