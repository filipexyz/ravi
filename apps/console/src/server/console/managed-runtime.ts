import { and, eq, notInArray } from "drizzle-orm";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

const MIN_CONTROL_TOKEN_LENGTH = 24;
const DEFAULT_LEASE_TTL_SECONDS = 15 * 60;
const MAX_LEASE_TTL_SECONDS = 24 * 60 * 60;
const TERMINAL_EVENT_TYPES = new Set([
  "turn.complete",
  "turn.failed",
  "runtime.completed",
  "runtime.failed",
  "sandbox.completed",
  "sandbox.failed",
]);

const jsonRecordSchema = z.record(z.string(), z.unknown()).default({});
const uuidSchema = z.string().uuid();
const optionalUuidSchema = uuidSchema.nullish().transform((value) => value ?? null);

const runtimeHostStatusSchema = z.enum([
  "provisioning",
  "active",
  "degraded",
  "draining",
  "disabled",
]);

const runtimeImageStatusSchema = z.enum([
  "building",
  "active",
  "deprecated",
  "disabled",
]);

const runtimeLeaseStatusSchema = z.enum([
  "requested",
  "assigned",
  "booting",
  "running",
  "draining",
  "completed",
  "failed",
  "expired",
  "revoked",
]);

const managedRuntimeEventSeveritySchema = z.enum([
  "debug",
  "info",
  "warning",
  "error",
]);

const runtimeHostRegistrationSchema = z.object({
  capacity: jsonRecordSchema.optional(),
  displayName: z.string().trim().min(1).max(160),
  environment: z.enum(["development", "preview", "production"]).default("development"),
  health: jsonRecordSchema.optional(),
  hostname: z.string().trim().min(1).max(240),
  placementClasses: z.array(z.string().trim().min(1).max(80)).max(40).default([]),
  provider: z.string().trim().min(1).max(80),
  region: z.string().trim().min(1).max(80).nullable().optional(),
  status: runtimeHostStatusSchema.default("active"),
});

const runtimeHostHeartbeatSchema = z.object({
  capacity: jsonRecordSchema.optional(),
  health: jsonRecordSchema.optional(),
  hostId: uuidSchema.optional(),
  hostname: z.string().trim().min(1).max(240).optional(),
  placementClasses: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  status: runtimeHostStatusSchema.default("active"),
}).refine((value) => value.hostId || value.hostname, {
  message: "hostId or hostname is required",
});

const runtimeImageRegistrationSchema = z.object({
  architecture: z.string().trim().min(1).max(40),
  baseOs: z.string().trim().min(1).max(120),
  digest: z.string().trim().min(1).max(240),
  kernelRef: z.string().trim().min(1).max(240),
  name: z.string().trim().min(1).max(160),
  providerSupport: jsonRecordSchema.optional(),
  rootfsRef: z.string().trim().min(1).max(240),
  status: runtimeImageStatusSchema.default("active"),
  version: z.string().trim().min(1).max(120),
});

const runtimeLeaseRequestSchema = z.object({
  agentId: z.string().trim().min(1).max(160).nullable().optional(),
  hostId: optionalUuidSchema.optional(),
  imageId: uuidSchema,
  leaseTtlSeconds: z.number().int().min(30).max(MAX_LEASE_TTL_SECONDS).default(DEFAULT_LEASE_TTL_SECONDS),
  limits: jsonRecordSchema.optional(),
  managedRuntimeInstanceId: optionalUuidSchema.optional(),
  organizationId: uuidSchema,
  placement: z.literal("cloud").default("cloud"),
  projectId: optionalUuidSchema.optional(),
  runtimeModel: z.string().trim().min(1).max(160).nullable().optional(),
  runtimeProvider: z.string().trim().min(1).max(80),
  safeMetadata: jsonRecordSchema.optional(),
  sessionKey: z.string().trim().min(1).max(512).nullable().optional(),
});

