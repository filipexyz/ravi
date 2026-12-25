/**
 * Credential requests by one-time link.
 *
 * An installation opens a request for one person and sends only the
 * request's public key. That person opens `/credential/<token>`, signed in
 * with their own account, types the value, and the browser encrypts it to the
 * public key before anything leaves the page. The Console stores that
 * envelope, hands it to the installation once and forgets it. The value in
 * clear never reaches this server.
 */

import { createHash, randomBytes } from "node:crypto";

import { and, eq, exists, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { consoleOriginOrHosted } from "@/lib/console-origin-config";
import type { CliAuthContext } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { db, schema } from "@/server/db";

export const CREDENTIAL_INTAKE_MAX_TTL_MS = 10 * 60 * 1000;

/**
 * Clock difference tolerated between an installation and the Console when a
 * request is opened: the installation computes ten minutes on its own clock.
 * The tolerance only accepts the request; the deadline stored and returned
 * never passes ten minutes on the Console's clock.
 */
export const CREDENTIAL_INTAKE_CLOCK_SKEW_MS = 60 * 1000;

/**
 * The deadline a request gets: the one asked for, at most ten minutes after
 * `now`. Null when the deadline asked for is not in the future or is more than
 * ten minutes away even after the clock tolerance.
 */
export function credentialIntakeDeadline(requested: Date, now: Date): Date | null {
  const ceiling = now.getTime() + CREDENTIAL_INTAKE_MAX_TTL_MS;
  const asked = requested.getTime();
  if (!Number.isFinite(asked) || asked <= now.getTime() || asked > ceiling + CREDENTIAL_INTAKE_CLOCK_SKEW_MS) return null;
  return new Date(Math.min(asked, ceiling));
}

const base64url = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

export const credentialIntakeFieldSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(40)
      .regex(/^[a-z][a-z0-9_]*$/),
    label: z.string().trim().min(1).max(60),
  })
  .strict();

export const credentialIntakeCreateSchema = z
  .object({
    requestId: z.string().uuid(),
    target: z
      .string()
      .min(1)
      .max(250)
      .regex(/^[A-Za-z0-9_:@./-]+$/),
    label: z.string().trim().min(1).max(100).optional(),
    reason: z.string().trim().min(1).max(500),
    fields: z.array(credentialIntakeFieldSchema).min(1).max(8),
    /** Uncompressed P-256 point, base64url (65 bytes). */
    publicKey: base64url(87, 87),
    recipientConsoleUserId: z.string().uuid(),
    /** The agent of the turn that asked, shown on the page. */
    agentId: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional(),
    expiresAt: z.string().datetime(),
  })
  .strict();

export const credentialEnvelopeSchema = z
  .object({
    epk: base64url(87, 87),
    iv: base64url(16, 16),
    ct: base64url(24, 16_384),
  })
  .strict();

export type CredentialEnvelope = z.infer<typeof credentialEnvelopeSchema>;

export function credentialIntakeTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * A short fingerprint of the request's public key, shown on the page and by the
 * agent in the conversation, so the person can check both name the same key.
 */
export function credentialKeyFingerprint(publicKey: string): string {
  const hex = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16);
  return hex.match(/.{4}/g)!.join(" ");
}

/** Envelopes past their deadline (plus a grace period) are erased; open requests past it are expired. */
export const CREDENTIAL_INTAKE_RETENTION_MS = 60 * 60 * 1000;

