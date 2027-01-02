// Ravi credits in BRL (F3): the ledger, Pix top-ups and the charge of each run
// in credits mode.
//
//   GET  credits                 -> { credits: CloudCredits }
//   POST credits/topup           { amountBrl } (owner/admin, R$ 20 - R$ 5,000) -> { entry, credits }
//
// In credits mode runs use Ravi's gateway key and are paid from prepaid credits
// at list price: each finished run is charged ceil(costUsd * fx * 100) cents,
// with the rate of `RAVI_CLOUD_USD_BRL` shown on every entry. A top-up is a Pix
// charge at the payment provider; its webhook posts the credit
// (`applyCloudCreditCharge` in `credit-ledger.ts`).

import { randomUUID } from "node:crypto";

import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { getPaymentProvider } from "@/server/console/billing/asaas";
import { billingProfileGaps } from "@/server/console/billing/invoices";
import { PaymentProviderError, type PaymentInstructions } from "@/server/console/billing/payment-provider";
import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, type CloudContext, type ResolvedCloudDeps } from "./access";
import type { CloudAgentsCliResult } from "./cli";
import { orgBillingMode } from "./credential";
import { applyCloudCreditCharge, creditBalanceCents, creditTopupReference } from "./credit-ledger";
import { cloudError } from "./errors";
import type { CloudRunStartCheck } from "./extensions";
import type { CloudRunRow } from "./lifecycle";
import { cloudFx, type CloudFx, usdMicrosToBrlCents } from "./money";
import { monthStartUtc } from "./org-settings";
import { recordCloudAudit } from "./records";
import { CLOUD_ACTIVE_RUN_STATUSES, type CloudBillingMode, type CloudCreditEntry, type CloudCredits } from "./types";

export const CREDIT_TOPUP_MIN_BRL_CENTS = 20_00;
export const CREDIT_TOPUP_MAX_BRL_CENTS = 5_000_00;
const ENTRIES_LIMIT = 50;

const topupSchema = z.object({ amountBrl: z.number() }).strict();

type LedgerRow = typeof schema.cloudCreditLedger.$inferSelect;

export async function creditRoutes(ctx: CloudContext, method: string, segments: readonly string[], body: unknown): Promise<CloudAgentsCliResult | null> {
  const [group, id, ...rest] = segments;
  if (group !== "credits" || rest.length > 0) return null;
  if (!id && method === "GET") return { kind: "json", status: 200, payload: { credits: await getCloudCredits(ctx) } };
  if (id === "topup" && method === "POST") return { kind: "json", status: 201, payload: await topUpCloudCredits(ctx, body) };
  return null;
}

export async function runBillingMode(organizationId: string): Promise<CloudBillingMode> {
  return orgBillingMode(organizationId);
}

/** Any member with cloud agents access: the balance, the rate and the latest entries. */
export async function getCloudCredits(ctx: CloudContext): Promise<CloudCredits> {
  const deps = await assertCloudAgentsEnabled(ctx);
  return creditsView(ctx.workspace.organization.id, deps);
}

/**
 * A Pix charge for `amountBrl` (R$ 20 - R$ 5,000) through the payment
 * provider: the entry stays `pending` until the payment webhook posts it.
 */
