// Salas services: a member's own agent profiles and room requests (`.ravi/specs/console/salas/SPEC.md`).
//
// What this file does not do, on purpose: it opens no room, starts no service, records no usage and emits no event.
// A profile is a description; nothing here provisions an agent or links one to an installation. A request is a row
// with the status `requested`.
//
// Every write runs in one transaction that holds an advisory lock on (project, member) and a share lock on the project
// row: the idempotency lookup, the limit count, the write, its idempotency record and its audit event commit or roll
// back together, and a project that moves to another organization takes every committed write with it.

import { createHash } from "node:crypto";

import { and, asc, eq, sql } from "drizzle-orm";
import type { z } from "zod";

import { ConsoleApiError } from "@/server/console/api-error";
import { db, schema } from "@/server/db";
import {
  SALAS_LIMITS,
  SALAS_ROOM_LINK_PATTERN,
  SALAS_ROOM_REQUEST_STATUS,
  salasAgentsCreateInputSchema,
  salasAgentsUpdateInputSchema,
  salasRoomRequestsGetInputSchema,
  salasRoomsRequestInputSchema,
  type SalasAgentsListOutput,
  type SalasAgentWriteOutput,
  type SalasRoomRequest,
  type SalasRoomsRequestOutput,
} from "@/shared/salas/contract";

import type { SalasCaller } from "./context";

type SalasTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const SALAS_OPERATIONS = {
  agentsCreate: "salas.agents.create",
  agentsUpdate: "salas.agents.update",
  roomsRequest: "salas.rooms.request",
} as const;

type SalasOperation = (typeof SALAS_OPERATIONS)[keyof typeof SALAS_OPERATIONS];

function salasError(status: number, error: string): ConsoleApiError {
  return new ConsoleApiError(status, { error });
}

/** Parses with the contract schema; anything it refuses is `400 payload_invalid`. */
function parseInput<T extends z.ZodType>(inputSchema: T, input: unknown): z.output<T> {
  const result = inputSchema.safeParse(input ?? {});
  if (!result.success) throw salasError(400, "payload_invalid");
  return result.data;
}

function stableJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

/** sha256 (hex) of the operation and the parsed request; the idempotency key is not part of it. */
export function salasRequestHash(operation: SalasOperation, request: Record<string, unknown>): string {
  const { idempotencyKey: _key, ...rest } = request;
  return createHash("sha256").update(stableJson({ operation, request: rest })).digest("hex");
}