export async function purgeStaleCredentialIntakes(now: Date = new Date()) {
  await db
    .update(schema.credentialIntakes)
    .set({ status: "expired", envelopeJson: null, updatedAt: now })
    .where(
      and(
        inArray(schema.credentialIntakes.status, ["open", "submitted"]),
        lt(schema.credentialIntakes.expiresAt, new Date(now.getTime() - CREDENTIAL_INTAKE_RETENTION_MS)),
      ),
    );
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function installationOf(auth: CliAuthContext): { installationId: string; organizationId: string; userId: string | null } {
  return {
    installationId: auth.localInstallation.id,
    organizationId: auth.organization.id,
    userId: auth.user?.id ?? null,
  };
}

/** `POST /api/cli/credential-intakes`: the installation opens a request for one person of its organization. */
export async function createCredentialIntake(input: { auth: CliAuthContext; body: unknown; now?: Date }) {
  const parsed = credentialIntakeCreateSchema.safeParse(input.body);
  if (!parsed.success) {
    throw cliApiError(400, "PAYLOAD_INVALID", "Send requestId, target, reason, fields, publicKey, recipientConsoleUserId and expiresAt.");
  }
  const now = input.now ?? new Date();
  const body = parsed.data;
  const expiresAt = credentialIntakeDeadline(new Date(body.expiresAt), now);
  if (!expiresAt) {
    throw cliApiError(400, "PAYLOAD_INVALID", "A credential request lasts at most ten minutes.");
  }
  const owner = installationOf(input.auth);
  // Only the person this installation is logged in as may receive its request:
  // a request for anyone else would let one member collect another's
  // credential with a key the requester controls.
  if (!owner.userId || body.recipientConsoleUserId !== owner.userId) {
    throw cliApiError(403, "ORG_ACCESS_DENIED", "A credential request goes only to the owner of this installation (the account of `ravi login`).");
  }
  await purgeStaleCredentialIntakes(now);
  // The recipient must still be an active member of the installation's organization.
  const [membership] = await db
    .select({ id: schema.organizationMemberships.id })
    .from(schema.organizationMemberships)
    .where(
      and(
        eq(schema.organizationMemberships.organizationId, owner.organizationId),
        eq(schema.organizationMemberships.userId, body.recipientConsoleUserId),
        eq(schema.organizationMemberships.status, "active"),
      ),
    )
    .limit(1);
  if (!membership) throw cliApiError(403, "NOT_MEMBER", "That person isn't an active member of this organization.");

  const token = newToken();
  const inserted = await db
    .insert(schema.credentialIntakes)
    .values({
      localInstallationId: owner.installationId,
      organizationId: owner.organizationId,
      requesterUserId: owner.userId,
      requesterAgentId: body.agentId ?? null,
      recipientUserId: body.recipientConsoleUserId,
      requestId: body.requestId,
      target: body.target,
      label: body.label ?? null,
      reason: body.reason,
      fieldsJson: body.fields,
      publicKey: body.publicKey,
      tokenHash: credentialIntakeTokenHash(token),
      expiresAt,
    })
    .onConflictDoNothing()
    .returning({ id: schema.credentialIntakes.id });
  if (!inserted[0]) throw cliApiError(409, "CONFLICT", "This request was already opened.");
  return {
    url: `${consoleOriginOrHosted()}/credential/${token}`,
    expiresAt: expiresAt.toISOString(),
    keyFingerprint: credentialKeyFingerprint(body.publicKey),
  };
}

async function intakeForInstallation(auth: CliAuthContext, requestId: string) {
  if (!z.string().uuid().safeParse(requestId).success) throw cliApiError(404, "NOT_FOUND");
  const [row] = await db
    .select()
    .from(schema.credentialIntakes)
    .where(
      and(
        eq(schema.credentialIntakes.localInstallationId, auth.localInstallation.id),
        eq(schema.credentialIntakes.requestId, requestId),
      ),
    )
    .limit(1);
  if (!row) throw cliApiError(404, "NOT_FOUND");
  return row;
}

/**
 * `GET /api/cli/credential-intakes/<requestId>`: the envelope, once. The
 * read and the erase happen in one conditional update, so two readers never
 * both get it.
 */
export async function takeCredentialIntake(input: { auth: CliAuthContext; requestId: string; now?: Date }) {
  const now = input.now ?? new Date();
  await purgeStaleCredentialIntakes(now);
  const row = await intakeForInstallation(input.auth, input.requestId);
  if (row.status === "submitted") {
    const [taken] = await db
      .update(schema.credentialIntakes)
      .set({ status: "consumed", envelopeJson: null, consumedAt: now, updatedAt: now })
      .where(and(eq(schema.credentialIntakes.id, row.id), eq(schema.credentialIntakes.status, "submitted")))
      .returning({ id: schema.credentialIntakes.id });
    if (taken && row.envelopeJson) {
      return {
        status: "submitted" as const,
        envelope: row.envelopeJson,
        submittedByConsoleUserId: row.submittedByUserId,
      };
    }
    return { status: "consumed" as const };
  }
  if (row.status === "open") {
    return { status: row.expiresAt.getTime() <= now.getTime() ? ("expired" as const) : ("open" as const) };
  }
  return { status: row.status === "expired" ? ("expired" as const) : ("consumed" as const) };
}

const completeSchema = z
  .object({
    status: z.enum(["stored", "failed"]),
    code: z
      .string()
      .max(60)
      .regex(/^[A-Z_]+$/)
      .optional(),
  })
  .strict();

/** `POST /api/cli/credential-intakes/<requestId>/complete`: the installation reports the outcome (no value, no receipt). */
export async function completeCredentialIntake(input: { auth: CliAuthContext; requestId: string; body: unknown; now?: Date }) {
  const parsed = completeSchema.safeParse(input.body);
  if (!parsed.success) throw cliApiError(400, "PAYLOAD_INVALID", "Send status stored or failed.");
  const now = input.now ?? new Date();
  const row = await intakeForInstallation(input.auth, input.requestId);
  // Only a taken envelope has an outcome: an open or submitted request cannot be closed early.
  if (row.status !== "consumed") throw cliApiError(409, "CONFLICT", "Only a request whose envelope was taken can be completed.");
  await db
    .update(schema.credentialIntakes)
    .set({
      status: parsed.data.status === "stored" ? "completed" : "failed",
      resultCode: parsed.data.code ?? null,
      envelopeJson: null,
      completedAt: now,
      updatedAt: now,
    })
    .where(and(eq(schema.credentialIntakes.id, row.id), eq(schema.credentialIntakes.status, "consumed")));
  return { ok: true };
}

export type CredentialPageState =
  | {
      kind: "form";
      requestId: string;
      target: string;
      label: string | null;
      reason: string;
      fields: Array<{ name: string; label: string }>;
      publicKey: string;
      expiresAt: string;
      /** Who asked, in exact text: the installation's account, the machine and the agent. */
      requester: { name: string; installation: string; agent: string | null };
      keyFingerprint: string;
    }
  | { kind: "not_found" | "expired" | "used" | "wrong_person" };

async function activeMember(organizationId: string, userId: string): Promise<boolean> {
  const [membership] = await db
    .select({ id: schema.organizationMemberships.id })
    .from(schema.organizationMemberships)
    .where(
      and(
        eq(schema.organizationMemberships.organizationId, organizationId),
        eq(schema.organizationMemberships.userId, userId),
        eq(schema.organizationMemberships.status, "active"),
      ),
    )
    .limit(1);
  return Boolean(membership);
}

/** What `/credential/<token>` shows to the signed-in person. Opening it changes nothing. */
export async function getCredentialPageState(input: { token: string; viewerUserId: string | null; now?: Date }): Promise<CredentialPageState> {
  const now = input.now ?? new Date();
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.token)) return { kind: "not_found" };
  const [row] = await db
    .select({
      intake: schema.credentialIntakes,
      requesterName: schema.users.displayName,
      requesterEmail: schema.users.primaryEmail,
      installationName: schema.localInstallations.name,
      installationHost: schema.localInstallations.hostname,
    })
    .from(schema.credentialIntakes)
    .innerJoin(schema.localInstallations, eq(schema.localInstallations.id, schema.credentialIntakes.localInstallationId))
    .leftJoin(schema.users, eq(schema.users.id, schema.credentialIntakes.requesterUserId))
    .where(eq(schema.credentialIntakes.tokenHash, credentialIntakeTokenHash(input.token)))
    .limit(1);
  if (!row) return { kind: "not_found" };
  const intake = row.intake;
  if (!input.viewerUserId || intake.recipientUserId !== input.viewerUserId) return { kind: "wrong_person" };
  // A request the purge expired says so; it was not used.
  if (intake.status === "expired") return { kind: "expired" };
  if (intake.status !== "open") return { kind: "used" };
  if (intake.expiresAt.getTime() <= now.getTime()) return { kind: "expired" };
  if (!(await activeMember(intake.organizationId, input.viewerUserId))) return { kind: "wrong_person" };
  const machine = [row.installationName, row.installationHost].filter(Boolean).join(" / ");
  return {
    kind: "form",
    requestId: intake.requestId,
    target: intake.target,
    label: intake.label,
    reason: intake.reason,
    fields: intake.fieldsJson,
    publicKey: intake.publicKey,
    expiresAt: intake.expiresAt.toISOString(),
    requester: {
      name: row.requesterName ?? row.requesterEmail ?? "conta desconhecida",
      installation: machine || "instalação sem nome",
      agent: intake.requesterAgentId,
    },
    keyFingerprint: credentialKeyFingerprint(intake.publicKey),
  };
}

