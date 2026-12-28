/**
 * Reads an owner claim code out of a direct message before any agent sees it
 * (spec permissions/owner-claim). The session dispatcher calls this first for
 * every prompt; only a person's own direct message from a channel, holding just
 * a code, while a code is live, is taken. Everything else goes on untouched.
 *
 * A relay, a thread bootstrap, a task, a decision, a heartbeat or any prompt an
 * agent produced carries a turn origin or a marker and is never a claim: the
 * claimant is the platform sender the channel verified, nobody else.
 */
import { extractOwnerClaimCode } from "../permissions/owner-claim/code.js";
import {
  ownerClaimReplyText,
  redeemOwnerClaimCode,
  type OwnerClaimDependencies,
  type OwnerClaimRedeemResult,
} from "../permissions/owner-claim/service.js";
import { logger } from "../utils/logger.js";
import type { MessageTarget, RuntimeLaunchPrompt } from "./message-types.js";

const log = logger.child("runtime:owner-claim-intake");

export type OwnerClaimIntakeResult =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly reply: string;
      readonly target: MessageTarget;
      readonly result: Exclude<OwnerClaimRedeemResult, { kind: "not_a_claim" }>;
    };

/** A person's own direct message from a channel, and nothing an agent or the runtime produced. */
function isDirectChannelMessage(prompt: RuntimeLaunchPrompt): boolean {
  const record = prompt as unknown as Record<string, unknown>;
  if (record._turnOrigin !== undefined) return false;
  for (const marker of [
    "_decisionDeliveryId",
    "_taskAssignmentId",
    "_taskAssigneeInput",
    "_heartbeat",
    "_observation",
    "_observationNotice",
    "_taskRuntime",
    "_bridgeTurnId",
    "_skipTurn",
  ]) {
    if (record[marker] !== undefined && record[marker] !== false) return false;
  }
  const context = prompt.context;
  const source = prompt.source;
  if (!context || !source) return false;
  if (context.isGroup !== false) return false;
  if (!context.senderId?.trim() || !source.channel?.trim()) return false;
  return true;
}

export function interceptOwnerClaimPrompt(
  prompt: RuntimeLaunchPrompt,
  dependencies?: OwnerClaimDependencies,
): OwnerClaimIntakeResult {
  if (typeof prompt.prompt !== "string" || prompt.prompt.length > 400) return { handled: false };
  if (!isDirectChannelMessage(prompt)) return { handled: false };
  const code = extractOwnerClaimCode(prompt.prompt);
  if (!code) return { handled: false };

  const context = prompt.context as NonNullable<RuntimeLaunchPrompt["context"]>;
  const source = prompt.source as MessageTarget;
  const aliases = [source.rawSenderId, source.normalizedSenderId, context.rawSenderId, context.normalizedSenderId]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value) && value !== context.senderId);
  let result: OwnerClaimRedeemResult;
  try {
    result = redeemOwnerClaimCode(
      {
        code,
        sender: {
          channel: source.channel,
          senderId: context.senderId,
          ...(aliases.length ? { senderAliases: [...new Set(aliases)] } : {}),
          ...(context.accountId ? { accountId: context.accountId } : {}),
          ...(context.instanceId ? { instanceId: context.instanceId } : {}),
          ...(context.senderName ? { senderName: context.senderName } : {}),
        },
      },
      dependencies,
    );
  } catch (error) {
    // A broken store never swallows a message silently: the person's text goes on to the agent.
    log.warn("Owner claim could not be read; the message goes on", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { handled: false };
  }
  if (result.kind === "not_a_claim") return { handled: false };
  return { handled: true, reply: ownerClaimReplyText(result), target: source, result };
}
