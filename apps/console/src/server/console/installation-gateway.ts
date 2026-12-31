/**
 * Console control relay, Console side.
 *
 * An installation whose owner ran `ravi console control on` polls here for calls. A member allowed to
 * (`organization.installations.control`) queues a gateway call for it; the installation picks it up, runs it in its own
 * gateway with its own credential, and returns the answer. The Console never holds the installation's key and decides
 * nothing on the installation: the installation refuses what its owner did not delegate.
 *
 * The Console owns the order of control generations. Each `on` activates the next one by compare-and-set
 * (`activateGatewayControl`: expected g0 becomes g0+1, idempotent for the same control id), so the order is the order of
 * those commits on this side, never the order in which polls happen to take the lock. A poll is served only for the active
 * generation and its control id (an older or ended one gets `"ended"`, an unknown pair a conflict), and it never creates
 * or changes a generation. `off` ends only the exact generation it names. A newly activated generation admits no call
 * until its first poll: `last_poll_at` is set by accepted polls only, so nothing waits for a relay that never appeared.
 *
 * A call is queued only for the active generation while its link is fresh, and delivered once. A call nobody picked up
 * in time, or of an earlier generation, expires instead of running; a delivered call not answered in time ends as
 * `unknown` (it may have run), and a late answer is refused.
 *
 * What a call may carry and what may come back is the read's contract (`installation-gateway-reads.json`, a copy of the
 * installation's own and checked equal by a test): an answer with anything else is refused without being stored, and
 * what is stored is the validated answer serialized again, never the text the installation sent.
 *
 * Every write of the state and of an installation's calls takes one lock per installation, keyed by its canonical UUID.
 */
import { and, asc, eq, gte, lt, ne, sql } from "drizzle-orm";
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

/**
 * One lock per installation (transaction scoped) for every write of its state and calls. The key is built from the
 * canonical UUID (`::uuid::text` in the database), so any spelling of the same id takes the same lock.
 */