const runtimeLeaseClaimSchema = z.object({
  hostId: uuidSchema,
  leaseToken: z.string().trim().min(1),
  sandboxId: z.string().trim().min(1).max(160).nullable().optional(),
});

const runtimeLeaseValidateSchema = z.object({
  leaseToken: z.string().trim().min(1),
  sandboxId: z.string().trim().min(1).max(160).nullable().optional(),
});

const runtimeLeaseRevokeSchema = z.object({
  failureCode: z.string().trim().min(1).max(120).nullable().optional(),
  leaseId: uuidSchema,
});

const managedRuntimeEventInputSchema = z.object({
  eventType: z.string().trim().min(1).max(160),
  safePayload: jsonRecordSchema.optional(),
  sequence: z.number().int().positive(),
  severity: managedRuntimeEventSeveritySchema.default("info"),
  sourceEventId: z.string().trim().min(1).max(240).nullable().optional(),
});

const managedRuntimeEventsIngestSchema = z.object({
  events: z.array(managedRuntimeEventInputSchema).min(1).max(500),
  leaseToken: z.string().trim().min(1),
  sandboxId: z.string().trim().min(1).max(160).nullable().optional(),
});

export class ManagedRuntimeError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
    this.name = "ManagedRuntimeError";
  }
}

export type RuntimeLeaseBootstrap = {
  imageRef: string;
  lease: RuntimeLeaseView;
  managedRuntimeSessionId: string;
  version: 1;
};

export type RuntimeLeaseView = {
  id: string;
  organizationId: string;
  projectId: string | null;
  agentId: string | null;
  sessionKey: string | null;
  managedRuntimeInstanceId: string | null;
  runtimeProvider: string;
  runtimeModel: string | null;
  placement: string;
  hostId: string | null;
  imageId: string;
  sandboxId: string | null;
  status: string;
  leaseExpiresAt: string;
  limits: JsonRecord;
  safeMetadata: JsonRecord;
};

export function getRuntimeControlToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.RAVI_RUNTIME_CONTROL_TOKEN?.trim();
  return value && value.length >= MIN_CONTROL_TOKEN_LENGTH ? value : null;
}

export function authorizeRuntimeControlRequest(
  request: Request,
  expectedToken = getRuntimeControlToken(),
): boolean {
  if (!expectedToken) return false;
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  const bearer = match?.[1]?.trim();
  if (!bearer || bearer.length !== expectedToken.length) return false;
  return timingSafeEqual(Buffer.from(bearer), Buffer.from(expectedToken));
}

export function generateRuntimeLeaseToken() {
  return `ravi_rlt_${randomBytes(48).toString("base64url")}`;
}

export function hashRuntimeToken(token: string) {
  return `sha256:${createHash("sha256").update(token, "utf8").digest("hex")}`;
}

export async function registerRuntimeHost(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(runtimeHostRegistrationSchema, input.body);
  const now = new Date();
  const [host] = await db
    .insert(schema.runtimeHosts)
    .values({
      provider: parsed.provider,
      displayName: parsed.displayName,
      hostname: parsed.hostname,
      region: parsed.region ?? null,
      environment: parsed.environment,
      status: parsed.status,
      placementClassesJson: parsed.placementClasses,
      capacityJson: toJsonRecord(parsed.capacity),
      healthJson: toJsonRecord(parsed.health),
      lastHeartbeatAt: now,
    })
    .onConflictDoUpdate({
      target: schema.runtimeHosts.hostname,
      set: {
        provider: parsed.provider,
        displayName: parsed.displayName,
        region: parsed.region ?? null,
        environment: parsed.environment,
        status: parsed.status,
        placementClassesJson: parsed.placementClasses,
        capacityJson: toJsonRecord(parsed.capacity),
        healthJson: toJsonRecord(parsed.health),
        lastHeartbeatAt: now,
        updatedAt: now,
      },
    })
    .returning();

  if (!host) throw new ManagedRuntimeError(503, "runtime_host_register_failed");
  return {
    version: 1 as const,
    host: runtimeHostView(host),
  };
}

