/**
 * Reaper for image artifacts that never reach a final state.
 *
 * `ravi image generate` queues an artifact as `pending`, starts a detached worker and returns. The worker moves it to
 * `running` and then to `completed` or `failed`. When the worker process dies before it can say so (it never starts,
 * it is killed, the machine restarts), nothing else writes the final state: the artifact stayed `pending`/`running`
 * forever and the owner session was never told. This sweep is the single path that closes those artifacts: after a
 * deadline it marks them `failed` with a readable cause and tells the owner session once.
 */

import { appendArtifactEvent, getArtifact, listArtifacts, updateArtifact } from "../artifacts/store.js";
import type { ArtifactRecord } from "../artifacts/store.js";
import { logger } from "../utils/logger.js";

const log = logger.child("image:reaper");

/** A queued worker moves the artifact to `running` within seconds; five minutes without it means it never started. */
export const IMAGE_PENDING_DEADLINE_MS = 5 * 60 * 1000;
/** Provider calls end in minutes; thirty without a final state means the worker is gone. */
export const IMAGE_RUNNING_DEADLINE_MS = 30 * 60 * 1000;
export const IMAGE_REAPER_INTERVAL_MS = 5 * 60 * 1000;

const PAGE_SIZE = 200;
const MAX_ARTIFACTS_PER_SWEEP = 2000;

export interface ReapedImageArtifact {
  id: string;
  previousStatus: "pending" | "running";
  ageMs: number;
  notified: boolean;
}

export interface ReapStaleImageArtifactsOptions {
  now?: () => number;
  pendingDeadlineMs?: number;
  runningDeadlineMs?: number;
  /** Tells the owner session. A failure here never undoes the `failed` state. */
  notifyOwner?: (target: string, message: string, artifact: ArtifactRecord) => Promise<void>;
}

function staleStatus(artifact: ArtifactRecord): "pending" | "running" | null {
  const status = artifact.status.trim().toLowerCase();
  return status === "pending" || status === "running" ? status : null;
}

export function describeStaleImageArtifact(
  artifact: ArtifactRecord,
  previousStatus: "pending" | "running",
  ageMs: number,
): string {
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  const provider = artifact.provider ? ` (${artifact.provider})` : "";
  if (previousStatus === "pending") {
    return (
      `Image ${artifact.id}${provider} was never generated: the background worker did not start within ${minutes} min. ` +
      "Nothing was requested from the provider, so nothing was billed. Ask for the image again."
    );
  }
  return (
    `Image ${artifact.id}${provider} did not finish: the background worker stopped answering ${minutes} min after it ` +
    "started. The provider may already have generated and billed it, but the file was not saved. " +
    "Ask for the image again; check the provider usage before repeating many times."
  );
}

function allOpenImageArtifacts(): ArtifactRecord[] {
  const found: ArtifactRecord[] = [];
  for (const lifecycle of ["pending", "running"] as const) {
    for (let offset = 0; offset < MAX_ARTIFACTS_PER_SWEEP; offset += PAGE_SIZE) {
      const page = listArtifacts({ kind: "image", lifecycle, limit: PAGE_SIZE, offset });
      found.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
  }
  return found;
}

export async function reapStaleImageArtifacts(
  options: ReapStaleImageArtifactsOptions = {},
): Promise<ReapedImageArtifact[]> {
  const now = options.now ?? Date.now;
  const pendingDeadlineMs = options.pendingDeadlineMs ?? IMAGE_PENDING_DEADLINE_MS;
  const runningDeadlineMs = options.runningDeadlineMs ?? IMAGE_RUNNING_DEADLINE_MS;
  const reaped: ReapedImageArtifact[] = [];

  for (const listed of allOpenImageArtifacts()) {
    const listedStatus = staleStatus(listed);
    if (!listedStatus) continue;
    const deadline = listedStatus === "pending" ? pendingDeadlineMs : runningDeadlineMs;
    if (now() - listed.updatedAt < deadline) continue;

    // Read again right before writing: a worker that finished in the meantime must keep its `completed`.
    const current = getArtifact(listed.id);
    if (!current || current.updatedAt !== listed.updatedAt) continue;
    const previousStatus = staleStatus(current);
    if (!previousStatus) continue;

    const ageMs = now() - current.updatedAt;
    const message = describeStaleImageArtifact(current, previousStatus, ageMs);
    const failed = updateArtifact(
      current.id,
      {
        status: "failed",
        summary: `Image generation failed: ${message}`,
        metadata: { error: message, reaped: true, previousStatus },
        output: { error: message },
      },
      { actor: "ravi.image.reaper", mergeMetadata: true },
    );
    appendArtifactEvent(failed.id, {
      eventType: "failed",
      status: "failed",
      message,
      payload: { reaped: true, previousStatus, ageMs },
      source: "ravi.image.reaper",
    });

    let notified = false;
    const target = failed.sessionName ?? failed.sessionKey;
    if (target && options.notifyOwner) {
      try {
        await options.notifyOwner(target, message, failed);
        notified = true;
        appendArtifactEvent(failed.id, {
          eventType: "notified",
          status: "failed",
          message: "Owner session told that the image generation failed",
          source: "ravi.image.reaper",
        });
      } catch (error) {
        appendArtifactEvent(failed.id, {
          eventType: "notification_failed",
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
          source: "ravi.image.reaper",
        });
      }
    }
    reaped.push({ id: failed.id, previousStatus, ageMs, notified });
  }

  return reaped;
}

export function startImageArtifactReaper(
  options: ReapStaleImageArtifactsOptions & { intervalMs?: number } = {},
): () => void {
  const run = () => {
    reapStaleImageArtifacts(options)
      .then((reaped) => {
        if (reaped.length > 0) {
          log.warn("Closed image artifacts whose worker never finished", {
            count: reaped.length,
            ids: reaped.map((item) => item.id),
          });
        }
      })
      .catch((error) => log.warn("Image artifact sweep failed; the next tick tries again", { error }));
  };
  run();
  const timer = setInterval(run, options.intervalMs ?? IMAGE_REAPER_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