export async function lockInstallationGateway(tx: Tx, localInstallationId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('installation-gateway:' || (${localInstallationId}::uuid)::text))`,
  );
}

/** The database clock read after the lock: every instant a decision compares is taken here, never before waiting. */
async function lockedNow(tx: Tx, injected?: Date): Promise<Date> {
  if (injected) return injected;
  const [row] = await tx.execute<{ at: string }>(sql`SELECT clock_timestamp()::text AS at`);
  return new Date(row!.at);
}

/** The largest generation the sequence reaches; one past it is refused before anything is written. */
export const GENERATION_MAX = Number.MAX_SAFE_INTEGER;

export function isGeneration(value: unknown, { allowZero = false } = {}): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value <= GENERATION_MAX && value >= (allowZero ? 0 : 1)
  );
}

export type GatewayCallInput = {
  method: "POST";
  path: string;
  body?: string;
};

export type RelayCallDto = {
  id: string;
  controlId: string;
  generation: number;
  createdAt: number;
  method: "POST";
  path: string;
  body?: string;
  member: string;
};

export class InstallationGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: "PAYLOAD_INVALID" | "NOT_FOUND" | "CONFLICT" | "CONTROL_SUPERSEDED" | "CONTROL_ENDED",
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


type GatewayState = typeof schema.installationGatewayState.$inferSelect;

async function readState(tx: Tx, localInstallationId: string): Promise<GatewayState | null> {
  const [row] = await tx
    .select()
    .from(schema.installationGatewayState)
    .where(eq(schema.installationGatewayState.localInstallationId, localInstallationId))
    .limit(1);
  return row ?? null;
}

/** Queued calls of other generations expire; delivered ones end as `unknown` (they may have run). */
async function endOtherGenerations(tx: Tx, localInstallationId: string, keepGeneration: number | null): Promise<void> {
  const calls = schema.installationGatewayCalls;
  const others =
    keepGeneration === null
      ? eq(calls.localInstallationId, localInstallationId)
      : and(eq(calls.localInstallationId, localInstallationId), ne(calls.generation, keepGeneration));
  await tx.update(calls).set({ status: "expired" }).where(and(others, eq(calls.status, "queued")));
  await tx.update(calls).set({ status: "unknown" }).where(and(others, eq(calls.status, "delivered")));
}

/** Calls of the active generation past their deadlines end here: expired when still queued, unknown once delivered. */
async function endOverdue(tx: Tx, localInstallationId: string, now: Date, extra?: ReturnType<typeof eq>): Promise<void> {
  const calls = schema.installationGatewayCalls;
  const scope = extra ? and(eq(calls.localInstallationId, localInstallationId), extra) : eq(calls.localInstallationId, localInstallationId);
  await tx
    .update(calls)
    .set({ status: "expired" })
    .where(and(scope, eq(calls.status, "queued"), lt(calls.createdAt, new Date(now.getTime() - CALL_MAX_AGE_MS))));
  await tx
    .update(calls)
    .set({ status: "unknown" })
    .where(
      and(scope, eq(calls.status, "delivered"), lt(calls.deliveredAt, new Date(now.getTime() - DELIVERED_MAX_MS))),
    );
}

/** The installation's current generation (0 when control was never activated): what `on` expects to move past. */
export async function readGatewayGeneration(input: {
  organizationId: string;
  localInstallationId: string;
}): Promise<{ generation: number }> {
  const [row] = await db
    .select({ generation: schema.installationGatewayState.generation })
    .from(schema.installationGatewayState)
    .where(
      and(
        eq(schema.installationGatewayState.localInstallationId, input.localInstallationId),
        eq(schema.installationGatewayState.organizationId, input.organizationId),
      ),
    )
    .limit(1);
  return { generation: row?.generation ?? 0 };
}

/**
 * `on` activates the next generation: compare-and-set from `expected` to `expected + 1` under the installation's lock.
 * Repeating the same request (same expectation and control id) after it succeeded returns the same generation and
 * changes nothing, which covers a lost answer. Anything else (another `on` won, or this expectation is stale) is refused
 * with `CONTROL_SUPERSEDED` and nothing is written. Activation ends the calls of earlier generations, and the new
 * generation admits no call until its first poll (`last_poll_at` cleared).
 */
export async function activateGatewayControl(input: {
  organizationId: string;
  localInstallationId: string;
  controlId: string;
  expected: number;
}): Promise<{ generation: number }> {
  if (typeof input.controlId !== "string" || input.controlId.length < 1 || input.controlId.length > 200)
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "control is required.");
  if (!isGeneration(input.expected, { allowZero: true }) || input.expected >= GENERATION_MAX)
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "expected must be the current generation.");
  return db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const state = await readState(tx, input.localInstallationId);
    if (state && state.organizationId !== input.organizationId)
      throw new InstallationGatewayError(409, "CONTROL_SUPERSEDED", "This installation belongs to another organization.");
    const current = state?.generation ?? 0;
    const next = input.expected + 1;
    // The same request repeated after it succeeded: the same answer, nothing renewed.
    if (current === next && state?.controlId === input.controlId && state.active) return { generation: next };
    if (current !== input.expected)
      throw new InstallationGatewayError(
        409,
        "CONTROL_SUPERSEDED",
        "Console control for this installation changed since it was read; nothing was turned on.",
      );
    if (state)
      await tx
        .update(schema.installationGatewayState)
        .set({ generation: next, controlId: input.controlId, active: true, lastPollAt: null })
        .where(eq(schema.installationGatewayState.localInstallationId, input.localInstallationId));
    else
      await tx.insert(schema.installationGatewayState).values({
        localInstallationId: input.localInstallationId,
        organizationId: input.organizationId,
        generation: next,
        controlId: input.controlId,
        active: true,
        lastPollAt: null,
      });
    await endOtherGenerations(tx, input.localInstallationId, next);
    return { generation: next };
  });
}

/**
 * The installation's poll for its active generation. Served only when the pair (generation, control id) is the active one:
 * the link is renewed and the oldest queued call of that generation is delivered (atomically, so two polls never get the
 * same call). `"ended"` when the generation is older than the current one, or the same one already ended: nothing is
 * written. A newer generation, or the current one under another control id, is a conflict: nothing is written either. A
 * poll never creates or changes a generation.
 */
export async function takeNextGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  controlId: string;
  generation: number;
  now?: Date;
}): Promise<RelayCallDto | null | "ended"> {
  if (!isGeneration(input.generation))
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "generation must be a positive integer.");
  const calls = schema.installationGatewayCalls;
  return db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const state = await readState(tx, input.localInstallationId);
    const current = state && state.organizationId === input.organizationId ? state.generation : 0;
    if (input.generation < current) return "ended" as const;
    if (input.generation > current || !state)
      throw new InstallationGatewayError(409, "CONFLICT", "This generation was never activated for this installation.");
    if (!state.active) return "ended" as const;
    if (state.controlId !== input.controlId)
      throw new InstallationGatewayError(409, "CONFLICT", "Another control holds this generation.");
    const now = await lockedNow(tx, input.now);
    await tx
      .update(schema.installationGatewayState)
      .set({ lastPollAt: now })
      .where(eq(schema.installationGatewayState.localInstallationId, input.localInstallationId));
    await endOtherGenerations(tx, input.localInstallationId, current);
    await endOverdue(tx, input.localInstallationId, now);
    const [next] = await tx
      .select()
      .from(calls)
      .where(
        and(
          eq(calls.localInstallationId, input.localInstallationId),
          eq(calls.organizationId, input.organizationId),
          eq(calls.generation, current),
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
      generation: next.generation,
      createdAt: next.createdAt.getTime(),
      method: next.method,
      path: next.path,
      ...(next.body === null ? {} : { body: next.body }),
      member: next.memberUserId,
    };
  });
}

/**
 * The installation's answer to a call it was delivered: only for the active generation, within the delivery deadline,
 * under the installation's lock (so an `off` or a new activation that ended the call wins either way). Anything else
 * (another installation, answered twice, too late, an ended generation) is refused. An answer outside the read's
 * contract, or too large, is replaced by a short error that ends the call: it is never stored.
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
  const calls = schema.installationGatewayCalls;
  await db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const now = await lockedNow(tx, input.now);
    const state = await readState(tx, input.localInstallationId);
    const mine = and(
      eq(calls.id, input.callId),
      eq(calls.organizationId, input.organizationId),
      eq(calls.localInstallationId, input.localInstallationId),
    );
    const [call] = await tx.select({ path: calls.path, generation: calls.generation }).from(calls).where(mine).limit(1);
    const live =
      call && state && state.active && state.organizationId === input.organizationId && call.generation === state.generation;
    if (!live) throw new InstallationGatewayError(404, "NOT_FOUND", "No delivered call with this id.");
    // What is stored is the validated answer serialized again, never the text sent.
    let answer: { status: number; body: string };
    if (Buffer.byteLength(JSON.stringify(input.body)) > ANSWER_MAX_BODY)
      answer = { status: 502, body: gatewayErrorBody("ANSWER_TOO_LARGE") };
    else {
      const validated = contractAnswer(call.path, input.status, input.body);
      answer =
        validated === null
          ? { status: 502, body: gatewayErrorBody("ANSWER_REFUSED") }
          : { status: input.status, body: validated };
    }
    const updated = await tx
      .update(calls)
      .set({ status: "answered", answerStatus: answer.status, answerBody: answer.body, answeredAt: now })
      .where(
        and(mine, eq(calls.status, "delivered"), gte(calls.deliveredAt, new Date(now.getTime() - DELIVERED_MAX_MS))),
      )
      .returning({ id: calls.id });
    if (updated.length === 0) throw new InstallationGatewayError(404, "NOT_FOUND", "No delivered call with this id.");
  });
}

/**
 * The installation turned control off: end exactly the generation it names. When that generation is active with that
 * control id, it ends now: no more calls are admitted, queued calls expire and delivered ones end as `unknown`. An older
 * generation, or the same one already ended, changes nothing (it was already replaced or ended). A newer generation, or
 * the current one under another control id, is a conflict: `off` never ends a generation the caller does not hold.
 */
export async function endGatewayControl(input: {
  organizationId: string;
  localInstallationId: string;
  controlId: string;
  generation: number;
}): Promise<void> {
  if (!isGeneration(input.generation))
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "generation must be a positive integer.");
  await db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const state = await readState(tx, input.localInstallationId);
    const current = state && state.organizationId === input.organizationId ? state.generation : 0;
    if (input.generation < current) return;
    if (input.generation > current || !state)
      throw new InstallationGatewayError(409, "CONFLICT", "This generation was never activated for this installation.");
    if (!state.active) return;
    if (state.controlId !== input.controlId)
      throw new InstallationGatewayError(409, "CONFLICT", "Another control holds this generation.");
    await tx
      .update(schema.installationGatewayState)
      .set({ active: false, controlId: null })
      .where(eq(schema.installationGatewayState.localInstallationId, input.localInstallationId));
    await endOtherGenerations(tx, input.localInstallationId, null);
  });
}

/**
 * A member queues a call. Refused unless the installation is active in the organization and its active generation
 * polled within `LINK_FRESH_MS` (a generation that never polled admits nothing): nothing waits for a relay that is not
 * there. The call is tied to that generation and its control id.
 */
export async function queueGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  memberUserId: string;
  call: GatewayCallInput;
  now?: Date;
}): Promise<{ id: string }> {
  const call = validateGatewayCall(input.call);
  return db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const now = await lockedNow(tx, input.now);
    const [row] = await tx
      .select({ state: schema.installationGatewayState })
      .from(schema.installationGatewayState)
      .innerJoin(
        schema.localInstallations,
        eq(schema.localInstallations.id, schema.installationGatewayState.localInstallationId),
      )
      .where(
        and(
          eq(schema.installationGatewayState.localInstallationId, input.localInstallationId),
          eq(schema.installationGatewayState.organizationId, input.organizationId),
          eq(schema.localInstallations.organizationId, input.organizationId),
          eq(schema.localInstallations.status, "active"),
        ),
      )
      .limit(1);
    const state = row?.state;
    const fresh =
      state?.active &&
      state.controlId !== null &&
      state.lastPollAt !== null &&
      now.getTime() - state.lastPollAt.getTime() <= LINK_FRESH_MS;
    if (!state || !fresh || state.controlId === null)
      throw new InstallationGatewayError(
        409,
        "CONFLICT",
        "This installation is not connected with Console control on. Its owner turns it on with `ravi console control on`.",
      );
    const [inserted] = await tx
      .insert(schema.installationGatewayCalls)
      .values({
        organizationId: input.organizationId,
        localInstallationId: input.localInstallationId,
        generation: state.generation,
        controlId: state.controlId,
        memberUserId: input.memberUserId,
        method: call.method,
        path: call.path,
        body: call.body ?? null,
        createdAt: now,
      })
      .returning({ id: schema.installationGatewayCalls.id });
    return { id: inserted!.id };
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
 * call past its deadline is ended here too (expired, or unknown once delivered), so its state never stays pending. The
 * write takes the installation's lock, like every other write of its calls.
 */
export async function readGatewayCall(input: {
  organizationId: string;
  localInstallationId: string;
  memberUserId: string;
  callId: string;
  now?: Date;
}): Promise<GatewayCallState> {
  const calls = schema.installationGatewayCalls;
  const mine = and(
    eq(calls.id, input.callId),
    eq(calls.organizationId, input.organizationId),
    eq(calls.localInstallationId, input.localInstallationId),
    eq(calls.memberUserId, input.memberUserId),
  );
  const row = await db.transaction(async (tx) => {
    await lockInstallationGateway(tx, input.localInstallationId);
    const now = await lockedNow(tx, input.now);
    await endOverdue(tx, input.localInstallationId, now, eq(calls.id, input.callId));
    const [found] = await tx.select().from(calls).where(mine).limit(1);
    return found;
  });
  if (!row) throw new InstallationGatewayError(404, "NOT_FOUND", "No such call.");
  if (row.status === "answered") return { state: "answered", status: row.answerStatus ?? 502, body: row.answerBody ?? "" };
  if (row.status === "expired") return { state: "expired" };
  if (row.status === "unknown") return { state: "unknown" };
  return { state: "pending" };
}
