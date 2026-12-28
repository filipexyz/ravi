import { createHash } from "node:crypto";
import { reportErrorDiagnostic } from "../utils/error-reporting.js";
import { logger } from "../utils/logger.js";
import type { ChannelOutboundJob } from "./outbound-stream.js";
import {
  resolveSlackAutomaticOutputContext,
  SlackAutomaticOutputOriginError,
} from "./slack/automatic-output-origin.js";
import {
  assertSlackAutomaticTerminalPart,
  getSlackAutomaticTerminalManifest,
  slackAutomaticTerminalResponseId,
  type SlackAutomaticTerminalManifest,
} from "./slack/automatic-terminal-manifest.js";

const log = logger.child("channels:outbound-text-identity");

export type PreparedOutboundText =
  | { kind: "unrelated" }
  | { kind: "suppressed"; reason: string }
  | { kind: "terminal"; manifest: SlackAutomaticTerminalManifest; partId: string; partFingerprint: string };

/**
 * Classifies a job as unrelated, suppressed, or an exact frozen terminal text
 * part by checking durable origin, session/chat/destination, manifest and bytes.
 * A terminal fingerprint combines the manifest fingerprint and canonical part
 * ID; publication/emit IDs only correlate wrappers and do not define the part.
 * Expected origin and membership failures become suppression classifications;
 * unexpected origin-resolution or manifest-read errors propagate for retry.
 * This preparation neither reserves admission nor writes a send receipt.
 */
export function prepareOutboundText(job: ChannelOutboundJob): PreparedOutboundText {
  const suppressed = (reason: string): PreparedOutboundText => ({ kind: "suppressed", reason });
  let context;
  try {
    context = resolveSlackAutomaticOutputContext(job);
  } catch (error) {
    if (error instanceof SlackAutomaticOutputOriginError) return suppressed("slack_bot_reply_origin_invalid");
    throw error;
  }
  if (!context || job.request.content.type !== "text") return { kind: "unrelated" };
  if (
    job.request.origin.sessionName !== job.request.origin.automatic?.binding.sessionId ||
    (job.request.target.canonicalChatId !== undefined &&
      job.request.target.canonicalChatId !== context.target.canonicalChatId)
  )
    return suppressed("slack_bot_reply_origin_invalid");
  if (job.request.origin.responsePhase === "commentary") return suppressed("slack_bot_reply_commentary");
  const responseId = slackAutomaticTerminalResponseId(context.turnId, context.target);
  if (job.request.origin.automaticTerminalResponseId && job.request.origin.automaticTerminalResponseId !== responseId) {
    return suppressed("slack_bot_reply_identity_conflict");
  }
  const manifest = getSlackAutomaticTerminalManifest(responseId);
  if (!manifest) return suppressed("slack_bot_reply_manifest_missing");
  if (manifest.kind === "cancelled") return suppressed("slack_bot_reply_cancelled");
  if (
    manifest.scope !== context.scope ||
    manifest.sourceId !== context.sourceId ||
    manifest.sourceReceivedAt !== context.sourceReceivedAt ||
    manifest.turnId !== context.turnId ||
    manifest.kind !== job.request.origin.responsePhase ||
    manifest.target.canonicalChatId !== context.target.canonicalChatId
  )
    return suppressed("slack_bot_reply_identity_conflict");
  let partId: string;
  try {
    partId = assertSlackAutomaticTerminalPart(manifest, { type: "text", text: job.request.content.text });
  } catch (error) {
    reportErrorDiagnostic(log, "Automatic terminal text identity rejected", error, {
      operation: "outbound_terminal_part_identity",
    });
    return suppressed("slack_bot_reply_identity_conflict");
  }
  // Wrapper emit IDs are correlation only. Every representation of this exact
  // text part shares the provider token, send lease and durable receipt.
  const partFingerprint = createHash("sha256")
    .update(JSON.stringify([manifest.requestFingerprint, partId]))
    .digest("hex");
  return { kind: "terminal", manifest, partId, partFingerprint };
}

/** The consumer and the outbox must agree on the durable delivery identity. */
export function outboundReceiptKey(job: ChannelOutboundJob, automatic: PreparedOutboundText): string {
  return automatic.kind === "terminal" ? automatic.partId : job.request.idempotencyKey;
}
