import { createHash } from "node:crypto";
import { z } from "zod";

import { ConsoleApiError } from "@/server/console/api-error";
import { resolveConsoleFeatureAccess } from "@/server/console/feature-access";
import type { MemberRole } from "@/server/console/authorization";
import type { schema } from "@/server/db";

export const SALAS_KEY = "console.salas";
export const SALAS_SOURCE = "manage_salas";

type Stored = Pick<typeof schema.entitlements.$inferSelect, "id" | "key" | "source" | "valueJson" | "startsAt" | "endsAt" | "updatedAt">;
export type SalasScope = {
  organization: { id: string; name: string; slug: string; status: string };
  roles: MemberRole[];
  eligibleMembers: number;
  entitlement: Stored | null;
};

const confirmation = z.object({
  enabled: z.boolean(),
  confirmed: z.literal(true),
  preview: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(3).max(500),
}).strict();

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Activation is the platform operator's decision per client, confirmed against a preview with a
// reason and an audit event. What protects the content is the Console itself: members sign in
// directly and anyone without a member session gets `connector_session_required`.
export type SalasBlock = "managed_elsewhere" | "inactive";

export function previewSalas(scope: SalasScope, operatorId: string) {
  const { organization, roles, eligibleMembers, entitlement } = scope;
  const feature = resolveConsoleFeatureAccess({
    organizationId: organization.id,
    plan: "free", // Salas requires an entitlement on every plan.
    role: null,
    organizationRoles: roles,
    entitlements: entitlement ? [entitlement] : [],
  }).byKey[SALAS_KEY];
  const roleKeys = [...feature.requiredRoles].sort();
  const enabled = feature.available;
  const owned = Boolean(entitlement && entitlement.source === SALAS_SOURCE && !entitlement.startsAt && !entitlement.endsAt);
  let blocked: SalasBlock | null = null;
  if (entitlement && !owned) blocked = "managed_elsewhere";
  else if (!enabled && organization.status !== "active") blocked = "inactive";
  const preview = blocked ? null : digest({
    operatorId, organization, enabled, eligibleMembers, roleKeys,
    revision: entitlement?.valueJson.revision ?? null,
    updatedAt: entitlement?.updatedAt ?? null,
  });
  // Where the stored record comes from, so the screen can say why a record on cannot be revoked here.
  const record: "none" | "own" | "other" = !entitlement ? "none" : owned ? "own" : "other";
  return { organization, enabled, roleKeys, eligibleMembers, blocked, record, preview };
}

export type SalasPreview = ReturnType<typeof previewSalas>;

export function confirmSalas(scope: SalasScope, operatorId: string, body: unknown) {
  const parsed = confirmation.safeParse(body);
  if (!parsed.success) throw new ConsoleApiError(400, { error: "invalid_salas_confirmation" });
  const { enabled, preview, reason } = parsed.data;
  const current = previewSalas(scope, operatorId);
  const revision = digest([operatorId, scope.organization.id, preview, enabled, reason]);
  // Suspension blocks new grants, but the last confirmed revocation still has
  // a receipt. Never recognize it for another source or a schedule.
  const replayAllowed = !current.blocked || (current.blocked === "inactive" && !enabled);
  if (replayAllowed && current.enabled === enabled && scope.entitlement?.valueJson.revision === revision) return null;
  if (!current.preview) throw new ConsoleApiError(403, { error: "salas_change_blocked" });
  if (current.preview !== preview || current.enabled === enabled) {
    throw new ConsoleApiError(409, { error: "salas_preview_changed" });
  }
  return { enabled, reason, revision, before: current };
}