/** Serializes the member's writes in the project until the transaction ends. */
async function lockMemberScope(tx: SalasTx, caller: SalasCaller) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`salas:${caller.projectId}:${caller.userId}`}::text))`);
}

/**
 * The project belongs to the caller's organization, and keeps belonging to it until this transaction ends.
 *
 * A project can move to another organization (`admin/projects.ts`): the move updates the project row and then every
 * project-scoped table, Salas' three among them. The share lock on the project row is what orders a write against a
 * move. A move that starts later waits for this transaction and then carries what it wrote; a move already under
 * way makes this read wait for it and then find the project in another organization, so nothing is written under
 * the old one. Share locks do not conflict with each other: writes of different members go on in parallel.
 */
async function lockProjectScope(tx: SalasTx, caller: SalasCaller) {
  const [project] = await tx
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(and(eq(schema.projects.id, caller.projectId), eq(schema.projects.organizationId, caller.organizationId)))
    .limit(1)
    .for("share");
  if (!project) throw salasError(404, "not_found");
}

type StoredOperation = { targetId: string; resultVersion: number | null };

/**
 * The record of an earlier write with this key, if any. The same request is a replay; a different request under the
 * same key is `409 idempotency_conflict`.
 */
async function findReplay(
  tx: SalasTx,
  caller: SalasCaller,
  operation: SalasOperation,
  idempotencyKey: string,
  requestHash: string,
): Promise<StoredOperation | null> {
  const [prior] = await tx
    .select({
      requestHash: schema.salasOperations.requestHash,
      targetId: schema.salasOperations.targetId,
      resultVersion: schema.salasOperations.resultVersion,
    })
    .from(schema.salasOperations)
    .where(
      and(
        eq(schema.salasOperations.projectId, caller.projectId),
        eq(schema.salasOperations.userId, caller.userId),
        eq(schema.salasOperations.operation, operation),
        eq(schema.salasOperations.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  if (!prior) return null;
  if (prior.requestHash !== requestHash) throw salasError(409, "idempotency_conflict");
  return { targetId: prior.targetId, resultVersion: prior.resultVersion };
}

async function recordWrite(
  tx: SalasTx,
  caller: SalasCaller,
  write: {
    operation: SalasOperation;
    idempotencyKey: string;
    requestHash: string;
    targetType: "salas_agent_profile" | "salas_room_request";
    targetId: string;
    resultVersion: number | null;
    /** Names of what changed and versions only; never a value. */
    metadata: Record<string, unknown>;
  },
) {
  await tx.insert(schema.salasOperations).values({
    organizationId: caller.organizationId,
    projectId: caller.projectId,
    userId: caller.userId,
    operation: write.operation,
    idempotencyKey: write.idempotencyKey,
    requestHash: write.requestHash,
    targetId: write.targetId,
    resultVersion: write.resultVersion,
  });
  await tx.insert(schema.auditEvents).values({
    organizationId: caller.organizationId,
    projectId: caller.projectId,
    actorType: "user",
    actorId: caller.userId,
    targetType: write.targetType,
    targetId: write.targetId,
    action: write.operation,
    requestId: caller.requestId,
    metadataJson: { surface: caller.surface, pageSiteId: caller.pageSiteId, ...write.metadata },
  });
}

function agentWriteReplay(prior: StoredOperation): SalasAgentWriteOutput {
  if (prior.resultVersion == null) throw new Error("A Salas profile write was recorded without its version.");
  return { agentId: prior.targetId, version: prior.resultVersion };
}

/** The caller's own profiles in the project, oldest first. */
export async function listAgentProfiles(caller: SalasCaller): Promise<SalasAgentsListOutput> {
  const items = await db
    .select({ agentId: schema.salasAgentProfiles.id, version: schema.salasAgentProfiles.version })
    .from(schema.salasAgentProfiles)
    .where(
      and(
        eq(schema.salasAgentProfiles.projectId, caller.projectId),
        eq(schema.salasAgentProfiles.organizationId, caller.organizationId),
        eq(schema.salasAgentProfiles.ownerUserId, caller.userId),
      ),
    )
    .orderBy(asc(schema.salasAgentProfiles.createdAt), asc(schema.salasAgentProfiles.id))
    .limit(SALAS_LIMITS.agentProfilesPerOwner);
  return { items };
}

/** Creates a profile owned by the caller, at version 1. */
export async function createAgentProfile(caller: SalasCaller, input: unknown): Promise<SalasAgentWriteOutput> {
  const parsed = parseInput(salasAgentsCreateInputSchema, input);
  const operation = SALAS_OPERATIONS.agentsCreate;
  const requestHash = salasRequestHash(operation, parsed);
  return db.transaction(async (tx) => {
    await lockMemberScope(tx, caller);
    await lockProjectScope(tx, caller);
    const prior = await findReplay(tx, caller, operation, parsed.idempotencyKey, requestHash);
    if (prior) return agentWriteReplay(prior);

    const [count] = await tx
      .select({ owned: sql<number>`count(*)::int` })
      .from(schema.salasAgentProfiles)
      .where(and(eq(schema.salasAgentProfiles.projectId, caller.projectId), eq(schema.salasAgentProfiles.ownerUserId, caller.userId)));
    if (!count || count.owned >= SALAS_LIMITS.agentProfilesPerOwner) throw salasError(409, "limit_exceeded");

    const [created] = await tx
      .insert(schema.salasAgentProfiles)
      .values({
        organizationId: caller.organizationId,
        projectId: caller.projectId,
        ownerUserId: caller.userId,
        name: parsed.name,
        voice: parsed.voice,
        persona: parsed.persona,
      })
      .returning({ id: schema.salasAgentProfiles.id, version: schema.salasAgentProfiles.version });
    if (!created) throw new Error("The Salas profile insert returned no row.");
    await recordWrite(tx, caller, {
      operation,
      idempotencyKey: parsed.idempotencyKey,
      requestHash,
      targetType: "salas_agent_profile",
      targetId: created.id,
      resultVersion: created.version,
      metadata: { version: created.version },
    });
    return { agentId: created.id, version: created.version };
  });
}

/**
 * Changes the caller's own profile. `expectedVersion` must be the stored version (`409 version_conflict` otherwise);
 * the write adds 1. A profile of someone else, or of another project, is `404 not_found`, as one that does not exist.
 */
export async function updateAgentProfile(caller: SalasCaller, input: unknown): Promise<SalasAgentWriteOutput> {
  const parsed = parseInput(salasAgentsUpdateInputSchema, input);
  const operation = SALAS_OPERATIONS.agentsUpdate;
  const requestHash = salasRequestHash(operation, parsed);
  return db.transaction(async (tx) => {
    await lockMemberScope(tx, caller);
    await lockProjectScope(tx, caller);
    const prior = await findReplay(tx, caller, operation, parsed.idempotencyKey, requestHash);
    if (prior) return agentWriteReplay(prior);

    const [profile] = await tx
      .select({ id: schema.salasAgentProfiles.id, version: schema.salasAgentProfiles.version })
      .from(schema.salasAgentProfiles)
      .where(
        and(
          eq(schema.salasAgentProfiles.id, parsed.agentId),
          eq(schema.salasAgentProfiles.projectId, caller.projectId),
          eq(schema.salasAgentProfiles.organizationId, caller.organizationId),
          eq(schema.salasAgentProfiles.ownerUserId, caller.userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!profile) throw salasError(404, "not_found");
    if (profile.version !== parsed.expectedVersion) throw salasError(409, "version_conflict");

    const changed = (["name", "voice", "persona"] as const).filter((field) => parsed[field] !== undefined);
    const [updated] = await tx
      .update(schema.salasAgentProfiles)
      .set({
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.voice !== undefined ? { voice: parsed.voice } : {}),
        ...(parsed.persona !== undefined ? { persona: parsed.persona } : {}),
        version: profile.version + 1,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.salasAgentProfiles.id, profile.id), eq(schema.salasAgentProfiles.version, profile.version)))
      .returning({ id: schema.salasAgentProfiles.id, version: schema.salasAgentProfiles.version });
    if (!updated) throw salasError(409, "version_conflict");
    await recordWrite(tx, caller, {
      operation,
      idempotencyKey: parsed.idempotencyKey,
      requestHash,
      targetType: "salas_agent_profile",
      targetId: updated.id,
      resultVersion: updated.version,
      metadata: { version: updated.version, changed },
    });
    return { agentId: updated.id, version: updated.version };
  });
}

/** Records the caller's request for a room. Nothing else happens: the request is born `requested` and stays there. */
export async function requestRoom(caller: SalasCaller, input: unknown): Promise<SalasRoomsRequestOutput> {
  const parsed = parseInput(salasRoomsRequestInputSchema, input);
  const operation = SALAS_OPERATIONS.roomsRequest;
  const requestHash = salasRequestHash(operation, parsed);
  return db.transaction(async (tx) => {
    await lockMemberScope(tx, caller);
    await lockProjectScope(tx, caller);
    const prior = await findReplay(tx, caller, operation, parsed.idempotencyKey, requestHash);
    const sites = schema.pageSites;
    const [site] = await tx
      .select({ host: sites.defaultHostname })
      .from(sites)
      .where(and(
        eq(sites.id, caller.pageSiteId),
        eq(sites.organizationId, caller.organizationId),
        eq(sites.projectId, caller.projectId),
        eq(sites.status, "active"),
      ))
      .for("share");
    if (!site) throw salasError(404, "not_found");
    const output = (requestId: string): SalasRoomsRequestOutput => {
      const link = `https://${site.host}/salas/${requestId}`;
      if (!SALAS_ROOM_LINK_PATTERN.test(link) || link.length > 2048) throw salasError(404, "not_found");
      return { requestId, status: SALAS_ROOM_REQUEST_STATUS, link };
    };
    if (prior) {
      const requests = schema.salasRoomRequests;
      const [original] = await tx
        .select({ id: requests.id })
        .from(requests)
        .where(and(
          eq(requests.id, prior.targetId),
          eq(requests.organizationId, caller.organizationId),
          eq(requests.projectId, caller.projectId),
          eq(requests.requestedByUserId, caller.userId),
          eq(requests.pageSiteId, caller.pageSiteId),
        ));
      if (!original) throw salasError(409, "idempotency_conflict");
      return output(original.id);
    }

    const [count] = await tx
      .select({ requested: sql<number>`count(*)::int` })
      .from(schema.salasRoomRequests)
      .where(and(eq(schema.salasRoomRequests.projectId, caller.projectId), eq(schema.salasRoomRequests.requestedByUserId, caller.userId)));
    if (!count || count.requested >= SALAS_LIMITS.roomRequestsPerMember) throw salasError(409, "limit_exceeded");

    const [created] = await tx
      .insert(schema.salasRoomRequests)
      .values({
        organizationId: caller.organizationId,
        projectId: caller.projectId,
        requestedByUserId: caller.userId,
        pageSiteId: caller.pageSiteId,
        title: parsed.title,
        status: SALAS_ROOM_REQUEST_STATUS,
      })
      .returning({ id: schema.salasRoomRequests.id });
    if (!created) throw new Error("The Salas room request insert returned no row.");
    await recordWrite(tx, caller, {
      operation,
      idempotencyKey: parsed.idempotencyKey,
      requestHash,
      targetType: "salas_room_request",
      targetId: created.id,
      resultVersion: null,
      metadata: { status: SALAS_ROOM_REQUEST_STATUS },
    });
    return output(created.id);
  });
}

/** The caller's own request. A request of someone else, or of another project, is `404 not_found`. */
export async function getRoomRequest(caller: SalasCaller, input: unknown): Promise<SalasRoomRequest> {
  const parsed = parseInput(salasRoomRequestsGetInputSchema, input);
  const [row] = await db
    .select()
    .from(schema.salasRoomRequests)
    .where(
      and(
        eq(schema.salasRoomRequests.id, parsed.requestId),
        eq(schema.salasRoomRequests.projectId, caller.projectId),
        eq(schema.salasRoomRequests.organizationId, caller.organizationId),
        eq(schema.salasRoomRequests.requestedByUserId, caller.userId),
      ),
    )
    .limit(1);
  if (!row) throw salasError(404, "not_found");
  return { requestId: row.id, title: row.title, status: SALAS_ROOM_REQUEST_STATUS, createdAt: row.createdAt.getTime() };
}
