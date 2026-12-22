/**
 * What the image command does when a generation fails: mark the artifact failed with the typed facts,
 * record the event and, for a background worker, tell the owner session. The effects are injected so the
 * wiring is testable without the artifact store or a spawned CLI.
 */

import type { ArtifactRecord } from "../artifacts/store.js";
import { describeImageFailure, type ImageFailureDescription } from "./errors.js";

export interface FailedArtifactPatch {
  status: "failed";
  summary: string;
  durationMs: number;
  metadata: Record<string, unknown>;
  metrics: Record<string, unknown>;
  output: Record<string, unknown>;
}

export interface FailedArtifactEvent {
  eventType: "failed";
  status: "failed";
  message: string;
  payload: Record<string, unknown>;
  source: "ravi.image";
  actor?: string;
}

export interface ImageFailureEffects {
  updateArtifact(
    id: string,
    patch: FailedArtifactPatch,
    options: { actor?: string; mergeMetadata: true; mergeMetrics: true },
  ): ArtifactRecord;
  appendArtifactEvent(id: string, event: FailedArtifactEvent): unknown;
  notifyOwnerSession(artifact: ArtifactRecord, status: "failed", message: string): void;
}

export function recordImageFailure(input: {
  artifactId: string;
  error: unknown;
  startedAt: number;
  now?: number;
  actor?: string;
  asyncWorker: boolean;
  effects: ImageFailureEffects;
}): ImageFailureDescription {
  const failure = describeImageFailure(input.error);
  const durationMs = (input.now ?? Date.now()) - input.startedAt;
  const typed = failure.details ? { errorDetails: failure.details } : {};
  const failedArtifact = input.effects.updateArtifact(
    input.artifactId,
    {
      status: "failed",
      summary: failure.summary,
      durationMs,
      metadata: { error: failure.message, ...typed },
      metrics: { durationMs },
      output: { error: failure.message, ...typed },
    },
    { ...(input.actor ? { actor: input.actor } : {}), mergeMetadata: true, mergeMetrics: true },
  );
  input.effects.appendArtifactEvent(failedArtifact.id, {
    eventType: "failed",
    status: "failed",
    message: failure.message,
    payload: { error: failure.message, ...typed },
    source: "ravi.image",
    ...(input.actor ? { actor: input.actor } : {}),
  });
  if (input.asyncWorker) {
    input.effects.notifyOwnerSession(failedArtifact, "failed", failure.ownerNotice);
  }
  return failure;
}
