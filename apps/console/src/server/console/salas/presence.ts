import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, exists, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { CLI_ACTOR_CONTACT_HEADER } from "@/server/cli/actor";
import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { readJsonBody } from "@/server/cli/http";
import { canAccessProject } from "@/server/console/project-access";
import { db, schema } from "@/server/db";
import { isRateLimited } from "@/server/security/rate-limit";
import { SALAS_ROOM_LINK_PATTERN } from "@/shared/salas/contract";
import { salasFeatureEnabledFor } from "./access";

export const CONTROL_TIMEOUT_MS = 1500;
export const OBSERVE_INTERVAL_MS = 500;
const input = z.strictObject({ link: z.string().max(2048) });

const {
  salasRoomRequests: requests,
  salasRoomRuns: runs,
  pageSites: sites,
  projects,
  localInstallations: installs,
  raviActorBindings: bindings,
} = schema;

const missing = () => cliApiError(404, "NOT_FOUND");

export async function roomLink(request: Request) {
  const parsed = input.safeParse(await readJsonBody(request, randomUUID(), { maxBytes: 4096 }));
  if (!parsed.success || !SALAS_ROOM_LINK_PATTERN.test(parsed.data.link)) throw cliApiError(400, "PAYLOAD_INVALID");
  return parsed.data.link;
}

// Authenticate on both sides of slow operations (launch and observation). Never fall back to
// the login owner when the daemon did not identify a contact, including for the owner's own turn.
export async function authorizeRoom(request: Request, link: string, access: "read" | "write" | "recheck-write" = "read") {
  const contactId = request.headers.get(CLI_ACTOR_CONTACT_HEADER)?.trim();
  if (!contactId) throw cliApiError(403, "CONTACT_REQUIRED");
  // The first write records the delegation. Re-reading it must still enforce
  // both write checks without attributing a second operation to the person.
  const auth = await authenticateCliRequest(request, randomUUID(), {
    access: access === "write" ? "write" : "read",
    touch: false,
  });
  const needsWrite = access !== "read";
  if (!auth.scopes.includes("console.projects.read") || (needsWrite && !auth.scopes.includes("console.salas.write")))
    throw cliApiError(403, "PROJECT_ACCESS_DENIED");
  const installationId = auth.localInstallation.id;
  const organizationId = auth.organization.id;
  const requestId = SALAS_ROOM_LINK_PATTERN.exec(link)?.[1];
  if (!requestId) throw missing();

  const principal = {
    requestId,
    organizationId,
    installationId,
    contactId,
    userId: auth.user.id,
    executorId: auth.delegation?.executor.user.id ?? auth.user.id,
  };
  const [row] = await activeRequest(principal);
  if (
    !row ||
    link !== `https://${row.host}/salas/${requestId}` ||
    !(await canAccessProject(auth, row.projectId, "read")) ||
    (needsWrite && !(await canAccessProject(auth, row.projectId, "write"))) ||
    !(await salasFeatureEnabledFor({ organizationId, role: auth.membership.role }))
  )
    throw missing();

  return { ...principal, bindingId: row.bindingId, projectId: row.projectId, host: row.host };
}

type Principal = {
  requestId: string;
  organizationId: string;
  installationId: string;
  contactId: string;
  userId: string;
  executorId: string;
};

