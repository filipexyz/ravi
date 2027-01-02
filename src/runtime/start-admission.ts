import { createHash } from "node:crypto";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeSessionStartLane } from "./session-pool.js";

export function isRuntimeSessionServing(session: RuntimeHostStreamingSession): boolean {
  return Boolean(
    session.starting ||
      session.turnActive ||
      session.compacting ||
      session.toolRunning ||
      session.toolResultDeliveryPending ||
      session.pendingMessages.length ||
      session.pendingWake,
  );
}

export interface RuntimeStartCapacitySnapshot {
  lane: RuntimeSessionStartLane;
  reason: string;
  active: number;
  reserved: number;
  max: number;
  backgroundLimit: number;
  queuePosition: number | null;
  occupants: Array<{
    sessionName: string;
    agentId: string;
    provider?: string;
    state: string;
    inactiveMs: number;
  }>;
  largestConsumer: { agentId: string; slots: number } | null;
}

/** Broker planning failed before handoff, so a buffered delivery can return to waiting. */
export class RuntimePlanningFailure extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Runtime planning failed", { cause });
    this.name = "RuntimePlanningFailure";
  }
}

/** A pre-handoff target change returns the receipt to its current recovery owner. */
export class RecoveryTargetChanged extends RuntimePlanningFailure {
  constructor() {
    super(new Error("Recovery session changed before handoff"));
    this.name = "RecoveryTargetChanged";
  }
}

/** Only a proven refusal before provider handoff may release an admission claim. */
export function isRetryableStartRefusal(error: unknown): error is RuntimeStartCapacityError | RuntimePlanningFailure {
  return error instanceof RuntimeStartCapacityError || error instanceof RuntimePlanningFailure;
}

/** Rejection before provider handoff: the transport must retain the original delivery. */
export class RuntimeStartCapacityError extends Error {
  readonly code = "RUNTIME_START_CAPACITY";
  constructor(readonly capacity: RuntimeStartCapacitySnapshot) {
    super(`Runtime start refused: ${capacity.reason} (${capacity.active + capacity.reserved}/${capacity.max} slots)`);
    this.name = "RuntimeStartCapacityError";
  }
}

export function runtimeStartReceiptKey(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  transportIdentity: string,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([sessionName, transportIdentity, prompt]))
    .digest("hex");
  return `runtime-start:${digest}`;
}

const manualPrefix = "manual-retained:";

export function manualRetainedReceipt(itemId: string): string {
  return manualPrefix + itemId;
}

export function manualRetainedItem(receipt?: string): string | undefined {
  return receipt?.startsWith(manualPrefix) ? receipt.slice(manualPrefix.length) : undefined;
}