export async function heartbeatRuntimeHost(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(runtimeHostHeartbeatSchema, input.body);
  const now = new Date();
  const predicates = parsed.hostId
    ? eq(schema.runtimeHosts.id, parsed.hostId)
    : eq(schema.runtimeHosts.hostname, parsed.hostname as string);
  const [host] = await db
    .update(schema.runtimeHosts)
    .set({
      ...(parsed.capacity ? { capacityJson: toJsonRecord(parsed.capacity) } : {}),
      ...(parsed.health ? { healthJson: toJsonRecord(parsed.health) } : {}),
      ...(parsed.placementClasses ? { placementClassesJson: parsed.placementClasses } : {}),
      status: parsed.status,
      lastHeartbeatAt: now,
      updatedAt: now,
    })
    .where(predicates)
    .returning();

  if (!host) throw new ManagedRuntimeError(404, "runtime_host_not_found");
  return {
    version: 1 as const,
    host: runtimeHostView(host),
  };
}

export async function registerRuntimeImage(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(runtimeImageRegistrationSchema, input.body);
  const now = new Date();
  const [image] = await db
    .insert(schema.runtimeImages)
    .values({
      name: parsed.name,
      version: parsed.version,
      architecture: parsed.architecture,
      baseOs: parsed.baseOs,
      providerSupportJson: toJsonRecord(parsed.providerSupport),
      kernelRef: parsed.kernelRef,
      rootfsRef: parsed.rootfsRef,
      digest: parsed.digest,
      status: parsed.status,
    })
    .onConflictDoUpdate({
      target: schema.runtimeImages.digest,
      set: {
        name: parsed.name,
        version: parsed.version,
        architecture: parsed.architecture,
        baseOs: parsed.baseOs,
        providerSupportJson: toJsonRecord(parsed.providerSupport),
        kernelRef: parsed.kernelRef,
        rootfsRef: parsed.rootfsRef,
        status: parsed.status,
        updatedAt: now,
      },
    })
    .returning();

  if (!image) throw new ManagedRuntimeError(503, "runtime_image_register_failed");
  return {
    version: 1 as const,
    image: runtimeImageView(image),
  };
}

export async function requestRuntimeLease(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(runtimeLeaseRequestSchema, input.body);
  await assertRuntimeImageUsable(parsed.imageId);
  if (parsed.hostId) await assertRuntimeHostUsable(parsed.hostId);

  const leaseToken = generateRuntimeLeaseToken();
  const leaseTokenHash = hashRuntimeToken(leaseToken);
  const now = new Date();
  const [lease] = await db
    .insert(schema.runtimeLeases)
    .values({
      organizationId: parsed.organizationId,
      projectId: parsed.projectId ?? null,
      agentId: parsed.agentId ?? null,
      sessionKey: parsed.sessionKey ?? null,
      managedRuntimeInstanceId: parsed.managedRuntimeInstanceId ?? null,
      runtimeProvider: parsed.runtimeProvider,
      runtimeModel: parsed.runtimeModel ?? null,
      placement: parsed.placement,
      hostId: parsed.hostId ?? null,
      imageId: parsed.imageId,
      status: parsed.hostId ? "assigned" : "requested",
      leaseTokenHash,
      leaseExpiresAt: new Date(now.getTime() + parsed.leaseTtlSeconds * 1000),
      limitsJson: toJsonRecord(parsed.limits),
      safeMetadataJson: toJsonRecord(parsed.safeMetadata),
    })
    .returning();

  if (!lease) throw new ManagedRuntimeError(503, "runtime_lease_request_failed");
  return {
    version: 1 as const,
    lease: runtimeLeaseView(lease),
    leaseToken,
  };
}

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Runs `work` on the lease the token names, inside one transaction that holds the lease row's lock. The lease is
 * read after the lock is taken and its usability is decided on that read, so a claim, a validation, an event batch and
 * a revocation never act on a copy another one has already changed. An expiry is stored in the same transaction
 * before the refusal is raised.
 */
