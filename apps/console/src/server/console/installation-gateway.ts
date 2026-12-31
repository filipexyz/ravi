/**
 * Console control relay, Console side.
 *
 * An installation whose owner ran `ravi console control on` polls here with the control id of that credential. A member
 * allowed to (`organization.installations.control`) queues a gateway call for it; the installation picks it up, runs it in
 * its own gateway with its own credential, and returns the answer. The Console never holds the installation's key and
 * decides nothing on the installation: the installation refuses what its owner did not delegate.
 *
 * A call is queued only while the installation is polling (the link is fresh), only for the control id it polls with, and
 * it is delivered once. A new control id, or a call nobody picked up in time, expires the old calls instead of running them.
 * A call delivered and not answered in time ends as `unknown` (it may have run); a late answer is refused. When the owner
 * turns control off the installation tells this side (`endGatewayControl`); when that notice does not arrive, the link
 * ages out within `LINK_FRESH_MS` and a call queued meanwhile ends as expired, never as accepted.
 *
 * What a call may carry and what may come back is the read's contract (`installation-gateway-reads.json`, a copy of the
 * installation's own and checked equal by a test): an answer with anything else is refused without being stored.
 */
import { and, asc, eq, gte, lt, ne, or } from "drizzle-orm";
import { db, schema } from "@/server/db";
import readContract from "./installation-gateway-reads.json";

export const LINK_FRESH_MS = 60_000;
export const CALL_MAX_AGE_MS = 120_000;
export const NEXT_WAIT_MAX_SECONDS = 25;
/** How long a delivered call may wait for its answer; after that it ends as `unknown` and a late answer is refused. */
export const DELIVERED_MAX_MS = 120_000;
export const CALL_MAX_BODY = 65_536;
/** The largest answer body, measured as it travels (JSON-escaped inside the envelope); the same ceiling as the relay. */
export const ANSWER_MAX_BODY = 8 * 1024 * 1024;
/** The answer envelope: the body at its ceiling plus the id and status around it. */
export const ANSWER_MAX_ENVELOPE = ANSWER_MAX_BODY + 1024;
const READ_INPUT_MAX_STRING = 200;

type ReadContract = { input: readonly string[]; fields: readonly string[] };

/**
 * Console control is read-only in this slice: a call is queued only for a read on the installation's short list, with only
 * that read's input keys. The installation refuses anything else again on its side.
 */
const READS: ReadonlyMap<string, ReadContract> = new Map(
  Object.entries(readContract as Record<string, ReadContract>),
);

export type GatewayCallInput = {
  method: "POST";
  path: string;
  body?: string;
};

export type RelayCallDto = {
  id: string;
  controlId: string;
  createdAt: number;
  method: "POST";
  path: string;
  body?: string;
  member: string;
};

export class InstallationGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: "PAYLOAD_INVALID" | "NOT_FOUND" | "CONFLICT",
    message: string,
  ) {
    super(message);
    this.name = "InstallationGatewayError";
  }
}

function refuseInput(read: ReadContract, body: string | undefined): boolean {
  if (body === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // no-cause: A body that is not JSON is refused as malformed; nothing of it is echoed back.
    return true;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return true;
  const allowed = new Set(read.input);
  return Object.entries(parsed).some(
    ([key, value]) =>
      !allowed.has(key) ||
      !(
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && value.length <= READ_INPUT_MAX_STRING)
      ),
  );
}

/** Same rules the installation applies; checked here so a call it would refuse never waits in the queue. */
export function validateGatewayCall(input: GatewayCallInput): GatewayCallInput {
  if (input.method !== "POST") throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "Gateway calls are POST.");
  if (
    typeof input.path !== "string" ||
    input.path.length > 4096 ||
    !input.path.startsWith("/api/v1/") ||
    /[\r\n#\\?]|\/\/|\/\.\.?(\/|$)/.test(input.path)
  )
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "Path must be a gateway path under /api/v1/.");
  if (input.body !== undefined && Buffer.byteLength(input.body) > CALL_MAX_BODY)
    throw new InstallationGatewayError(413, "PAYLOAD_INVALID", "Request body too large.");
  const read = READS.get(input.path);
  if (!read)
    throw new InstallationGatewayError(
      403,
      "PAYLOAD_INVALID",
      "Console control is read-only: this command is not available through it.",
    );
  if (refuseInput(read, input.body))
    throw new InstallationGatewayError(
      400,
      "PAYLOAD_INVALID",
      "The body takes only this read's filters, as short strings, numbers or booleans.",
    );
  return input;
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  for (const [key, inner] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof inner === "object" && inner !== null) {
      if (!flatten(inner, path, out)) return false;
    } else out.set(path, inner);
  }
  return true;
}

/**
 * Whether an answer keeps to the read's contract: `{ total, items }` with only named scalar fields, or an error carrying
 * its code only. Anything else is refused and never stored.
 */
