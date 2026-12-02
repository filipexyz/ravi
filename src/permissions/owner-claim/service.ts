/**
 * The owner claim (spec permissions/owner-claim): how an installation with no
 * owner gets one without a recipe of ids, tags and terminals.
 *
 * The operator, at the host terminal, or a person who already holds admin,
 * from a turn that is their own verified message, issues a one-time code. The
 * person who sends that code to the bot in a direct message becomes the owner:
 * their contact is approved and tagged `permission-owner`. The message is read
 * before any agent sees it (session dispatcher), so no model ever handles it.
 *
 * Identity comes from the platform sender the channel verified, never from
 * text. The code is the authority: twelve symbols (60 bits), only its hash is
 * stored, ten minutes, single use, one live code at a time, locked after five
 * wrong guesses. A claim only works while the installation has no owner. A
 * code issued from a chat belongs to the person who asked for it: nobody else
 * can redeem it, so showing it in a chat leaks nothing.
 *
 * Channel-free: this module knows contacts and tags; a channel enters only as
 * the verified sender of the message it delivered.
 */
import { randomUUID } from "node:crypto";
import { resolveVerifiedSenderOwner } from "../../approval/grantor.js";
import { addContactTag, findContactsByTag, getContactById, setContactStatus } from "../../contacts.js";
import { logger } from "../../utils/logger.js";
import { runApprovedBreakGlassGrant } from "../break-glass.js";
import { contactHoldsAdmin } from "../grant-requests/service.js";
import { generateOwnerClaimCode, hashOwnerClaimCode, normalizeOwnerClaimCode } from "./code.js";
import {
  consumeOwnerClaimCode,
  getLiveOwnerClaimCode,
  insertOwnerClaimCode,
  recordOwnerClaimFailure,
  type OwnerClaimCodeRecord,
} from "./store.js";

const log = logger.child("permissions:owner-claim");

export const OWNER_TAG = "permission-owner";
export const OWNER_CLAIM_TTL_MS = 10 * 60 * 1000;
export const OWNER_CLAIM_MAX_FAILED_ATTEMPTS = 5;

export interface OwnerClaimDependencies {
  readonly now: () => number;
  /** Best-effort announcement of a claim, for the audit trail. */
  readonly emit?: (topic: string, data: Record<string, unknown>) => Promise<unknown>;
}

const defaultDependencies: OwnerClaimDependencies = { now: Date.now };

/** Contacts that are owners today: tagged `permission-owner` and allowed (a pending contact holds nothing). */
export function currentOwnerContactIds(): string[] {
  return findContactsByTag(OWNER_TAG)
    .filter((contact) => contact.status === "allowed")
    .map((contact) => contact.id);
}

export type OwnerClaimIssueErrorCode = "owner_exists" | "issuer_not_admin";

export class OwnerClaimError extends Error {
  constructor(
    readonly code: OwnerClaimIssueErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OwnerClaimError";
  }
}

export interface IssuedOwnerClaimCode {
  readonly id: string;
  /** Shown once to whoever issued it; never stored or logged in clear. */
  readonly code: string;
  readonly expiresAt: number;
  readonly boundContactId: string | null;
}

/**
 * Issue a code. `issuer` is `operator-terminal` (unbound: whoever the operator
 * hands it to) or a contact who holds admin and asked from their own verified
 * message (bound to them). Refused when the installation already has an owner.
 */
export function issueOwnerClaimCode(
  issuer: { readonly kind: "operator-terminal" } | { readonly kind: "contact"; readonly contactId: string },
  dependencies: OwnerClaimDependencies = defaultDependencies,
): IssuedOwnerClaimCode {
  const owners = currentOwnerContactIds();
  if (owners.length > 0) {
    throw new OwnerClaimError(
      "owner_exists",
      "This installation already has an owner, so there is no code to claim. The owner gives access in the chat, by approving the request card.",
    );
  }
  if (issuer.kind === "contact" && !contactHoldsAdmin(issuer.contactId)) {
    throw new OwnerClaimError(
      "issuer_not_admin",
      "Only the operator at the host terminal, or a person who already holds admin here, can create an owner code.",
    );
  }
  const now = dependencies.now();
  const code = generateOwnerClaimCode();
  const normalized = normalizeOwnerClaimCode(code) as string;
  const record = insertOwnerClaimCode({
    id: `occ_${randomUUID()}`,
    codeHash: hashOwnerClaimCode(normalized),
    issuedBy: issuer.kind === "contact" ? `contact:${issuer.contactId}` : "operator-terminal",
    boundContactId: issuer.kind === "contact" ? issuer.contactId : null,
    issuedAt: now,
    expiresAt: now + OWNER_CLAIM_TTL_MS,
  });
  log.info("Owner claim code issued", { codeId: record.id, issuedBy: record.issuedBy, expiresAt: record.expiresAt });
  return { id: record.id, code, expiresAt: record.expiresAt, boundContactId: record.boundContactId };
}

/** The verified sender of a direct message, as the channel adapter recorded it on the prompt. */
export interface OwnerClaimSender {
  readonly channel: string;
  readonly senderId: string;
  readonly senderAliases?: readonly string[];
  readonly accountId?: string;
  readonly instanceId?: string;
}

export type OwnerClaimRefusal =
  | "owner_exists"
  | "wrong_code"
  | "locked"
  | "already_used"
  | "unknown_sender"
  | "not_your_code";