export async function topUpCloudCredits(ctx: CloudContext, body: unknown): Promise<{ entry: CloudCreditEntry; credits: CloudCredits }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "buy credits");
  const parsed = topupSchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", "Send { amountBrl }.");
  const amountCents = Math.round(parsed.data.amountBrl * 100);
  if (
    !Number.isFinite(parsed.data.amountBrl) ||
    Math.abs(amountCents - parsed.data.amountBrl * 100) > 1e-6 ||
    amountCents < CREDIT_TOPUP_MIN_BRL_CENTS ||
    amountCents > CREDIT_TOPUP_MAX_BRL_CENTS
  ) {
    throw cloudError("validation_failed", "A top-up is from R$ 20.00 to R$ 5,000.00, with at most two decimals.");
  }
  const organizationId = ctx.workspace.organization.id;
  const [account] = await db.select().from(schema.billingAccounts).where(eq(schema.billingAccounts.organizationId, organizationId)).limit(1);
  const gaps = billingProfileGaps(account);
  if (!account || gaps.length > 0) {
    throw cloudError("validation_failed", "Complete the organization's billing details (legal name, tax id, billing email) before buying credits.", {
      missing: gaps,
    });
  }

  const now = deps.now();
  const entryId = randomUUID();
  const fx = cloudFx(deps.env);
  await db.insert(schema.cloudCreditLedger).values({
    id: entryId,
    organizationId,
    kind: "topup",
    amountBrlCents: amountCents,
    fxRate: fx?.label ?? null,
    status: "pending",
    createdByUserId: ctx.workspace.user.id,
    idempotencyKey: `topup:${entryId}`,
  });

  let instructions: PaymentInstructions = { pixCopyPaste: null, pixQrCodePng: null, boletoLine: null };
  try {
    const provider = getPaymentProvider();
    const address = (account.addressJson ?? {}) as Record<string, string | undefined>;
    const { customerId } = await provider.upsertCustomer({
      organizationId,
      name: account.legalName!,
      taxId: account.taxId!,
      email: account.billingEmail!,
      phone: account.phone,
      postalCode: address.postalCode ?? null,
      address: address.street ?? null,
      addressNumber: address.number ?? null,
      complement: address.complement ?? null,
      district: address.district ?? null,
    });
    const charge = await provider.createCharge({
      customerId,
      invoiceId: creditTopupReference(entryId),
      amountCents,
      dueDate: dueDate(now),
      description: "Ravi · cloud agents credits",
      method: "pix",
    });
    instructions = await provider.getInstructions(charge.paymentId).catch(() => instructions);
    await db
      .update(schema.cloudCreditLedger)
      .set({ externalRef: charge.paymentId, paymentUrl: charge.invoiceUrl, pixCopyPaste: instructions.pixCopyPaste, updatedAt: deps.now() })
      .where(eq(schema.cloudCreditLedger.id, entryId));
    if (charge.status === "paid") await applyCloudCreditCharge({ paymentId: charge.paymentId, reference: creditTopupReference(entryId), charge: "paid", now });
  } catch (error) {
    await db
      .update(schema.cloudCreditLedger)
      .set({ status: "void", note: "The payment provider did not create the charge.", updatedAt: deps.now() })
      .where(and(eq(schema.cloudCreditLedger.id, entryId), eq(schema.cloudCreditLedger.status, "pending")));
    if (error instanceof PaymentProviderError) {
      if (error.code === "payment_provider_not_configured") {
        throw cloudError("cloud_agents_unconfigured", "Buying credits is not available on this deployment yet.");
      }
      throw cloudError("provider_error", `The payment provider did not create the charge: ${error.message}`.slice(0, 300), { kind: error.code });
    }
    throw error;
  }

  await recordCloudAudit({
    organizationId,
    projectId: null,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: ctx.workspace.user.id,
    action: "cloud_agents.credits.topup_requested",
    targetType: "cloud_credit_entry",
    targetId: entryId,
    requestId: ctx.requestId,
    after: { amountBrlCents: amountCents },
  });
  const [entry] = await db.select().from(schema.cloudCreditLedger).where(eq(schema.cloudCreditLedger.id, entryId)).limit(1);
  return { entry: serializeEntry(entry!), credits: await creditsView(organizationId, deps) };
}

/**
 * In credits mode the balance covers the run's budget in BRL, after what the
 * organization's other active credits runs may still spend:
 * else `cloud_credits_insufficient`.
 */
export async function assertCreditsCover(check: CloudRunStartCheck): Promise<void> {
  const organizationId = check.project.organizationId;
  if ((await orgBillingMode(organizationId)) !== "credits") return;
  const fx = cloudFx(check.deps.env);
  if (!fx) throw cloudError("cloud_agents_unconfigured", "Ravi credits need an exchange rate (RAVI_CLOUD_USD_BRL) on this deployment.");
  const required = usdMicrosToBrlCents(check.budgetUsdCents * 10_000, fx);
  const [balance, reserved] = await Promise.all([creditBalanceCents(organizationId), reservedCents(organizationId, fx)]);
  if (balance - reserved < required) {
    throw cloudError(
      "cloud_credits_insufficient",
      `This run's budget needs R$ ${brl(required)} of credits; the organization has R$ ${brl(Math.max(0, balance - reserved))} available. An owner or admin buys credits.`,
      { requiredBrl: required / 100, balanceBrl: balance / 100, reservedBrl: reserved / 100, fxRate: fx.label },
    );
  }
}

/**
 * On a terminal status in credits mode: one `run` entry for what the run cost
 * at list price, ceil(costUsd * fx * 100) cents. A run that comes back to life
 * and ends again is charged only the difference; the idempotency key is the
 * run's charged total, so a repeated finish never charges twice. Never throws.
 */