async function withLockedLease<T>(
  leaseToken: string,
  options: { allowTerminal?: boolean },
  work: (tx: Executor, lease: typeof schema.runtimeLeases.$inferSelect, now: Date) => Promise<T>,
): Promise<T> {
  const outcome = await db.transaction(async (tx) => {
    const [lease] = await tx
      .select()
      .from(schema.runtimeLeases)
      .where(eq(schema.runtimeLeases.leaseTokenHash, hashRuntimeToken(leaseToken)))
      .limit(1)
      .for("update");
    if (!lease) return { refusal: new ManagedRuntimeError(401, "runtime_lease_invalid") };

    const now = new Date();
    const usability = leaseUsability(lease, now, options);
    if (!usability.ok) {
      if (usability.markExpired) {
        await tx
          .update(schema.runtimeLeases)
          .set({ status: "expired", updatedAt: now })
          .where(eq(schema.runtimeLeases.id, lease.id));
      }
      return { refusal: new ManagedRuntimeError(usability.httpStatus, usability.code) };
    }
    return { value: await work(tx, lease, now) };
  });
  if ("refusal" in outcome) throw outcome.refusal;
  return outcome.value;
}

export async function claimRuntimeLease(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(runtimeLeaseClaimSchema, input.body);
  await assertRuntimeHostUsable(parsed.hostId);
  return withLockedLease(parsed.leaseToken, {}, async (tx, lease, now) => {
    const sandboxId = boundSandboxId(lease.sandboxId, parsed.sandboxId);
    const [updated] = await tx
      .update(schema.runtimeLeases)
      .set({
        hostId: parsed.hostId,
        sandboxId,
        status: "booting",
        claimedAt: lease.claimedAt ?? now,
        updatedAt: now,
      })
      .where(eq(schema.runtimeLeases.id, lease.id))
      .returning();

    if (!updated) throw new ManagedRuntimeError(409, "runtime_lease_claim_failed");
    return {
      version: 1 as const,
      lease: runtimeLeaseView(updated),
    };
  });
}

export async function validateRuntimeLease(input: {
  body: unknown;
  requestId: string;
}): Promise<RuntimeLeaseBootstrap> {
  const parsed = parse(runtimeLeaseValidateSchema, input.body);
  const { updated, session } = await withLockedLease(parsed.leaseToken, {}, async (tx, lease, now) => {
    const sandboxId = boundSandboxId(lease.sandboxId, parsed.sandboxId);
    const [row] = await tx
      .update(schema.runtimeLeases)
      .set({
        sandboxId,
        status: "running",
        startedAt: lease.startedAt ?? now,
        updatedAt: now,
      })
      .where(eq(schema.runtimeLeases.id, lease.id))
      .returning();

    if (!row) throw new ManagedRuntimeError(409, "runtime_lease_validate_failed");
    return { updated: row, session: await ensureManagedRuntimeSessionForLease(row, now, tx) };
  });
  const image = await getRuntimeImage(updated.imageId);

  return {
    version: 1,
    imageRef: `${image.name}:${image.version}@${image.digest}`,
    managedRuntimeSessionId: session.id,
    lease: runtimeLeaseView(updated),
  };
}

/**
 * Revokes a lease. A revoked lease stays revoked (repeating the call returns it unchanged); a lease that already
 * finished or expired keeps the state it finished with.
 */
