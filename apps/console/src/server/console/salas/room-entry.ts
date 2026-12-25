// One registry per trusted media host. The host owns the durable runner reservation.
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { roomEnter, roomRun, roomPickup, type roomConduct, type roomAdmission } from "@/shared/salas/contract";
import type { SalasCaller } from "./context";

export type RoomScope = Readonly<Omit<SalasCaller, "surface"> & { runId: string | null }>;
export type RoomDecision = RoomScope & Readonly<{ requestedByUserId: string; releaseId: string; expiresAt: number }>;
export type RoomAdmission = Readonly<z.infer<typeof roomAdmission>>;
export type RoomCommand = z.infer<typeof roomConduct>;
type Run = { requestId: string; roomId: string; close(): Promise<void>; closed: Promise<void> };
export type RoomEntryHost = { start(scope: RoomScope): Promise<Run> };
export type RoomCheck = (scope: RoomScope) => Promise<RoomDecision | null> | RoomDecision | null;
type Options = { host?: RoomEntryHost; now?: () => number };
export type MediaConnection = {
  // Per-connection handles, never a lookup by a reusable participant name.
  // An external transport must enforce the last confirmed absolute deadline on its own.
  renewUntil(until: number): Promise<void>;
  disconnect(): Promise<void>;
  left: Promise<void>;
};
type Viewer = SalasCaller | null;
type Pending = Readonly<{ seat: RoomAdmission; check: RoomCheck; releaseId: string }>;
type Active = {
  run: Run;
  runId: string;
  owner: RoomScope;
  ownerCheck: RoomCheck;
  ownerUntil: number;
  stopOwnerWatch(): void;
  participants: Map<string, string>;
  connections: Map<string, () => void>;
  pending: Map<string, Pending>;
  commands: Map<string, { command: RoomCommand["command"]; result: Promise<void> }>;
};

export class RoomEntryError extends Error {}

function denied(): never {
  throw new RoomEntryError("not_found");
}

function scopeOf(caller: Viewer, requestId: string, runId: string | null): RoomScope {
  if (!caller || caller.surface !== "page") denied();
  const { organizationId, projectId, pageSiteId, pagesSessionId, userId } = caller;
  if (![organizationId, projectId, pageSiteId, pagesSessionId, userId].every(v => v?.trim())) denied();
  return Object.freeze({ organizationId, projectId, pageSiteId, pagesSessionId, userId, requestId, runId });
}

function seatKey(scope: RoomScope) {
  return JSON.stringify([scope.userId, scope.pagesSessionId]);
}