export function answerKeepsContract(path: string, status: number, body: string): boolean {
  const read = READS.get(path);
  if (!read) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // no-cause: An answer that is not JSON is outside the contract by definition.
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (status < 200 || status > 299) {
    const error = record.error as Record<string, unknown> | undefined;
    return (
      Object.keys(record).sort().join() === "error,success" &&
      record.success === false &&
      typeof error === "object" &&
      error !== null &&
      Object.keys(error).join() === "code" &&
      typeof error.code === "string" &&
      ERROR_CODE.test(error.code)
    );
  }
  if (Object.keys(record).sort().join() !== "items,total") return false;
  if (!(record.total === null || (typeof record.total === "number" && Number.isFinite(record.total)))) return false;
  if (!Array.isArray(record.items)) return false;
  const fields = new Set(read.fields);
  return record.items.every((item) => {
    const flat = new Map<string, unknown>();
    if (!flatten(item, "", flat)) return false;
    return [...flat].every(
      ([key, value]) =>
        fields.has(key) &&
        (value === null ||
          typeof value === "string" ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))),
    );
  });
}

/** The error body stored in place of an answer that broke the contract or was too large: the code only. */
export function gatewayErrorBody(code: string): string {
  return JSON.stringify({ success: false, error: { code } });
}

/**
 * The installation's poll: record the link, expire what belongs to another control id or is too old, and take the oldest
 * queued call for this control id (atomically, so two polls never get the same call). Null when nothing is queued.
 */
export async function takeNextGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  controlId: string;
  now?: Date;
}): Promise<RelayCallDto | null> {
  const now = input.now ?? new Date();
  const calls = schema.installationGatewayCalls;
  return db.transaction(async (tx) => {
    await tx
      .insert(schema.installationGatewayLinks)
      .values({
        localInstallationId: input.localInstallationId,
        organizationId: input.organizationId,
        controlId: input.controlId,
        lastPollAt: now,
      })
      .onConflictDoUpdate({
        target: schema.installationGatewayLinks.localInstallationId,
        set: { controlId: input.controlId, lastPollAt: now, organizationId: input.organizationId },
      });
    await tx
      .update(calls)
      .set({ status: "expired" })
      .where(
        and(
          eq(calls.localInstallationId, input.localInstallationId),
          eq(calls.status, "queued"),
          or(ne(calls.controlId, input.controlId), lt(calls.createdAt, new Date(now.getTime() - CALL_MAX_AGE_MS))),
        ),
      );
    // A delivered call that waited past its deadline, or belongs to another control, ends as `unknown`: it may have run.
    await tx
      .update(calls)
      .set({ status: "unknown" })
      .where(
        and(
          eq(calls.localInstallationId, input.localInstallationId),
          eq(calls.status, "delivered"),
          or(
            ne(calls.controlId, input.controlId),
            lt(calls.deliveredAt, new Date(now.getTime() - DELIVERED_MAX_MS)),
          ),
        ),
      );
    const [next] = await tx
      .select()
      .from(calls)
      .where(
        and(
          eq(calls.localInstallationId, input.localInstallationId),
          eq(calls.organizationId, input.organizationId),
          eq(calls.controlId, input.controlId),
          eq(calls.status, "queued"),
        ),
      )
      .orderBy(asc(calls.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!next) return null;
    await tx.update(calls).set({ status: "delivered", deliveredAt: now }).where(eq(calls.id, next.id));
    return {
      id: next.id,
      controlId: next.controlId,
      createdAt: next.createdAt.getTime(),
      method: next.method,
      path: next.path,
      ...(next.body === null ? {} : { body: next.body }),
      member: next.memberUserId,
    };
  });
}

/**
 * The installation's answer to a call it was delivered, within the delivery deadline. Anything else (another
 * installation, answered twice, too late) is refused. An answer outside the read's contract, or too large, is replaced by
 * a short error that ends the call: it is never stored.
 */
export async function recordGatewayAnswer(input: {
  organizationId: string;
  localInstallationId: string;
  callId: string;
  status: number;
  body: string;
  now?: Date;
}): Promise<void> {
  if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599)
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "Status must be an HTTP status.");
  const now = input.now ?? new Date();
  const calls = schema.installationGatewayCalls;
  const [call] = await db
    .select({ path: calls.path })
    .from(calls)
    .where(
      and(
        eq(calls.id, input.callId),
        eq(calls.organizationId, input.organizationId),
        eq(calls.localInstallationId, input.localInstallationId),
      ),
    )
    .limit(1);
  let answer = { status: input.status, body: input.body };
  if (Buffer.byteLength(JSON.stringify(input.body)) > ANSWER_MAX_BODY)
    answer = { status: 502, body: gatewayErrorBody("ANSWER_TOO_LARGE") };
  else if (!call || !answerKeepsContract(call.path, input.status, input.body))
    answer = { status: 502, body: gatewayErrorBody("ANSWER_REFUSED") };
  // One statement: delivered, this installation, and within the deadline, or nothing is written.
  const updated = await db
    .update(calls)
    .set({ status: "answered", answerStatus: answer.status, answerBody: answer.body, answeredAt: now })
    .where(
      and(
        eq(calls.id, input.callId),
        eq(calls.organizationId, input.organizationId),
        eq(calls.localInstallationId, input.localInstallationId),
        eq(calls.status, "delivered"),
        gte(calls.deliveredAt, new Date(now.getTime() - DELIVERED_MAX_MS)),
      ),
    )
    .returning({ id: calls.id });
  if (updated.length === 0) throw new InstallationGatewayError(404, "NOT_FOUND", "No delivered call with this id.");
}

