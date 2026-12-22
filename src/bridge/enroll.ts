/**
 * Enrolling and revoking the Console human bridge, shared by the operator's
 * terminal and by the owner-approved request a turn makes. Every check lives
 * here so both paths refuse the same things with the same codes.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { enrollmentSchema, runtimeIdentity } from "./auth.js";
import { bridgeStateDir, type Enrollment, getBridgeStore } from "./store.js";

export type BridgeEnrollErrorCode =
  | "INVALID_ENROLLMENT"
  | "IDENTITY_REQUIRED"
  | "RUNTIME_MISMATCH"
  | "EPOCH_REQUIRED"
  | "ORGANIZATION_MISMATCH"
  | "NOT_FOUND";

export class BridgeEnrollError extends Error {
  constructor(
    readonly code: BridgeEnrollErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "BridgeEnrollError";
  }
}

/** The enrollment document at `path`, with the sha256 of the file's bytes. */
export function readEnrollmentFile(path: string): { readonly enrollment: Enrollment; readonly sha256: string } {
  const bytes = readFileSync(path);
  let document: unknown;
  try {
    document = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new BridgeEnrollError("INVALID_ENROLLMENT", "Enrollment document is not valid JSON", { cause: error });
  }
  const parsed = enrollmentSchema.safeParse(document);
  if (!parsed.success) {
    throw new BridgeEnrollError("INVALID_ENROLLMENT", "Enrollment document is invalid", { cause: parsed.error });
  }
  return { enrollment: parsed.data, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * Everything an enrollment must satisfy before it is written: this runtime's
 * identity exists and is the one targeted, a replacement raises the epoch, and
 * only one organization is active. Returns the epoch it replaces.
 */
export function checkEnrollment(enrollment: Enrollment): { readonly previousEpoch: number | null } {
  if (!existsSync(join(bridgeStateDir(), "identity.json"))) {
    throw new BridgeEnrollError("IDENTITY_REQUIRED", "Run bridge init first");
  }
  const identity = runtimeIdentity(bridgeStateDir());
  if (enrollment.runtimeId !== identity.runtimeId) {
    throw new BridgeEnrollError("RUNTIME_MISMATCH", "Enrollment targets another runtime");
  }
  const store = getBridgeStore();
  const previous = store.enrollment(enrollment.id);
  if (previous && enrollment.epoch <= previous.epoch) {
    throw new BridgeEnrollError(
      "EPOCH_REQUIRED",
      `Replacement enrollment must increase its epoch (stored ${previous.epoch}, file ${enrollment.epoch}). Ask the Console for a new enrollment file with a higher epoch; the exact file already in place answers "already in place" instead.`,
    );
  }
  const active = store.db
    .query<{ document: string }, []>("SELECT document FROM enrollments")
    .all()
    .map((row) =>
      enrollmentSchema.pick({ id: true, orgId: true, active: true }).strip().parse(JSON.parse(row.document)),
    );
  if (enrollment.active && active.some((item) => item.active && item.orgId !== enrollment.orgId)) {
    throw new BridgeEnrollError("ORGANIZATION_MISMATCH", "Revoke the previous organization before enrolling another");
  }
  return { previousEpoch: previous?.epoch ?? null };
}

export function writeEnrollment(enrollment: Enrollment): void {
  getBridgeStore().putEnrollment(enrollment);
}

/** Disable an enrollment (and raise its epoch, which expires its human contexts). */
export function revokeEnrollment(id: string, expectedEpoch?: number): Enrollment {
  const store = getBridgeStore();
  const value = store.enrollment(id);
  if (!value) throw new BridgeEnrollError("NOT_FOUND", "Enrollment not found");
  if (expectedEpoch !== undefined && value.epoch !== expectedEpoch) {
    throw new BridgeEnrollError(
      "EPOCH_REQUIRED",
      `Enrollment ${id} changed after the request (epoch ${value.epoch}, approved ${expectedEpoch}); nothing was applied. Ask again.`,
    );
  }
  const next = { ...value, active: false, epoch: value.epoch + 1 };
  store.putEnrollment(next);
  return next;
}

export function currentEnrollment(id: string): Enrollment | null {
  return getBridgeStore().enrollment(id);
}
