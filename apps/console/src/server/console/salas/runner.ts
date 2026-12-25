// Console process only. The launcher supplies a process handle, never room state.
// The CLI cannot start a runner or register an adapter.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { cliApiError } from "@/server/cli/errors";
import { db, schema } from "@/server/db";
import {
  activeRunOrigin,
  CONTROL_TIMEOUT_MS,
  OBSERVE_INTERVAL_MS,
  authorizeRoom,
  observationTime,
  roomLink,
  runScope,
  unexpired,
} from "./presence";
import { registerVisits, type SalasVisitHost } from "./visits";
export type { SalasVisitHost, VerifiedVisitCommand } from "./visits";

type Runner = { exited: Promise<number>; stop: () => Promise<void> };
export type SalasLaunch = (input: { directory: string; requestId: string; roomId: string }) => Promise<Runner>;
const runs = schema.salasRoomRuns;
const state = z.object({
  open: z.literal(true),
  room: z.object({
    running: z.literal(true),
    ready: z.literal(true),
    room_name: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    started_at: z.number().positive().finite(),
    guests: z.unknown().optional(),
  }),
});

async function observe(directory: string) {
  const at = await observationTime();
  // The Bun host implements unix. A generic fetch could silently fall back to TCP.
  const response = await Bun.fetch("http://localhost/api/control/state", {
    unix: join(directory, "control.sock"),
    signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Runner control unavailable");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty runner control response");
  const bytes = new Uint8Array(16 * 1024);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      throw new Error("Runner control response too large");
    }
    bytes.set(value, size);
    size += value.length;
  }
  const parsed = state.safeParse(JSON.parse(new TextDecoder().decode(bytes.subarray(0, size))));
  if (!parsed.success) throw new Error("No open room on the runner");
  return {
    at,
    guests: parsed.data.room.guests,
    roomName: parsed.data.room.room_name,
    startedAt: parsed.data.room.started_at,
  };
}

export async function startSalasRunner(request: Request, launch: SalasLaunch, visits?: SalasVisitHost) {
  const link = await roomLink(request);
  const scope = await authorizeRoom(request, link);
  const { requestId, installationId, bindingId } = scope;
  const [reserved] = await db
    .insert(runs)
    .values({ requestId, installationId, bindingId })
    .onConflictDoNothing({ target: runs.requestId })
    .returning({ roomId: runs.roomId });
  if (!reserved) throw cliApiError(409, "CONFLICT");

  const { roomId } = reserved;
  const current = and(runScope(scope), eq(runs.roomId, roomId));
  let directory: string | undefined;
  let runner: Runner | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: ReturnType<typeof registerVisits> | undefined;
  let closing: Promise<void> | undefined;
  let done!: () => void;
  let fail!: (error: unknown) => void;
  const closed = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  // Closing may precede delivery of the handle (e.g. exit during startup).
  void closed.catch(() => {});

  async function finish() {
    clearTimeout(timer);
    try {
      // Unregister immediately. Withdraw durable presence while the runner
      // can still answer the terminal guest check on its control socket.
      const retirement = controller?.close();
      try {
        await db
          .update(runs)
          .set({ closedAt: sql`clock_timestamp()` })
          .where(current);
      } finally {
        await retirement;
      }
    } finally {
      try {
        await runner?.stop();
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  }

  function close() {
    if (!closing) {
      closing = finish();
      closing.then(done, fail);
    }
    return closing;
  }

  try {
    directory = await mkdtemp(join(tmpdir(), "salas-"));
    const root = directory;
    runner = await launch({ directory, requestId, roomId });
    void runner.exited.then(
      () => {
        void close();
      },
      () => {
        void close();
      },
    );
    const first = await observe(root);
    if (visits && !isDeepStrictEqual(first.guests, [])) throw cliApiError(404, "NOT_FOUND");
    const renewed = await authorizeRoom(request, link);
    if (closing || renewed.bindingId !== bindingId || renewed.projectId !== scope.projectId) {
      throw cliApiError(404, "NOT_FOUND");
    }

    const [opened] = await db
      .update(runs)
      .set({
        roomName: first.roomName,
        startedAt: first.startedAt,
        observedAt: sql`${first.at}::timestamptz`,
      })
      .where(
        and(current, isNull(runs.observedAt), sql`${first.at}::timestamptz > clock_timestamp() - interval '5 seconds'`),
      )
      .returning({ id: runs.roomId });
    if (!opened || closing) throw cliApiError(404, "NOT_FOUND");

    async function renew() {
      if (closing) return;
      try {
        const checkGuests = controller?.guestCheck();
        const observed = await observe(root);
        if (
          observed.roomName !== first.roomName ||
          observed.startedAt !== first.startedAt ||
          (checkGuests && !checkGuests(observed.guests))
        ) {
          void close();
          return;
        }
        const [updated] = await db
          .update(runs)
          .set({ observedAt: sql`${observed.at}::timestamptz` })
          .where(and(current, unexpired, activeRunOrigin(scope)))
          .returning({ id: runs.roomId });
        if (!updated) void close();
        else if (!closing) {
          controller?.recheck();
          timer = setTimeout(renew, OBSERVE_INTERVAL_MS);
        }
      } catch {
        void close();
      }
    }

    timer = setTimeout(renew, OBSERVE_INTERVAL_MS);
    const room = { requestId, roomId, roomName: first.roomName, startedAt: first.startedAt };
    if (visits) {
      const guests = async () => {
        const sample = await observe(root);
        if (sample.roomName !== room.roomName || sample.startedAt !== room.startedAt) return;
        return sample.guests;
      };
      controller = registerVisits(scope, room, root, visits, guests, close);
    }
    return { ...room, directory, close, closed };
  } catch (error) {
    await close();
    throw error;
  }
}