export type OwnerClaimRedeemResult =
  /** No live code: the message is not a claim, it goes on to the agent as usual. */
  | { readonly kind: "not_a_claim" }
  | { readonly kind: "claimed"; readonly contactId: string; readonly codeId: string }
  | { readonly kind: "refused"; readonly reason: OwnerClaimRefusal; readonly codeId: string };

/**
 * Try to redeem the code a person sent in a direct message. Only runs while a
 * code is live; with none, the message is not a claim. The caller has already
 * checked that the message is a direct one from a channel and holds only a code.
 */
export function redeemOwnerClaimCode(
  input: { readonly code: string; readonly sender: OwnerClaimSender },
  dependencies: OwnerClaimDependencies = defaultDependencies,
): OwnerClaimRedeemResult {
  const now = dependencies.now();
  const live = getLiveOwnerClaimCode(now);
  if (!live) return { kind: "not_a_claim" };

  const normalized = normalizeOwnerClaimCode(input.code);
  if (!normalized || hashOwnerClaimCode(normalized) !== live.codeHash) {
    const after = recordOwnerClaimFailure(live.id, OWNER_CLAIM_MAX_FAILED_ATTEMPTS);
    log.warn("Owner claim refused: wrong code", {
      codeId: live.id,
      channel: input.sender.channel,
      failedAttempts: after?.failedAttempts ?? null,
      locked: after?.status === "locked",
    });
    return { kind: "refused", reason: after?.status === "locked" ? "locked" : "wrong_code", codeId: live.id };
  }

  if (currentOwnerContactIds().length > 0) return { kind: "refused", reason: "owner_exists", codeId: live.id };

  const owner = resolveVerifiedSenderOwner({
    channel: input.sender.channel,
    senderId: input.sender.senderId,
    ...(input.sender.senderAliases?.length ? { senderAliases: input.sender.senderAliases } : {}),
    ...(input.sender.accountId ? { accountId: input.sender.accountId } : {}),
    ...(input.sender.instanceId ? { instanceId: input.sender.instanceId } : {}),
  });
  if (owner?.ownerType !== "contact" || !owner.ownerId || !getContactById(owner.ownerId)) {
    return { kind: "refused", reason: "unknown_sender", codeId: live.id };
  }
  const contactId = owner.ownerId;
  if (live.boundContactId && live.boundContactId !== contactId) {
    // A code issued from a chat belongs to the person who asked for it.
    recordOwnerClaimFailure(live.id, OWNER_CLAIM_MAX_FAILED_ATTEMPTS);
    return { kind: "refused", reason: "not_your_code", codeId: live.id };
  }

  if (!consumeOwnerClaimCode({ id: live.id, contactId, via: input.sender.channel, now })) {
    return { kind: "refused", reason: "already_used", codeId: live.id };
  }
  // A second code cannot be live (one at a time), but an owner tagged by other means since the
  // check above still wins: the claim stops here and the consumed code is spent.
  if (currentOwnerContactIds().length > 0) return { kind: "refused", reason: "owner_exists", codeId: live.id };

  const actor = {
    actorType: "contact" as const,
    actorId: contactId,
    evidence: { via: "owner-claim", codeId: live.id, channel: input.sender.channel, issuedBy: live.issuedBy },
  };
  runApprovedBreakGlassGrant(`owner-claim:${live.id}`, () => {
    // A pending contact holds no capability: the owner is approved and tagged together.
    setContactStatus(contactId, "allowed", actor);
    addContactTag(contactId, OWNER_TAG, actor);
  });
  log.info("Owner claimed", { codeId: live.id, contactId, channel: input.sender.channel, issuedBy: live.issuedBy });
  void dependencies
    .emit?.("ravi.audit.owner_claim", {
      codeId: live.id,
      contactId,
      channel: input.sender.channel,
      senderId: input.sender.senderId,
      issuedBy: live.issuedBy,
      claimedAt: now,
    })
    ?.catch((error: unknown) => {
      log.warn("Owner claim could not be announced", {
        codeId: live.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return { kind: "claimed", contactId, codeId: live.id };
}

/** What the bot answers the person, in the language of the chat (pt-BR). */
export function ownerClaimReplyText(result: Exclude<OwnerClaimRedeemResult, { kind: "not_a_claim" }>): string {
  if (result.kind === "claimed") {
    return "Pronto: você agora é a dona ou o dono desta instalação. A partir daqui, quando um agente pedir acesso, o pedido chega para você aprovar aqui mesmo.";
  }
  switch (result.reason) {
    case "wrong_code":
      return "Esse código não confere. Confira e mande de novo; depois de algumas tentativas erradas o código é bloqueado.";
    case "locked":
      return "Esse código foi bloqueado por tentativas erradas. Peça um código novo a quem gerou este.";
    case "already_used":
      return "Esse código já foi usado ou venceu. Peça um código novo.";
    case "owner_exists":
      return "Esta instalação já tem dona ou dono, então não há código para resgatar.";
    case "unknown_sender":
      return "Não reconheci quem você é neste canal. Peça a quem gerou o código para conferir seu contato e tente de novo.";
    case "not_your_code":
      return "Esse código foi criado para outra pessoa e só ela pode usá-lo.";
  }
}

export type { OwnerClaimCodeRecord };
