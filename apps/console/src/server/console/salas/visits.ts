import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { cliApiError } from "@/server/cli/errors";
import { readJsonBody } from "@/server/cli/http";
import { db, schema } from "@/server/db";
import { isRateLimited } from "@/server/security/rate-limit";
import { SALAS_ROOM_LINK_PATTERN } from "@/shared/salas/contract";
import { activeRunOrigin, authorizeRoom, runScope, unexpired, type RoomScope } from "./presence";

const uuid = z.uuid().refine((value) => value === value.toLowerCase());
const input = z.strictObject({
  link: z.string().max(2048).regex(SALAS_ROOM_LINK_PATTERN),
  roomId: uuid,
  entry: uuid,
  attempt: uuid,
  op: z.enum(["join", "renew", "leave"]),
  profile: z.enum(["ravi", "nina"]),
  until: z.number().int().positive(),
});
type Command = z.infer<typeof input>;
type Room = { requestId: string; roomId: string; roomName: string; startedAt: number };
type Visit = {
  readonly live: boolean;
  // Terminal acknowledgement from the runner for this entry, including
  // already dispatched work. Local socket closure is insufficient.
  readonly closed: Promise<void>;
  // Absolute Unix milliseconds. Media admission cannot extend this deadline.
  command(op: "join" | "leave", until: number): Promise<string>;
  observe(present: boolean): Promise<boolean>;
  close(): void;
};
type VisitScope = Readonly<RoomScope & Omit<Command, "link" | "profile">>;
type Decision = { agentId: string; profile: Command["profile"] };

export type VerifiedVisitCommand = Readonly<
  Decision & {
    scope: VisitScope;
    originId: string;
    commandId: string;
  }
>;

// Policy and command provenance are separate. The verifier sees only a lookup
// key, never HTTP input to turn into a grant. No production issuer is wired.
export type SalasVisitHost = {
  authorize(scope: VisitScope): Decision | null;
  verifiedCommand(attempt: string): VerifiedVisitCommand | null;
  open(input: { directory: string; room: Readonly<Room>; profile: Command["profile"]; entry: string }): Visit;
};