export async function revokeRuntimeLease(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(runtimeLeaseRevokeSchema, input.body);
  const lease = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(schema.runtimeLeases)
      .where(eq(schema.runtimeLeases.id, parsed.leaseId))
      .limit(1)
      .for("update");
    if (!locked) throw new ManagedRuntimeError(404, "runtime_lease_not_found");
    if (locked.status === "revoked") return locked;
    if ((TERMINAL_LEASE_STATUSES as readonly string[]).includes(locked.status)) {
      throw new ManagedRuntimeError(409, `runtime_lease_${locked.status}`);
    }

    const now = new Date();
    const [revoked] = await tx
      .update(schema.runtimeLeases)
      .set({
        status: "revoked",
        failureCode: parsed.failureCode ?? null,
        revokedAt: now,
        updatedAt: now,
      })
      .where(eq(schema.runtimeLeases.id, locked.id))
      .returning();
    if (!revoked) throw new ManagedRuntimeError(409, "runtime_lease_revoke_failed");
    await updateManagedRuntimeSessionForLease(revoked, now, tx);
    return revoked;
  });
  return {
    version: 1 as const,
    lease: runtimeLeaseView(lease),
  };
}

/**
 * Records event batches for a lease. The lease, its session and the events move together under the lease row lock:
 * a lease that stopped being usable records nothing; a finished lease takes only repeats of events it already has;
 * the events name the lease's own sandbox; and the final status comes from the terminal events this call actually
 * inserted, moving a lease that is not terminal yet.
 */
export async function ingestManagedRuntimeEvents(input: {
  body: unknown;
  requestId: string;
}) {
  const parsed = parse(managedRuntimeEventsIngestSchema, input.body);
  const outcome = await withLockedLease(parsed.leaseToken, { allowTerminal: true }, async (tx, lease, now) => {
    const sandboxId = boundSandboxId(lease.sandboxId, parsed.sandboxId);
    if (sandboxId !== lease.sandboxId) throw new ManagedRuntimeError(409, "runtime_lease_sandbox_unbound");
    const session = await ensureManagedRuntimeSessionForLease(lease, now, tx);

    if (lease.status === "completed" || lease.status === "failed") {
      const known = new Set(
        (
          await tx
            .select({ sourceEventId: schema.managedRuntimeEvents.sourceEventId })
            .from(schema.managedRuntimeEvents)
            .where(eq(schema.managedRuntimeEvents.sessionId, session.id))
        ).map((row) => row.sourceEventId),
      );
      const repeatsOnly = parsed.events.every((event) => event.sourceEventId != null && known.has(event.sourceEventId));
      if (!repeatsOnly) throw new ManagedRuntimeError(409, `runtime_lease_${lease.status}`);
      return { accepted: 0, duplicates: parsed.events.length, finished: undefined, session };
    }

    let accepted = 0;
    let duplicates = 0;
    let insertedTerminal: string | undefined;
    for (const event of parsed.events) {
      const [row] = await tx
        .insert(schema.managedRuntimeEvents)
        .values({
          organizationId: lease.organizationId,
          sessionId: session.id,
          leaseId: lease.id,
          hostId: lease.hostId,
          sandboxId: lease.sandboxId,
          sourceEventId: event.sourceEventId ?? null,
          eventType: event.eventType,
          sequence: event.sequence,
          severity: event.severity,
          safePayloadJson: toJsonRecord(event.safePayload),
        })
        .onConflictDoNothing()
        .returning({ id: schema.managedRuntimeEvents.id });

      if (row) {
        accepted += 1;
        if (!insertedTerminal && TERMINAL_EVENT_TYPES.has(event.eventType)) insertedTerminal = event.eventType;
      } else duplicates += 1;
    }

    let finished: typeof schema.runtimeLeases.$inferSelect | undefined;
    if (insertedTerminal) {
      [finished] = await tx
        .update(schema.runtimeLeases)
        .set({
          status: insertedTerminal.includes("failed") ? "failed" : "completed",
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.runtimeLeases.id, lease.id),
            notInArray(schema.runtimeLeases.status, [...TERMINAL_LEASE_STATUSES]),
          ),
        )
        .returning();
      if (finished) await updateManagedRuntimeSessionForLease(finished, now, tx);
    }
    return { accepted, duplicates, finished, session };
  });

  return {
    version: 1 as const,
    accepted: outcome.accepted,
    duplicates: outcome.duplicates,
    leaseId: outcome.session.leaseId,
    managedRuntimeSessionId: outcome.session.id,
  };
}