export function createRoomEntry({ host, now = Date.now }: Options) {
  const opening = new Map<string, Promise<Active>>();
  // A retired runner cannot restart from the same link, including on uncertain shutdown.
  const rooms = new Map<string, Active | null>();

  async function checked(scope: RoomScope, check: RoomCheck) {
    const grant = await check(scope);
    if (!grant || !grant.releaseId?.trim() || !grant.requestedByUserId?.trim() ||
        !Number.isSafeInteger(grant.expiresAt) ||
        grant.expiresAt <= now() || grant.organizationId !== scope.organizationId ||
        grant.projectId !== scope.projectId || grant.pageSiteId !== scope.pageSiteId ||
        grant.requestId !== scope.requestId || grant.runId !== scope.runId ||
        grant.userId !== scope.userId || grant.pagesSessionId !== scope.pagesSessionId) denied();
    return grant;
  }

  function live(scope: RoomScope): Active {
    const room = rooms.get(scope.requestId);
    if (!room || room.runId !== scope.runId || room.run.roomId !== scope.runId ||
        room.run.requestId !== scope.requestId || room.owner.organizationId !== scope.organizationId ||
        room.owner.projectId !== scope.projectId || room.owner.pageSiteId !== scope.pageSiteId) denied();
    if (now() >= room.ownerUntil) {
      withdraw(room);
      denied();
    }
    return room;
  }

  function retire(room: Active) {
    rooms.set(room.owner.requestId, null);
    room.stopOwnerWatch();
    for (const disconnect of room.connections.values()) disconnect();
    room.connections.clear();
    room.pending.clear();
  }

  function withdraw(room: Active) {
    if (rooms.get(room.owner.requestId) !== room) return;
    retire(room);
    void Promise.resolve().then(() => room.run.close()).catch(() => {
      // no-cause: retirement is final even if control is lost. Media enforces its own deadline.
    });
  }

  async function authorizedOwner(room: Active) {
    try {
      const grant = await checked(room.owner, room.ownerCheck);
      if (live(room.owner) !== room || grant.requestedByUserId !== room.owner.userId) denied();
      return grant;
    } catch (cause) {
      withdraw(room);
      throw new RoomEntryError("not_found", { cause });
    }
  }

  // This lease belongs to the opening session, independent of any media connection.
  function watchOwner(room: Active) {
    const remaining = room.ownerUntil - now();
    if (remaining <= 0) return withdraw(room);
    const deadline = setTimeout(() => withdraw(room), remaining);
    const timer = setTimeout(async () => {
      try {
        const grant = await authorizedOwner(room);
        if (rooms.get(room.owner.requestId) !== room) return;
        clearTimeout(deadline);
        room.ownerUntil = grant.expiresAt;
        watchOwner(room);
      } catch {
        // no-cause: failed or late authorization retires this run.
        withdraw(room);
      }
    }, Math.min(3000, remaining));
    deadline.unref();
    timer.unref();
    room.stopOwnerWatch = () => { clearTimeout(timer); clearTimeout(deadline); };
  }

  async function admission(room: Active, scope: RoomScope, check: RoomCheck) {
    const [grant, owner] = await Promise.all([checked(scope, check), authorizedOwner(room)]);
    const expiresAt = Math.min(grant.expiresAt, owner.expiresAt);
    if (expiresAt <= now() || live(scope) !== room) denied();
    return { ...grant, expiresAt };
  }

  async function launch(scope: RoomScope, check: RoomCheck, ownerCheck: RoomCheck): Promise<Active> {
    const id = scope.requestId;
    try {
      if (!host) denied();
      const run = await host.start(scope);
      if (run.requestId !== id) denied();
      const opened = Object.freeze({ ...scope, runId: run.roomId });
      const active: Active = {
        run, runId: run.roomId, owner: opened, ownerCheck, ownerUntil: 0, stopOwnerWatch() {},
        connections: new Map(), participants: new Map(), pending: new Map(), commands: new Map(),
      };
      void run.closed.then(() => retire(active), () => retire(active));
      try {
        if (!roomRun.safeParse({ requestId: id, runId: run.roomId }).success ||
            (await checked(scope, check)).requestedByUserId !== scope.userId) denied();
        const grant = await checked(opened, check);
        if (grant.requestedByUserId !== scope.userId || rooms.has(id)) denied();
        active.ownerUntil = grant.expiresAt;
      } catch (error) {
        await run.close();
        throw error;
      }
      rooms.set(id, active);
      watchOwner(active);
      return active;
    } catch (cause) {
      rooms.set(id, null);
      throw new RoomEntryError("not_found", { cause });
    }
  }

  async function enter(viewer: Viewer, input: unknown, check: RoomCheck, ownerCheck = check): Promise<RoomAdmission> {
    const parsed = roomEnter.safeParse(input);
    if (!parsed.success) throw new RoomEntryError("payload_invalid");
    const { requestId } = parsed.data;
    const first = scopeOf(viewer, requestId, null);
    let active = rooms.get(requestId);
    if (active === undefined) {
      if ((await checked(first, check)).requestedByUserId !== first.userId) denied();
      // Another call may have started, completed or retired the room during the check.
      active = rooms.get(requestId);
      if (active === undefined) {
        let start = opening.get(requestId);
        if (!start) {
          start = launch(first, check, ownerCheck).finally(() => opening.delete(requestId));
          opening.set(requestId, start);
        }
        active = await start;
      }
    }
    if (!active) denied();
    const scope = Object.freeze({ ...first, runId: active.runId });
    const key = seatKey(scope);
    if (live(scope) !== active) denied();
    const before = active.pending.get(key);
    let grant = await admission(active, scope, check);
    const room = live(scope);
    const observed = room.pending.get(key);
    // A concurrent release may have replaced the reservation while access was loading.
    if (observed && observed !== before && observed.releaseId !== grant.releaseId) {
      grant = await admission(room, scope, check);
      if (live(scope) !== room || room.pending.get(key) !== observed) denied();
    }
    if (grant.requestedByUserId !== room.owner.userId) denied();
    const time = now();
    for (const [key, item] of room.pending) {
      if (item.seat.expiresAt <= time) room.pending.delete(key);
    }
    if (room.connections.has(key)) denied();
    const previous = room.pending.get(key);
    const retry = previous?.releaseId === grant.releaseId ? previous.seat : undefined;
    if (retry && retry.expiresAt <= grant.expiresAt) return retry;
    const participantId = room.participants.get(key) ?? randomUUID();
    room.participants.set(key, participantId);
    const seat: RoomAdmission = Object.freeze({
      runId: room.runId, participantId,
      admissionId: retry?.admissionId ?? randomUUID(),
      role: room.owner.userId === scope.userId ? "host" : "member",
      expiresAt: Math.min(time + 30_000, grant.expiresAt),
    });
    room.pending.set(key, { seat, check, releaseId: grant.releaseId });
    return seat;
  }

  function current(caller: Viewer, input: unknown) {
    const parsed = roomRun.safeParse(input);
    if (!parsed.success) throw new RoomEntryError("payload_invalid");
    return scopeOf(caller, parsed.data.requestId, parsed.data.runId);
  }

  // The media host must also enforce expiry locally on loss of the Console.
  function watch(room: Active, scope: RoomScope, pending: Pending, media: MediaConnection) {
    const { check, releaseId, seat } = pending;
    const key = seatKey(scope);
    let ended = false;
    let timer: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout>;
    function stop() {
      ended = true;
      clearTimeout(timer);
      clearTimeout(deadline);
    }
    function revoke() {
      if (ended) return;
      stop();
      void Promise.resolve().then(() => media.disconnect()).catch(() => {
        // no-cause: lost per-connection control requires retiring the entire execution.
        withdraw(room);
      });
    }
    function schedule(until: number) {
      const remaining = until - now();
      if (remaining <= 0) return revoke();
      deadline = setTimeout(revoke, remaining);
      timer = setTimeout(async () => {
        if (ended) return;
        try {
          const grant = await admission(room, scope, check);
          if (ended) return;
          if (now() >= until || live(scope) !== room || grant.releaseId !== releaseId ||
              room.owner.userId !== grant.requestedByUserId) return revoke();
          await media.renewUntil(grant.expiresAt);
          if (ended) return;
          if (now() >= until || live(scope) !== room) return revoke();
          clearTimeout(deadline);
          schedule(grant.expiresAt);
        } catch {
          // no-cause: every missing renewal, including a failed check, withdraws this connection.
          revoke();
        }
      }, Math.min(3000, remaining));
    }
    room.connections.set(key, revoke);
    schedule(seat.expiresAt);
    void media.left.then(() => {
      stop();
      if (room.connections.get(key) === revoke) room.connections.delete(key);
    }, revoke);
  }

  // Host only. The caller is independently authenticated at the media boundary.
  async function take(caller: Viewer, input: unknown, media: MediaConnection) {
    const parsed = roomPickup.safeParse(input);
    if (!parsed.success) throw new RoomEntryError("payload_invalid");
    const { requestId, runId, admissionId } = parsed.data;
    const scope = scopeOf(caller, requestId, runId);
    const room = live(scope);
    const key = seatKey(scope);
    const pending = room.pending.get(key);
    // A delayed connection must never consume or discard a newer reservation.
    if (!pending || pending.seat.admissionId !== admissionId || typeof media.renewUntil !== "function") denied();
    const { seat, check } = pending;
    try {
      const grant = await admission(room, scope, check);
      if (live(scope) !== room || grant.requestedByUserId !== room.owner.userId ||
          grant.releaseId !== pending.releaseId || room.pending.get(key) !== pending || room.connections.has(key) ||
          seat.expiresAt <= now() || seat.expiresAt > grant.expiresAt) denied();
      watch(room, scope, pending, media);
      return seat;
    } finally {
      if (room.pending.get(key) === pending) room.pending.delete(key);
    }
  }

  async function conduct<T>(caller: Viewer, input: unknown, check: RoomCheck, command: (runId: string) => T) {
    const scope = current(caller, input);
    const room = live(scope);
    if (scope.userId !== room.owner.userId) denied();
    const grant = await admission(room, scope, check);
    if (live(scope) !== room || grant.requestedByUserId !== scope.userId) denied();
    const result = await command(room.runId);
    if (live(scope) !== room || (await admission(room, scope, check)).requestedByUserId !== scope.userId ||
        live(scope) !== room) denied();
    return result;
  }

  async function issue(caller: Viewer, input: RoomCommand, check: RoomCheck, send: (input: RoomCommand) => Promise<void>) {
    const { requestId, runId, commandId, command } = input;
    return conduct(caller, { requestId, runId }, check, async () => {
      const room = live(scopeOf(caller, requestId, runId));
      const previous = room.commands.get(commandId);
      if (previous) {
        if (previous.command !== command) throw new RoomEntryError("idempotency_conflict");
        return previous.result;
      }
      if (room.commands.size >= 4096) throw new RoomEntryError("limit_exceeded");
      const result = (async () => send(input))();
      room.commands.set(commandId, { command, result });
      return result;
    });
  }

  async function end(caller: Viewer, input: unknown, check: RoomCheck) {
    const scope = current(caller, input);
    const room = live(scope);
    if (scope.userId !== room.owner.userId) denied();
    const grant = await admission(room, scope, check);
    if (live(scope) !== room || grant.requestedByUserId !== scope.userId) denied();
    retire(room);
    try {
      await room.run.close();
      await room.run.closed;
    } catch (cause) {
      throw new RoomEntryError("close_unconfirmed", { cause });
    }
  }

  return { enter, take, conduct, issue, end };
}