/**
 * The installation turned control off: stop taking calls for that control now. The link goes (a member's next call is
 * refused), its queued calls expire, and its delivered calls end as `unknown`. Only the installation's own control id;
 * a newer control the installation already polls with is left as it is.
 */
export async function endGatewayControl(input: {
  organizationId: string;
  localInstallationId: string;
  controlId: string;
}): Promise<void> {
  const calls = schema.installationGatewayCalls;
  const links = schema.installationGatewayLinks;
  await db.transaction(async (tx) => {
    await tx
      .delete(links)
      .where(
        and(
          eq(links.localInstallationId, input.localInstallationId),
          eq(links.organizationId, input.organizationId),
          eq(links.controlId, input.controlId),
        ),
      );
    const mine = and(
      eq(calls.localInstallationId, input.localInstallationId),
      eq(calls.organizationId, input.organizationId),
      eq(calls.controlId, input.controlId),
    );
    await tx.update(calls).set({ status: "expired" }).where(and(mine, eq(calls.status, "queued")));
    await tx.update(calls).set({ status: "unknown" }).where(and(mine, eq(calls.status, "delivered")));
  });
}

/**
 * A member queues a call. Refused when the installation is not in the organization or not polling with control on now:
 * nothing waits for a relay that is not there.
 */
export async function queueGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  memberUserId: string;
  call: GatewayCallInput;
  now?: Date;
}): Promise<{ id: string }> {
  const call = validateGatewayCall(input.call);
  const now = input.now ?? new Date();
  const [link] = await db
    .select()
    .from(schema.installationGatewayLinks)
    .innerJoin(
      schema.localInstallations,
      eq(schema.localInstallations.id, schema.installationGatewayLinks.localInstallationId),
    )
    .where(
      and(
        eq(schema.installationGatewayLinks.localInstallationId, input.localInstallationId),
        eq(schema.installationGatewayLinks.organizationId, input.organizationId),
        eq(schema.localInstallations.organizationId, input.organizationId),
        eq(schema.localInstallations.status, "active"),
      ),
    )
    .limit(1);
  if (!link || link.installation_gateway_links.lastPollAt.getTime() < now.getTime() - LINK_FRESH_MS)
    throw new InstallationGatewayError(
      409,
      "CONFLICT",
      "This installation is not connected with Console control on. Its owner turns it on with `ravi console control on`.",
    );
  const [row] = await db
    .insert(schema.installationGatewayCalls)
    .values({
      organizationId: input.organizationId,
      localInstallationId: input.localInstallationId,
      controlId: link.installation_gateway_links.controlId,
      memberUserId: input.memberUserId,
      method: call.method,
      path: call.path,
      body: call.body ?? null,
      createdAt: now,
    })
    .returning({ id: schema.installationGatewayCalls.id });
  return { id: row!.id };
}

export type GatewayCallState =
  | { state: "pending" }
  | { state: "expired" }
  /** Delivered and not answered in time: the command may have run. Check before repeating it. */
  | { state: "unknown" }
  | { state: "answered"; status: number; body: string };

/**
 * The state of a call, only for the member who queued it, in the same organization and for the installation named. A
 * call past its deadline is ended here too (expired, or unknown once delivered), so its state never stays pending.
 */
export async function readGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  memberUserId: string;
  callId: string;
  now?: Date;
}): Promise<GatewayCallState> {
  const calls = schema.installationGatewayCalls;
  const now = input.now ?? new Date();
  const mine = and(
    eq(calls.id, input.callId),
    eq(calls.organizationId, input.organizationId),
    eq(calls.localInstallationId, input.localInstallationId),
    eq(calls.memberUserId, input.memberUserId),
  );
  await db
    .update(calls)
    .set({ status: "expired" })
    .where(and(mine, eq(calls.status, "queued"), lt(calls.createdAt, new Date(now.getTime() - CALL_MAX_AGE_MS))));
  await db
    .update(calls)
    .set({ status: "unknown" })
    .where(
      and(mine, eq(calls.status, "delivered"), lt(calls.deliveredAt, new Date(now.getTime() - DELIVERED_MAX_MS))),
    );
  const [row] = await db.select().from(calls).where(mine).limit(1);
  if (!row) throw new InstallationGatewayError(404, "NOT_FOUND", "No such call.");
  if (row.status === "answered") return { state: "answered", status: row.answerStatus ?? 502, body: row.answerBody ?? "" };
  if (row.status === "expired") return { state: "expired" };
  if (row.status === "unknown") return { state: "unknown" };
  return { state: "pending" };
}