function parse<T extends z.ZodTypeAny>(schemaDef: T, value: unknown): z.infer<T> {
  const result = schemaDef.safeParse(value);
  if (!result.success) {
    throw new ManagedRuntimeError(400, "runtime_payload_invalid");
  }
  return result.data;
}

async function assertRuntimeImageUsable(imageId: string) {
  const image = await getRuntimeImage(imageId);
  if (image.status === "disabled" || image.status === "deprecated") {
    throw new ManagedRuntimeError(409, "runtime_image_unavailable");
  }
}

async function assertRuntimeHostUsable(hostId: string) {
  const [host] = await db
    .select()
    .from(schema.runtimeHosts)
    .where(eq(schema.runtimeHosts.id, hostId))
    .limit(1);
  if (!host) throw new ManagedRuntimeError(404, "runtime_host_not_found");
  if (host.status === "disabled" || host.status === "draining") {
    throw new ManagedRuntimeError(409, "runtime_host_unavailable");
  }
}


async function getRuntimeImage(imageId: string) {
  const [image] = await db
    .select()
    .from(schema.runtimeImages)
    .where(eq(schema.runtimeImages.id, imageId))
    .limit(1);
  if (!image) throw new ManagedRuntimeError(404, "runtime_image_not_found");
  return image;
}

const TERMINAL_LEASE_STATUSES = ["completed", "failed", "expired", "revoked"] as const;

export type LeaseUsability =
  | { ok: true }
  | { ok: false; httpStatus: number; code: string; markExpired: boolean };

/**
 * Whether a lease may still be used at `now`. Expiry and revocation are final: an expired or revoked lease is
 * never usable, not even for late events (`allowTerminal` admits only `completed` and `failed`, whose late events
 * are idempotent repeats), and a lease past its expiry is refused whatever status was stored.
 */
export function leaseUsability(
  lease: { status: string; leaseExpiresAt: Date },
  now: Date,
  options: { allowTerminal?: boolean } = {},
): LeaseUsability {
  if (lease.status === "revoked") return { ok: false, httpStatus: 409, code: "runtime_lease_revoked", markExpired: false };
  if (lease.leaseExpiresAt <= now) {
    return {
      ok: false,
      httpStatus: 401,
      code: "runtime_lease_expired",
      markExpired: !(TERMINAL_LEASE_STATUSES as readonly string[]).includes(lease.status),
    };
  }
  if (lease.status === "expired") return { ok: false, httpStatus: 409, code: "runtime_lease_expired", markExpired: false };
  const finished = lease.status === "completed" || lease.status === "failed";
  if (finished && !options.allowTerminal) {
    return { ok: false, httpStatus: 409, code: `runtime_lease_${lease.status}`, markExpired: false };
  }
  return { ok: true };
}

/**
 * The sandbox a lease is bound to. The first sandbox sticks: asking again with the same one (or with none) keeps
 * it, asking with another one is refused, so the session and the events of a lease always name one sandbox.
 */
export function boundSandboxId(current: string | null, requested: string | null | undefined): string | null {
  if (requested === null || requested === undefined) return current;
  if (current === null || current === requested) return requested;
  throw new ManagedRuntimeError(409, "runtime_lease_sandbox_mismatch");
}

