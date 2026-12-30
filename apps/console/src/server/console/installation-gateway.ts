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
 */
import { and, asc, eq, lt, ne, or } from "drizzle-orm";
import { db, schema } from "@/server/db";
import readPaths from "./installation-gateway-reads.json";

export const LINK_FRESH_MS = 60_000;
export const CALL_MAX_AGE_MS = 120_000;
export const NEXT_WAIT_MAX_SECONDS = 25;
export const CALL_MAX_BODY = 65_536;
export const ANSWER_MAX_BODY = 8 * 1024 * 1024;

/**
 * Console control is read-only in this slice: a call is queued only for a gateway command the installation reads with
 * (`installation-gateway-reads.json`, generated from the installation's own allowlist and checked against it by a test).
 * The installation refuses anything else again on its side.
 */
const READ_PATHS: ReadonlySet<string> = new Set(readPaths as string[]);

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

/** Same shape rule the installation applies; checked here so a malformed call never waits in the queue. */
export function validateGatewayCall(input: GatewayCallInput): GatewayCallInput {
  if (input.method !== "POST") throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "Gateway calls are POST.");
  if (
    typeof input.path !== "string" ||
    input.path.length > 4096 ||
    !input.path.startsWith("/api/v1/") ||
    /[\r\n#\\]|\/\/|\/\.\.?(\/|$|\?)/.test(input.path)
  )
    throw new InstallationGatewayError(400, "PAYLOAD_INVALID", "Path must be a gateway path under /api/v1/.");
  if (input.body !== undefined && Buffer.byteLength(input.body) > CALL_MAX_BODY)
    throw new InstallationGatewayError(413, "PAYLOAD_INVALID", "Request body too large.");
  if (!READ_PATHS.has(input.path.split("?")[0]!))
    throw new InstallationGatewayError(
      403,
      "PAYLOAD_INVALID",
      "Console control is read-only: this command is not available through it.",
    );
  return input;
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

/** The installation's answer to a call it was delivered. Anything else (another installation, answered twice) is refused. */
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
  if (Buffer.byteLength(input.body) > ANSWER_MAX_BODY)
    throw new InstallationGatewayError(413, "PAYLOAD_INVALID", "Answer too large.");
  const calls = schema.installationGatewayCalls;
  const updated = await db
    .update(calls)
    .set({ status: "answered", answerStatus: input.status, answerBody: input.body, answeredAt: input.now ?? new Date() })
    .where(
      and(
        eq(calls.id, input.callId),
        eq(calls.organizationId, input.organizationId),
        eq(calls.localInstallationId, input.localInstallationId),
        eq(calls.status, "delivered"),
      ),
    )
    .returning({ id: calls.id });
  if (updated.length === 0) throw new InstallationGatewayError(404, "NOT_FOUND", "No delivered call with this id.");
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
  | { state: "answered"; status: number; body: string };

/** The state of a call, only for a member of the same organization who queued it. */
export async function readGatewayCall(input: {
  organizationId: string;
  memberUserId: string;
  callId: string;
  now?: Date;
}): Promise<GatewayCallState> {
  const calls = schema.installationGatewayCalls;
  const [row] = await db
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.id, input.callId),
        eq(calls.organizationId, input.organizationId),
        eq(calls.memberUserId, input.memberUserId),
      ),
    )
    .limit(1);
  if (!row) throw new InstallationGatewayError(404, "NOT_FOUND", "No such call.");
  if (row.status === "answered") return { state: "answered", status: row.answerStatus ?? 502, body: row.answerBody ?? "" };
  const now = (input.now ?? new Date()).getTime();
  if (row.status === "expired" || (row.status === "queued" && row.createdAt.getTime() < now - CALL_MAX_AGE_MS))
    return { state: "expired" };
  return { state: "pending" };
}

/** Old queued calls nobody picked up become expired; kept for the audit trail. */
export async function expireStaleGatewayCalls(now = new Date()): Promise<void> {
  const calls = schema.installationGatewayCalls;
  await db
    .update(calls)
    .set({ status: "expired" })
    .where(and(eq(calls.status, "queued"), lt(calls.createdAt, new Date(now.getTime() - CALL_MAX_AGE_MS))));
}