function activeRequest({ requestId, organizationId, installationId, contactId, userId, executorId }: Principal) {
  // Re-read the binding even for the executor's own contact (delegation is null in that case).
  return db
    .select({ projectId: requests.projectId, host: sites.defaultHostname, bindingId: bindings.id })
    .from(requests)
    .innerJoin(projects, and(eq(projects.id, requests.projectId), eq(projects.organizationId, organizationId)))
    .innerJoin(
      sites,
      and(
        eq(sites.id, requests.pageSiteId),
        eq(sites.projectId, projects.id),
        eq(sites.organizationId, organizationId),
      ),
    )
    .innerJoin(
      installs,
      and(
        eq(installs.id, installationId),
        eq(installs.organizationId, organizationId),
        eq(installs.userId, executorId),
      ),
    )
    .innerJoin(
      bindings,
      and(
        eq(bindings.installationId, installs.id),
        eq(bindings.organizationId, organizationId),
        eq(bindings.contactId, contactId),
        eq(bindings.consoleUserId, userId),
        eq(bindings.linkedBy, userId),
      ),
    )
    .where(
      and(
        eq(requests.id, requestId),
        eq(requests.organizationId, organizationId),
        eq(requests.requestedByUserId, userId),
        eq(requests.status, "requested"),
        eq(sites.status, "active"),
        eq(projects.status, "active"),
        eq(installs.subjectType, "user"),
        eq(installs.status, "active"),
        eq(installs.installState, "live"),
        isNull(installs.revokedAt),
        isNull(installs.decommissionedAt),
        eq(bindings.status, "active"),
        isNull(bindings.revokedAt),
      ),
    )
    .limit(1);
}

// Recheck the durable scope in the lease UPDATE itself, without retaining a bearer.
export function activeRunOrigin(scope: RoomScope) {
  const origin = activeRequest(scope).as("origin");
  return exists(
    db
      .select({ id: origin.bindingId })
      .from(origin)
      .where(
        and(eq(origin.bindingId, scope.bindingId), eq(origin.projectId, scope.projectId), eq(origin.host, scope.host)),
      ),
  );
}

export type RoomScope = Awaited<ReturnType<typeof authorizeRoom>>;

export function runScope(scope: RoomScope) {
  return and(
    eq(runs.requestId, scope.requestId),
    eq(runs.installationId, scope.installationId),
    eq(runs.bindingId, scope.bindingId),
    isNull(runs.closedAt),
  );
}

export const unexpired = sql`${runs.observedAt} > clock_timestamp() - interval '5 seconds'`;

// Use Postgres time on both hosts, preserving microseconds. Only an observation STARTED after
// the lookup counts. A dead observer cannot answer even in the last five seconds of its lease.
export async function observationTime() {
  const [row] = await db.execute<{ at: string }>(sql`select clock_timestamp()::text as at`);
  if (!row) throw missing();
  return row.at;
}

export async function resolveSalasRoom(request: Request) {
  const link = await roomLink(request);
  const scope = await authorizeRoom(request, link);
  if (isRateLimited({ key: `salas:resolve:${scope.installationId}:${scope.bindingId}`, limit: 120, windowMs: 60_000 }))
    throw cliApiError(429, "RATE_LIMITED");
  const since = await observationTime();
  const [live] = await db
    .select({ roomId: runs.roomId })
    .from(runs)
    .where(and(runScope(scope), unexpired));
  if (!live) throw missing();

  const current = and(runScope(scope), eq(runs.roomId, live.roomId), unexpired);
  const fresh = sql<boolean>`${runs.observedAt} > ${since}::timestamptz`;
  // An in-flight read cannot qualify. Allow two full socket timeouts and the pause between them.
  const deadline = performance.now() + 2 * CONTROL_TIMEOUT_MS + OBSERVE_INTERVAL_MS + 500;
  while (!request.signal.aborted && performance.now() < deadline) {
    await delay(250);
    if (request.signal.aborted) throw missing();
    const [observation] = await db.select({ fresh }).from(runs).where(current);
    if (!observation) throw missing();
    if (!observation.fresh) continue;
    const renewed = await authorizeRoom(request, link);
    if (renewed.bindingId !== scope.bindingId || renewed.projectId !== scope.projectId) throw missing();
    const [room] = await db
      .select({
        requestId: runs.requestId,
        roomId: runs.roomId,
        roomName: runs.roomName,
        startedAt: runs.startedAt,
      })
      .from(runs)
      .where(and(current, fresh));
    if (!room?.roomName || !room.startedAt) throw missing();
    return room;
  }
  throw missing();
}