export class CredentialSubmitError extends Error {
  constructor(
    readonly status: number,
    readonly code: "not_found" | "expired" | "used" | "wrong_person" | "payload_invalid",
  ) {
    super(code);
  }
}

/**
 * The browser's envelope, accepted once from the recipient while the request
 * is open and before its deadline.
 *
 * The deadline is judged at the write, under the row's lock: the transaction
 * locks the request first and only then, in a later statement, reads the
 * database clock and compares it with the deadline. A condition on the
 * deadline inside one UPDATE is not enough: PostgreSQL can evaluate it,
 * wait for a concurrent writer of the row, and then write the row it had
 * already qualified after that writer rolls back, past the deadline. The
 * instant read under the lock is the one recorded as `submittedAt`.
 *
 * The server clock is checked too (read again after the page-state reads),
 * so a submission that reaches the write after the deadline on either clock
 * is refused as expired, never confirmed. `clock` exists for tests; `now`
 * fixes it.
 */
export async function submitCredentialEnvelope(input: {
  token: string;
  viewerUserId: string;
  envelope: unknown;
  now?: Date;
  clock?: () => Date;
}) {
  const fixed = input.now;
  const clock = input.clock ?? (fixed ? () => fixed : () => new Date());
  const envelope = credentialEnvelopeSchema.safeParse(input.envelope);
  if (!envelope.success) throw new CredentialSubmitError(400, "payload_invalid");
  const state = await getCredentialPageState({ token: input.token, viewerUserId: input.viewerUserId, now: clock() });
  if (state.kind !== "form") throw new CredentialSubmitError(state.kind === "not_found" ? 404 : 409, state.kind);
  const tokenHash = credentialIntakeTokenHash(input.token);

  const refused = await db.transaction(async (tx): Promise<CredentialSubmitError["code"] | null> => {
    // 1. The lock. No deadline in this statement: it may wait for another writer.
    const [row] = await tx
      .select({
        id: schema.credentialIntakes.id,
        status: schema.credentialIntakes.status,
        recipientUserId: schema.credentialIntakes.recipientUserId,
        organizationId: schema.credentialIntakes.organizationId,
        expiresAt: schema.credentialIntakes.expiresAt,
      })
      .from(schema.credentialIntakes)
      .where(eq(schema.credentialIntakes.tokenHash, tokenHash))
      .for("update");
    if (!row) return "not_found";
    if (row.recipientUserId !== input.viewerUserId) return "wrong_person";
    if (row.status === "expired") return "expired";
    if (row.status !== "open") return "used";

    // 2. The clocks, read now that the row is held.
    const [judged] = await tx.execute<{ alive: boolean; at_ms: number }>(sql`
      select ${schema.credentialIntakes.expiresAt} > c.at as alive,
             (extract(epoch from c.at) * 1000)::float8 as at_ms
      from ${schema.credentialIntakes}, (select clock_timestamp() as at) c
      where ${schema.credentialIntakes.id} = ${row.id}`);
    if (!judged?.alive) return "expired";
    if (row.expiresAt.getTime() <= clock().getTime()) return "expired";
    const at = new Date(Number(judged.at_ms));

    // 3. The write, still requiring an active membership at this moment.
    const [updated] = await tx
      .update(schema.credentialIntakes)
      .set({
        status: "submitted",
        envelopeJson: envelope.data,
        submittedByUserId: input.viewerUserId,
        submittedAt: at,
        updatedAt: at,
      })
      .where(
        and(
          eq(schema.credentialIntakes.id, row.id),
          eq(schema.credentialIntakes.status, "open"),
          exists(
            tx
              .select({ one: sql`1` })
              .from(schema.organizationMemberships)
              .where(
                and(
                  eq(schema.organizationMemberships.organizationId, row.organizationId),
                  eq(schema.organizationMemberships.userId, input.viewerUserId),
                  eq(schema.organizationMemberships.status, "active"),
                ),
              ),
          ),
        ),
      )
      .returning({ id: schema.credentialIntakes.id });
    return updated ? null : "wrong_person";
  });
  if (refused) throw new CredentialSubmitError(refused === "not_found" ? 404 : 409, refused);
  return { ok: true };
}