const missing = () => cliApiError(404, "NOT_FOUND");
const conflict = () => cliApiError(409, "CONFLICT");
const uncertain = () => cliApiError(503, "SERVER_UNAVAILABLE");
const maxLease = 7000;
const retirementTimeout = 2000;
const runs = schema.salasRoomRuns;
type Active = {
  proof: VerifiedVisitCommand;
  visit: Visit;
  terminal: Promise<boolean>;
  connected: boolean;
  ending?: Promise<boolean>;
  interrupt?: () => void;
  until: number;
  end: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Service = (request: Request, scope: RoomScope, cmd: Command) => Promise<object>;
// Deliberately process-local. No fallback lookup, IPC discovery or remote launch.
const services = new Map<string, Service>();

export async function controlSalasVisit(request: Request) {
  const parsed = input.safeParse(await readJsonBody(request, randomUUID(), { maxBytes: 4096 }));
  const now = Date.now();
  if (!parsed.success || parsed.data.until <= now || parsed.data.until > now + maxLease)
    throw cliApiError(400, "PAYLOAD_INVALID");
  const cmd = parsed.data;
  const scope = await authorizeRoom(request, cmd.link, "write");
  if (isRateLimited({ key: `salas:visits:${scope.installationId}:${scope.bindingId}`, limit: 120, windowMs: 60_000 }))
    throw cliApiError(429, "RATE_LIMITED");
  const service = services.get(cmd.roomId);
  if (!service) throw missing();
  return service(request, scope, cmd);
}

export function registerVisits(
  origin: RoomScope,
  room: Room,
  directory: string,
  host: SalasVisitHost,
  guests: () => Promise<unknown>,
  stopRun: () => Promise<void>,
) {
  const { roomId } = room;
  const entries = new Set<string>();
  const attempts = new Set<string>();
  const commands = new Set<string>();
  let busy = false;
  let active: Active | undefined;

  async function retire(v: Active) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), retirementTimeout);
      });
      v.visit.close();
      const absent = async () => {
        if (!(await v.terminal)) return false;
        return isDeepStrictEqual(await guests(), []);
      };
      return await Promise.race([absent(), timeout]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // No successor until the runner has stopped all work for this entry.
  // If its acknowledgement or the independent observation fails, retire the run.
  function drop(v: Active) {
    if (!v.ending) {
      clearTimeout(v.timer);
      v.connected = false;
      v.interrupt?.();
      v.ending = retire(v).then((safe) => {
        if (active === v) active = undefined;
        if (!safe && services.get(roomId) === service) void stopRun();
        return safe;
      });
    }
    return v.ending;
  }

  function arm(v: Active, until: number) {
    clearTimeout(v.timer);
    v.until = Math.min(until, v.end);
    v.timer = setTimeout(() => drop(v), Math.max(0, v.until - Date.now()));
  }

  function validId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim();
  }

  function verify(scope: VisitScope, profile: Command["profile"]): VerifiedVisitCommand | null {
    const record = host.verifiedCommand?.(scope.attempt);
    if (!record || !isDeepStrictEqual(record.scope, scope)) return null;
    // Snapshot primitives. The issuer may revoke or replace its record during I/O.
    const { agentId, originId, commandId } = record;
    if (!validId(agentId) || !validId(originId) || !validId(commandId) || record.profile !== profile) return null;
    if ((scope.op === "join") !== (originId === commandId)) return null;
    const allowed = host.authorize(scope);
    if (allowed?.agentId !== agentId || allowed.profile !== profile) return null;
    return { scope, agentId, profile, originId, commandId };
  }

  function stillAuthorized(v: Active) {
    const current = verify(v.proof.scope, v.proof.profile);
    return isDeepStrictEqual(current, v.proof) && Date.now() < v.until;
  }

  const service: Service = async (request, scope, cmd) => {
    if (!isDeepStrictEqual(origin, scope)) throw missing();
    if (busy || active?.ending) throw conflict();
    const { entry, attempt, op, profile, until } = cmd;
    if (entries.has(entry) && op === "join") throw conflict();
    if (attempts.has(attempt) || attempts.size >= 8192) throw conflict();

    const expected = Object.freeze({ ...origin, roomId, entry, attempt, op, until });

    async function check(current: RoomScope) {
      if (!isDeepStrictEqual(current, origin)) throw missing();
      const [live] = await db
        .select({ id: runs.roomId })
        .from(runs)
        .where(and(runScope(origin), eq(runs.roomId, roomId), unexpired, activeRunOrigin(origin)));
      if (!live || services.get(roomId) !== service || request.signal.aborted || Date.now() >= until) throw missing();
      const verified = verify(expected, profile);
      if (!verified || Date.now() >= until) throw missing();
      return verified;
    }

    busy = true;
    let target: Active | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (target) drop(target);
    };
    try {
      const proof = await check(scope);
      if (commands.has(proof.commandId)) throw conflict();
      if (active && (active.ending || !active.visit.live || !stillAuthorized(active))) {
        await drop(active);
        throw missing();
      }
      if (op === "join") {
        if (active) throw conflict();
        entries.add(entry);
        attempts.add(attempt);
        commands.add(proof.commandId);
        const visit = host.open({ directory, room: { ...room }, profile, entry });
        const closed = visit.closed;
        if (!(closed instanceof Promise)) {
          visit.close();
          throw uncertain();
        }
        const terminal = closed.then(
          () => true,
          () => false,
        );
        active = { proof, visit, terminal, connected: false, until, end: Date.now() + 45 * 60_000 };
        arm(active, until);
      } else {
        if (
          !active ||
          active.proof.scope.entry !== entry ||
          active.proof.agentId !== proof.agentId ||
          active.proof.originId !== proof.originId ||
          active.proof.profile !== profile
        )
          throw missing();
        attempts.add(attempt);
        commands.add(proof.commandId);
      }

      const v = active;
      target = v;
      const cancelled = Promise.withResolvers<false>();
      v.interrupt = () => cancelled.resolve(false);
      request.signal.addEventListener("abort", cancel, { once: true });
      const effectiveUntil = Math.min(until, v.until);
      if (request.signal.aborted || Date.now() >= effectiveUntil) throw missing();
      if (until < v.until) deadline = setTimeout(cancel, until - Date.now());
      const present = op !== "leave";
      const state = present ? "connected" : "disconnected";
      // An adapter may never deliver its reply. Only its terminal ack and the
      // guest sample govern slot reuse. Late receipts have no continuation.
      if (!present) v.connected = false;
      const effect = op === "renew" ? v.visit.observe(true) : v.visit.command(op, effectiveUntil);
      const reply = await Promise.race([effect, cancelled.promise]);
      if (v.ending || reply !== (op === "renew" ? true : state)) throw uncertain();

      // A command receipt alone never proves the guest was added/removed.
      const list = await Promise.race([guests(), cancelled.promise]);
      if (!isDeepStrictEqual(list, present ? ["guest-" + entry] : [])) throw uncertain();
      if (!present && !(await drop(v))) throw uncertain();
      // In particular, leave needs a live order after the terminal ack too.
      const revalidate = authorizeRoom(request, cmd.link, "recheck-write").then(check);
      const confirmed = present ? await Promise.race([revalidate, cancelled.promise]) : await revalidate;
      if (!isDeepStrictEqual(confirmed, proof) || Date.now() >= v.until) throw uncertain();
      if (present && (active !== v || v.ending || !v.visit.live)) throw uncertain();
      if (op === "renew") {
        // The new command must not restore an authorization withdrawn while
        // the adapter or the database was being read.
        if (!stillAuthorized(v)) throw missing();
        v.proof = proof;
        arm(v, until);
      }
      if (present) v.connected = true;
      return { roomId, entry, attempt, state };
    } catch (error) {
      if (target) await drop(target);
      throw error;
    } finally {
      clearTimeout(deadline);
      if (target) target.interrupt = undefined;
      request.signal.removeEventListener("abort", cancel);
      busy = false;
    }
  };

  if (services.has(roomId)) throw conflict();
  services.set(roomId, service);
  return {
    // Snapshot before the asynchronous socket read. A sample spanning a
    // transition cannot describe the new state. The entry count also catches
    // a complete visit between two idle states.
    guestCheck() {
      const v = active;
      const connected = v?.connected;
      const count = entries.size;
      return (list: unknown) => {
        if (v !== active || connected !== v?.connected || count !== entries.size) return true;
        if (!connected && isDeepStrictEqual(list, [])) return true;
        return !!v && isDeepStrictEqual(list, ["guest-" + v.proof.scope.entry]);
      };
    },
    // Recheck only the last accepted command. A caller denied for some
    // other entry or agent cannot tear down a permitted stream.
    recheck() {
      const v = active;
      if (!v || v.ending) return;
      if (!stillAuthorized(v)) drop(v);
    },
    async close() {
      services.delete(roomId);
      if (active) await drop(active);
    },
  };
}
