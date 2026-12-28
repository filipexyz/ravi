// Compiled by the room host against the same #202 modules as the connectors. No Pages auth here: the Console
// verifies the session and sends the verified caller.
// No second room registry, no browser-provided name, role or participant.
import { randomUUID } from "node:crypto";
import { createRoomEntry, type RoomScope, type RoomCommand, type RoomAdmission }
  from "@/server/console/salas/room-entry";
import { roomPickup } from "@/shared/salas/contract";

type Action =
  | { command: "ticket"; connection: string; seat: Pick<RoomAdmission, "participantId" | "runId" | "role" | "expiresAt"> }
  | { command: "disconnect"; connection: string }
  | { command: "renew"; connection: string; until: number }
  | { command: RoomCommand["command"]; commandId: string };

export type Channel = {
  // Bound to a single reserved Resenha worker. The transport must bound every
  // call and terminate the worker if delivery/retirement is indeterminate.
  roomId: string;
  closed: Promise<void>;
  close(): Promise<void>;
  call(action: Action): Promise<unknown>;
};

export function bindRooms(start: (scope: RoomScope, left: (connection: string) => void) => Promise<Channel>) {
  const live = new Map<string, { requestId: string; channel: Channel; seats: Map<string, () => void> }>();
  const entries = createRoomEntry({ host: {
    async start(scope) {
      const seats = new Map<string, () => void>();
      const channel = await start(scope, key => seats.get(key)?.());
      const { roomId, closed } = channel;
      if (live.has(roomId)) {
        await channel.close();
        throw Error("duplicate room");
      }
      const record = {requestId: scope.requestId, channel, seats};
      live.set(roomId, record);
      const stop = () => {
        live.delete(roomId);
        for (const done of seats.values()) done();
      };
      void closed.then(stop, stop);
      return {requestId: scope.requestId, roomId, closed, close: () => channel.close()};
    },
  }});
  function get(runId: string, requestId: string) {
    const run = live.get(runId);
    if (!run || run.requestId !== requestId) throw Error("unavailable");
    return run;
  }
  async function send({runId, requestId, command, commandId}: RoomCommand) {
    await get(runId, requestId).channel.call({command, commandId});
  }
  // The Console verified the Pages session and built `viewer`; only the pending admission is checked here.
  async function seat(viewer: Parameters<typeof entries.take>[0], input: ReturnType<typeof roomPickup.parse>) {
    const {channel, seats} = get(input.runId, input.requestId);
    const connection = randomUUID();
    const left = Promise.withResolvers<void>();
    let stopped = false, attempted = false;
    function released() {
      stopped = true;
      seats.delete(connection);
      left.resolve();
    }
    seats.set(connection, released);
    let draining: Promise<void> | undefined;
    function disconnect() {
      return draining ??= withdraw();
    }
    async function withdraw() {
      if (!seats.has(connection)) return;
      stopped = true;
      await channel.call({command:"disconnect", connection});
      released();
    }
    try {
      const seat = await entries.take(viewer, input, {
        left:left.promise, disconnect,
        async renewUntil(until) {
          if (stopped) throw Error("retired");
          await channel.call({command:"renew", connection, until});
        },
      });
      if (stopped || seat.expiresAt <= Date.now()) throw Error("expired");
      const {participantId, runId, role, expiresAt} = seat;
      attempted = true;
      const result = await channel.call({command:"ticket", seat:{participantId,runId,role,expiresAt}, connection});
      if (stopped || seat.expiresAt <= Date.now()) throw Error("expired");
      if (!result || typeof result !== "object") throw Error("unavailable");
      const ticket = result as Record<string, unknown>;
      const {connectionId, url, token, mix, mode} = ticket;
      if (ticket.runId !== runId || ticket.participantId !== participantId || connectionId !== connection ||
          typeof token !== "string" || !token || typeof mix !== "string" || !mix || mix === connection ||
          typeof url !== "string" || (mode !== "livre" && mode !== "dirigido")) throw Error("unavailable");
      return {runId, participantId, connectionId, url, token, mix, mode};
    } catch (cause) {
      try { if (attempted) await disconnect(); else released(); }
      catch { await channel.close(); }
      throw cause;
    }
  }
  return {salasRooms:{ entries, send }, seat};
}