async function ensureManagedRuntimeSessionForLease(
  lease: typeof schema.runtimeLeases.$inferSelect,
  now: Date,
  exec: Executor = db,
) {
  const [existing] = await exec
    .select()
    .from(schema.managedRuntimeSessions)
    .where(eq(schema.managedRuntimeSessions.leaseId, lease.id))
    .limit(1)
    .for("update");

  if (existing) {
    const [updated] = await exec
      .update(schema.managedRuntimeSessions)
      .set({
        hostId: lease.hostId ?? existing.hostId,
        sandboxId: lease.sandboxId ?? existing.sandboxId,
        status: lease.status === "running" ? "active" : existing.status,
        startedAt: existing.startedAt ?? lease.startedAt ?? now,
        updatedAt: now,
      })
      .where(eq(schema.managedRuntimeSessions.id, existing.id))
      .returning();
    return updated ?? existing;
  }

  const [session] = await exec
    .insert(schema.managedRuntimeSessions)
    .values({
      organizationId: lease.organizationId,
      projectId: lease.projectId,
      instanceId: lease.managedRuntimeInstanceId,
      leaseId: lease.id,
      hostId: lease.hostId,
      sandboxId: lease.sandboxId,
      sessionKey: lease.sessionKey,
      runtimeProvider: lease.runtimeProvider,
      runtimeModel: lease.runtimeModel,
      status: lease.status === "running" ? "active" : "starting",
      startedAt: lease.startedAt ?? now,
    })
    .returning();

  if (!session) throw new ManagedRuntimeError(503, "managed_runtime_session_create_failed");
  return session;
}

async function updateManagedRuntimeSessionForLease(
  lease: typeof schema.runtimeLeases.$inferSelect,
  now: Date,
  exec: Executor = db,
) {
  const sessionStatus =
    lease.status === "completed"
      ? "completed"
      : lease.status === "failed"
        ? "failed"
        : lease.status === "revoked"
          ? "interrupted"
          : lease.status === "expired"
            ? "expired"
            : null;
  if (!sessionStatus) return;

  await exec
    .update(schema.managedRuntimeSessions)
    .set({
      status: sessionStatus,
      endedAt: lease.completedAt ?? now,
      updatedAt: now,
    })
    .where(eq(schema.managedRuntimeSessions.leaseId, lease.id));
}

function runtimeHostView(host: typeof schema.runtimeHosts.$inferSelect) {
  return {
    id: host.id,
    provider: host.provider,
    displayName: host.displayName,
    hostname: host.hostname,
    region: host.region,
    environment: host.environment,
    status: host.status,
    placementClasses: host.placementClassesJson,
    capacity: host.capacityJson,
    health: host.healthJson,
    lastHeartbeatAt: host.lastHeartbeatAt?.toISOString() ?? null,
    updatedAt: host.updatedAt.toISOString(),
  };
}

function runtimeImageView(image: typeof schema.runtimeImages.$inferSelect) {
  return {
    id: image.id,
    name: image.name,
    version: image.version,
    architecture: image.architecture,
    baseOs: image.baseOs,
    providerSupport: image.providerSupportJson,
    kernelRef: image.kernelRef,
    rootfsRef: image.rootfsRef,
    digest: image.digest,
    status: image.status,
    updatedAt: image.updatedAt.toISOString(),
  };
}

function runtimeLeaseView(lease: typeof schema.runtimeLeases.$inferSelect): RuntimeLeaseView {
  return {
    id: lease.id,
    organizationId: lease.organizationId,
    projectId: lease.projectId,
    agentId: lease.agentId,
    sessionKey: lease.sessionKey,
    managedRuntimeInstanceId: lease.managedRuntimeInstanceId,
    runtimeProvider: lease.runtimeProvider,
    runtimeModel: lease.runtimeModel,
    placement: lease.placement,
    hostId: lease.hostId,
    imageId: lease.imageId,
    sandboxId: lease.sandboxId,
    status: lease.status,
    leaseExpiresAt: lease.leaseExpiresAt.toISOString(),
    limits: lease.limitsJson,
    safeMetadata: lease.safeMetadataJson,
  };
}

function toJsonRecord(value: Record<string, unknown> | undefined | null): JsonRecord {
  return value ? { ...value } : {};
}
