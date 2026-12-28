import { logger } from "../utils/logger.js";
import { handoffRefSha, parsePullRequestHandoffRef } from "./review-dispatch.js";
import type { Handoff } from "./store.js";

const log = logger.child("handoffs:events");

export type HandoffEventType = "pending" | "acknowledged" | "stale";

/**
 * `ravi.handoff.<type>`: the contract observers consume as a ready-made
 * condition (they never infer a wait from report text). Best effort: a lost
 * event never changes the stored handoff, which stays the source of truth.
 */
export function handoffEventPayload(type: HandoffEventType, handoff: Handoff, now: number): Record<string, unknown> {
  return {
    type: `handoff.${type}`,
    handoffId: handoff.id,
    threadSession: handoff.childSessionKey,
    parentSession: handoff.parentSessionKey,
    kind: handoff.kind,
    ...(handoffRefSha(handoff.ref) ? { sha: handoffRefSha(handoff.ref) } : {}),
    ...(parsePullRequestHandoffRef(handoff.ref) ? { pr: parsePullRequestHandoffRef(handoff.ref)!.pr } : {}),
    since: handoff.createdAt,
    ageMin: Math.max(0, Math.floor((now - handoff.createdAt) / 60_000)),
    ...(handoff.ackReason ? { reason: handoff.ackReason } : {}),
  };
}

type HandoffEventPublisher = (subject: string, payload: Record<string, unknown>) => Promise<void>;
let publisherOverride: HandoffEventPublisher | null = null;

/** Tests replace the publisher so a test never sends events to the host's NATS (review of #1435, N2). */
export function setHandoffEventPublisherForTest(publisher: HandoffEventPublisher | null): void {
  publisherOverride = publisher;
}

export async function publishHandoffEvent(type: HandoffEventType, handoff: Handoff, now: number): Promise<void> {
  if (publisherOverride) {
    await publisherOverride(`ravi.handoff.${type}`, handoffEventPayload(type, handoff, now));
    return;
  }
  try {
    const { publish } = await import("../nats.js");
    await publish(`ravi.handoff.${type}`, handoffEventPayload(type, handoff, now), { quietConnect: true });
  } catch (error) {
    log.debug("Handoff event not published", {
      type,
      handoffId: handoff.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The events of a wait `openHandoff` recorded, published after its commit. */
export async function publishOpenedHandoff(
  { handoff, superseded }: { handoff: Handoff; superseded: Handoff[] },
  now: number,
): Promise<Handoff> {
  for (const old of superseded) await publishHandoffEvent("acknowledged", { ...old, ackReason: "superseded" }, now);
  // A wait recorded already closed never was pending: one event, not a pending that vanishes.
  await publishHandoffEvent(handoff.status === "open" ? "pending" : "acknowledged", handoff, now);
  return handoff;
}