export async function chargeRunCredits(run: CloudRunRow, deps: ResolvedCloudDeps): Promise<void> {
  if (run.billingMode !== "credits") return;
  const fx = cloudFx(deps.env);
  if (!fx) {
    console.error("cloud agents credits charge skipped: no exchange rate", { runId: run.id });
    return;
  }
  const now = deps.now();
  await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, run.id)).for("update").limit(1);
    if (!locked) return;
    const [charged] = await tx
      .select({
        cents: sql<string>`coalesce(sum(-${schema.cloudCreditLedger.amountBrlCents}), 0)`,
        micros: sql<string>`coalesce(sum(${schema.cloudCreditLedger.usdMicros}), 0)`,
      })
      .from(schema.cloudCreditLedger)
      .where(
        and(
          eq(schema.cloudCreditLedger.organizationId, locked.organizationId),
          eq(schema.cloudCreditLedger.runId, locked.id),
          eq(schema.cloudCreditLedger.kind, "run"),
          eq(schema.cloudCreditLedger.status, "posted"),
        ),
      );
    const already = Number(charged?.cents ?? 0);
    const owed = usdMicrosToBrlCents(locked.costUsdMicros, fx);
    if (owed > already) {
      await tx
        .insert(schema.cloudCreditLedger)
        .values({
          organizationId: locked.organizationId,
          kind: "run",
          amountBrlCents: -(owed - already),
          usdMicros: Math.max(0, locked.costUsdMicros - Number(charged?.micros ?? 0)),
          fxRate: fx.label,
          runId: locked.id,
          status: "posted",
          note: `Run ${locked.id}: US$ ${(locked.costUsdMicros / 1_000_000).toFixed(2)} at R$ ${fx.label} per US$.`,
          idempotencyKey: `run:${locked.id}:${owed}`,
          postedAt: now,
        })
        .onConflictDoNothing();
    }
    const total = Math.max(owed, already);
    if (locked.chargedBrlCents !== total) {
      await tx.update(schema.cloudAgentRuns).set({ chargedBrlCents: total }).where(eq(schema.cloudAgentRuns.id, locked.id));
    }
  });
}

// ---------------------------------------------------------------------------

async function creditsView(organizationId: string, deps: ResolvedCloudDeps): Promise<CloudCredits> {
  const fx = cloudFx(deps.env);
  const [balance, entries, [month]] = await Promise.all([
    creditBalanceCents(organizationId),
    db
      .select()
      .from(schema.cloudCreditLedger)
      .where(eq(schema.cloudCreditLedger.organizationId, organizationId))
      .orderBy(desc(schema.cloudCreditLedger.createdAt), desc(schema.cloudCreditLedger.id))
      .limit(ENTRIES_LIMIT),
    db
      .select({ cents: sql<string>`coalesce(sum(-${schema.cloudCreditLedger.amountBrlCents}), 0)` })
      .from(schema.cloudCreditLedger)
      .where(
        and(
          eq(schema.cloudCreditLedger.organizationId, organizationId),
          eq(schema.cloudCreditLedger.kind, "run"),
          eq(schema.cloudCreditLedger.status, "posted"),
          gte(schema.cloudCreditLedger.createdAt, monthStartUtc(deps.now())),
        ),
      ),
  ]);
  return {
    mode: await orgBillingMode(organizationId),
    balanceBrl: balance / 100,
    fxRate: fx?.label ?? null,
    monthSpentBrl: Number(month?.cents ?? 0) / 100,
    entries: entries.map(serializeEntry),
  };
}

/** What the organization's active credits runs may still spend: their budgets in BRL, less what they were already charged. */
async function reservedCents(organizationId: string, fx: CloudFx) {
  const active = await db
    .select({ budgetUsdCents: schema.cloudAgentRuns.budgetUsdCents, chargedBrlCents: schema.cloudAgentRuns.chargedBrlCents })
    .from(schema.cloudAgentRuns)
    .where(
      and(
        eq(schema.cloudAgentRuns.organizationId, organizationId),
        eq(schema.cloudAgentRuns.billingMode, "credits"),
        inArray(schema.cloudAgentRuns.status, [...CLOUD_ACTIVE_RUN_STATUSES]),
      ),
    );
  return active.reduce((sum, run) => sum + Math.max(0, usdMicrosToBrlCents(run.budgetUsdCents * 10_000, fx) - run.chargedBrlCents), 0);
}

function serializeEntry(row: LedgerRow): CloudCreditEntry {
  return {
    id: row.id,
    kind: row.kind as CloudCreditEntry["kind"],
    amountBrl: row.amountBrlCents / 100,
    usd: row.usdMicros === null ? null : row.usdMicros / 1_000_000,
    fxRate: row.fxRate,
    runId: row.runId,
    status: row.status as CloudCreditEntry["status"],
    paymentUrl: row.paymentUrl,
    pixCopyPaste: row.pixCopyPaste,
    createdAt: row.createdAt.toISOString(),
    postedAt: row.postedAt?.toISOString() ?? null,
  };
}

/** Tomorrow (UTC): never before today in Brasília. */
function dueDate(now: Date) {
  return new Date(now.getTime() + 24 * 60 * 60_000).toISOString().slice(0, 10);
}

function brl(cents: number) {
  return (cents / 100).toFixed(2);
}
