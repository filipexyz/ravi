// Only the supervisor can reserve a dedicated worker. One pair of inherited
// private pipes per run, separate from stdout/stderr and any browser channel.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { RoomScope } from "@/server/console/salas/room-entry";
import type { Channel } from "./binding";

type Allocation = Pick<RoomScope, "organizationId" | "projectId" | "pageSiteId" | "requestId">;
export type Reservation = {
  roomId: string;
  fromWorker: Readable;
  toWorker: Writable;
  // Wait for worker exit. On uncertainty quarantine the reservation and
  // reconcile removal externally, never recycle a possibly live room.
  release(confirmed: boolean): Promise<void>;
};
export type Reserve = (scope: Allocation, signal: AbortSignal) => Promise<Reservation>;

const unavailable = () => Error("media unavailable");

async function openChannel(reservation: Reservation, left: (key: string) => void,
                           signal: AbortSignal): Promise<Channel> {
  const {roomId, fromWorker, toWorker} = reservation;
  const lines = createInterface({input:fromWorker});
  const terminal = Promise.withResolvers<void>();
  void terminal.promise.catch(() => {}); // May reject before start is returned.
  const pending = new Map<string, (ok: boolean, output?: unknown) => void>();
  let finished = false, closing = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  function finish(confirmed = false) {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    for (const done of pending.values()) done(false);
    lines.close();
    toWorker.end();
    void Promise.resolve().then(() => reservation.release(confirmed)).then(
      () => confirmed ? terminal.resolve() : terminal.reject(unavailable()),
      () => terminal.reject(unavailable()));
  }
  function write(data: object) {
    try {
      toWorker.write(JSON.stringify({...data, runId:roomId}) + "\n");
    } catch { finish(); }
  }
  function stop() {
    if (closing || finished) return;
    closing = true;
    deadline = setTimeout(finish, 12000);
    write({command:"close"});
  }
  function rpc(data: object, timeout: number): Promise<unknown> {
    if (closing || finished || timeout <= 0) return Promise.reject(unavailable());
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.get(id)?.(false);
        stop();
      }, timeout);
      pending.set(id, (ok, output) => {
        clearTimeout(timer);
        pending.delete(id);
        if (ok && !closing && !finished) resolve(output);
        else reject(unavailable());
      });
      write({...data, rpc:id});
    });
  }
  lines.on("line", line => {
    try {
      const message = JSON.parse(line);
      if (message.runId !== roomId) return stop();
      if (message.ended === true) return finish(message.ok === true);
      if (typeof message.left === "string") return left(message.left);
      const done = pending.get(message.rpc);
      if (!done) return stop();
      done(message.ok === true, message.output);
    } catch { stop(); }
  });
  const failed = () => finish();
  lines.on("close", failed).on("error", failed);
  fromWorker.on("error", failed);
  toWorker.on("error", failed).on("close", failed);
  signal.addEventListener("abort", stop, {once:true});
  if (signal.aborted) stop();
  try {
    await rpc({command:"start"}, 12000);
    if (closing || finished) throw unavailable();
    return {
      roomId, closed:terminal.promise,
      close() { stop(); return terminal.promise; },
      call(action) {
        const budget = action.command === "ticket" ? action.seat.expiresAt - Date.now()
          : action.command === "renew" ? Math.min(1500, action.until - Date.now()) : 3000;
        return rpc(action, budget);
      },
    };
  } catch (error) {
    stop();
    await terminal.promise;
    throw error;
  }
}

export function workers(reserve: Reserve) {
  let stopping = false;
  const running = new Map<AbortController, Promise<void>>();
  async function start(scope: RoomScope, left: (connection: string) => void) {
    if (stopping) throw unavailable();
    const {organizationId, projectId, pageSiteId, requestId} = scope;
    const controller = new AbortController();
    const {signal} = controller;
    const opening = Promise.resolve().then(async () => {
      const reservation = await reserve({organizationId, projectId, pageSiteId, requestId}, signal);
      return openChannel(reservation, left, signal);
    });
    const done = opening.then(channel => channel.closed);
    running.set(controller, done);
    const remove = () => { running.delete(controller); };
    void done.then(remove, remove);
    return opening;
  }
  async function shutdown() {
    stopping = true;
    const current = Array.from(running);
    for (const [controller] of current) controller.abort();
    const results = await Promise.allSettled(current.map(([, done]) => done));
    if (results.some(r => r.status === "rejected")) throw unavailable();
  }
  return {start, shutdown};
}
