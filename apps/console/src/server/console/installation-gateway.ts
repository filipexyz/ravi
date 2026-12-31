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
 * installation's own and checked equal by a test): an answer with anything else is refused without being stored, and
 * what is stored is the validated answer serialized again, never the text the installation sent.
 *
 * The poll, the generation change, `off` and a member's call take one lock per installation, so a poll that was waiting
 * when control ended never brings the link back: an ended or replaced control id is remembered and refused.
 */
import { and, asc, eq, gte, lt, ne, or, sql } from "drizzle-orm";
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

const READ_TREES: ReadonlyMap<string, FieldTree> = new Map([...READS].map(([path, read]) => [path, fieldTree(read.fields)]));

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One lock per installation for the poll, a generation change, `off` and a member's call (transaction scoped). */
export async function lockInstallationGateway(tx: Tx, localInstallationId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`installation-gateway:${localInstallationId}`}::text))`);
}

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

/** The read's fields as a tree: a leaf is a scalar field, a branch an object whose keys are the next segments. */
type FieldTree = { [key: string]: FieldTree | true };

function fieldTree(fields: readonly string[]): FieldTree {
  const tree: FieldTree = {};
  for (const field of fields) {
    const parts = field.split(".");
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      const next = node[part];
      if (next === true) throw new Error(`Read contract names ${part} both as a field and as a branch`);
      node = next ?? (node[part] = {});
    }
    node[parts[parts.length - 1]!] = true;
  }
  return tree;
}

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every key of `value`, at every level, is on the tree, with a scalar at a leaf and an object at a branch. */
function keepsTree(value: unknown, tree: FieldTree): boolean {
  if (!isPlainObject(value)) return false;
  for (const [key, inner] of Object.entries(value)) {
    if (!Object.hasOwn(tree, key)) return false;
    const node = tree[key]!;
    if (node === true ? !isScalar(inner) : !keepsTree(inner, node)) return false;
  }
  return true;
}

/**
 * The answer as the Console stores it, or null when it breaks the read's contract: `{ total, items }` whose every key, at
 * every level, is a field or branch the read names (a scalar at a field, an object at a branch), or an error carrying its
 * code only. What comes back is the parsed answer serialized again, so nothing the parse dropped (a repeated key) and
 * nothing outside the checked structure is ever stored.
 */
export function contractAnswer(path: string, status: number, body: string): string | null {
  const read = READS.get(path);
  if (!read) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // no-cause: An answer that is not JSON is outside the contract by definition.
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (status < 200 || status > 299) {
    const error = parsed.error;
    const keeps =
      Object.keys(parsed).sort().join() === "error,success" &&
      parsed.success === false &&
      isPlainObject(error) &&
      Object.keys(error).join() === "code" &&
      typeof error.code === "string" &&
      ERROR_CODE.test(error.code);
    return keeps ? gatewayErrorBody((error as { code: string }).code) : null;
  }
  if (Object.keys(parsed).sort().join() !== "items,total") return null;
  if (!(parsed.total === null || (typeof parsed.total === "number" && Number.isFinite(parsed.total)))) return null;
  if (!Array.isArray(parsed.items)) return null;
  const tree = READ_TREES.get(path)!;
  if (!parsed.items.every((item) => keepsTree(item, tree))) return null;
  return JSON.stringify({ total: parsed.total, items: parsed.items });
}

/** Whether an answer keeps to the read's contract (see `contractAnswer`). */
export function answerKeepsContract(path: string, status: number, body: string): boolean {
  return contractAnswer(path, status, body) !== null;
}

/** The error body stored in place of an answer that broke the contract or was too large: the code only. */
export function gatewayErrorBody(code: string): string {
  return JSON.stringify({ success: false, error: { code } });
}

/**
 * The installation's poll: record the link, expire what belongs to another control id or is too old, and take the oldest
 * queued call for this control id (atomically, so two polls never get the same call). Null when nothing is queued;
 * `"ended"` when this control id was ended (`off`) or replaced by a newer one: the link is neither created nor renewed,
 * and the wait stops. A new control id replaces the current one and the current one is remembered as ended.
 */
export async function takeNextGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  controlId: string;
  now?: Date;
}): Promise<RelayCallDto | null | "ended"> {
  const now = input.now ?? new Date();
  const calls = schema.installationGatewayCalls;
  const links = schema.installationGatewayLinks;
  const ended = schema.installationGatewayEndedControls;
  return db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const [gone] = await tx
      .select({ controlId: ended.controlId })
      .from(ended)
      .where(and(eq(ended.localInstallationId, input.localInstallationId), eq(ended.controlId, input.controlId)))
      .limit(1);
    if (gone) return "ended" as const;
    const [current] = await tx
      .select({ controlId: links.controlId })
      .from(links)
      .where(eq(links.localInstallationId, input.localInstallationId))
      .limit(1);
    if (current && current.controlId !== input.controlId)
      await tx
        .insert(ended)
        .values({ localInstallationId: input.localInstallationId, controlId: current.controlId, endedAt: now })
        .onConflictDoNothing();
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
  // What is stored is the validated answer serialized again, never the text sent.
  let answer: { status: number; body: string };
  if (Buffer.byteLength(JSON.stringify(input.body)) > ANSWER_MAX_BODY)
    answer = { status: 502, body: gatewayErrorBody("ANSWER_TOO_LARGE") };
  else {
    const validated = call ? contractAnswer(call.path, input.status, input.body) : null;
    answer =
      validated === null
        ? { status: 502, body: gatewayErrorBody("ANSWER_REFUSED") }
        : { status: input.status, body: validated };
  }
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
    await lockInstallationGateway(tx, input.localInstallationId);
    // Remembered as ended: a poll for it that was waiting, or arrives late, never brings the link back.
    await tx
      .insert(schema.installationGatewayEndedControls)
      .values({ localInstallationId: input.localInstallationId, controlId: input.controlId })
      .onConflictDoNothing();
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
  // Read the link and insert under the installation's lock: an `off` that lands meanwhile is seen, never raced.
  return db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const [link] = await tx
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
    const [row] = await tx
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
  });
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
