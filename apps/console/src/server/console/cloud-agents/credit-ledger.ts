// The credits ledger (`cloud_credit_ledger`, signed BRL cents): the balance and
// the payment notifications of top-ups. Kept free of the cloud agents service
// so the billing webhook can post a top-up without loading it.

import { and, eq, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

/** A top-up's charge reference at the payment provider: never a bare UUID, so invoices never match it. */
export const CREDIT_TOPUP_REFERENCE_PREFIX = "cloud_credits:";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sum of posted entries, in BRL cents (it can go below zero: a run is charged what it cost). */
export async function creditBalanceCents(organizationId: string) {
  const [row] = await db
    .select({ cents: sql<string>`coalesce(sum(${schema.cloudCreditLedger.amountBrlCents}), 0)` })
    .from(schema.cloudCreditLedger)
    .where(and(eq(schema.cloudCreditLedger.organizationId, organizationId), eq(schema.cloudCreditLedger.status, "posted")));
  return Number(row?.cents ?? 0);
}

export function creditTopupReference(entryId: string) {
  return `${CREDIT_TOPUP_REFERENCE_PREFIX}${entryId}`;
}

/**
 * A payment notification for a top-up charge: paid posts the credit once,
 * canceled voids a pending top-up, refunded voids it or, once posted, takes the
 * credit back with one `refund` entry. Null when the payment is not a top-up,
 * so the invoice path handles it. Idempotent: a repeated notification changes
 * nothing.
 */
export async function applyCloudCreditCharge(input: {
  paymentId: string;
  reference: string | null;
  charge: "pending" | "paid" | "overdue" | "refunded" | "canceled";
  now?: Date;
}): Promise<string | null> {
  const now = input.now ?? new Date();
  const referenced = input.reference?.startsWith(CREDIT_TOPUP_REFERENCE_PREFIX) ? input.reference.slice(CREDIT_TOPUP_REFERENCE_PREFIX.length) : null;
  const [entry] = await db
    .select()
    .from(schema.cloudCreditLedger)
    .where(
      and(
        eq(schema.cloudCreditLedger.kind, "topup"),
        referenced && UUID_PATTERN.test(referenced)
          ? sql`(${schema.cloudCreditLedger.externalRef} = ${input.paymentId} or ${schema.cloudCreditLedger.id} = ${referenced}::uuid)`
          : eq(schema.cloudCreditLedger.externalRef, input.paymentId),
      ),
    )
    .limit(1);
  if (!entry) return referenced ? "unknown_credit_topup" : null;
  // The notification can beat the top-up's own update of `external_ref`; a different charge id is not this top-up.
  if (entry.externalRef && entry.externalRef !== input.paymentId) return "unknown_credit_topup";

  if (input.charge === "paid") {
    const [posted] = await db
      .update(schema.cloudCreditLedger)
      .set({ status: "posted", postedAt: now, externalRef: input.paymentId, updatedAt: now })
      .where(and(eq(schema.cloudCreditLedger.id, entry.id), eq(schema.cloudCreditLedger.status, "pending")))
      .returning({ id: schema.cloudCreditLedger.id });
    if (posted) await auditCredit(entry, "cloud_agents.credits.topup_posted", now);
    return posted ? "credit_posted" : "no_change";
  }
  if (input.charge === "canceled" || input.charge === "refunded") {
    const [voided] = await db
      .update(schema.cloudCreditLedger)
      .set({ status: "void", externalRef: input.paymentId, note: `Payment ${input.charge}.`, updatedAt: now })
      .where(and(eq(schema.cloudCreditLedger.id, entry.id), eq(schema.cloudCreditLedger.status, "pending")))
      .returning({ id: schema.cloudCreditLedger.id });
    if (voided) return "credit_voided";
    if (input.charge === "refunded" && entry.status === "posted") {
      const [refund] = await db
        .insert(schema.cloudCreditLedger)
        .values({
          organizationId: entry.organizationId,
          kind: "refund",
          amountBrlCents: -entry.amountBrlCents,
          externalRef: input.paymentId,
          status: "posted",
          note: "Top-up refunded by the payment provider.",
          idempotencyKey: `refund:${entry.id}`,
          postedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: schema.cloudCreditLedger.id });
      if (refund) await auditCredit(entry, "cloud_agents.credits.topup_refunded", now);
      return refund ? "credit_refunded" : "no_change";
    }
  }
  return "no_change";
}

async function auditCredit(entry: typeof schema.cloudCreditLedger.$inferSelect, action: string, now: Date) {
  await db.insert(schema.auditEvents).values({
    organizationId: entry.organizationId,
    projectId: null,
    actorType: "system",
    actorId: null,
    targetType: "cloud_credit_entry",
    targetId: entry.id,
    action,
    requestId: null,
    afterJson: { amountBrlCents: entry.amountBrlCents, at: now.toISOString() },
    metadataJson: { source: "payment_webhook" },
  });
}
