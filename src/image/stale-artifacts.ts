/**
 * Reaper for image artifacts that never reach a final state.
 *
 * `ravi image generate` queues an artifact as `pending`, starts a detached worker and returns. The worker moves it to
 * `running` and then to `completed` or `failed`. When the worker process dies before it can say so (it never starts,
 * it is killed, the machine restarts), nothing else writes the final state: the artifact stayed `pending`/`running`
 * forever and the owner session was never told. This sweep is the single path that closes those artifacts: after a
 * deadline it marks them `failed` with a readable cause and tells the owner session once.
 */

import {
  ArtifactChangedError,
  appendArtifactEvent,
  getArtifact,
  listArtifacts,
  updateArtifact,
} from "../artifacts/store.js";
import type { ArtifactRecord } from "../artifacts/store.js";
import { logger } from "../utils/logger.js";

const log = logger.child("image:reaper");

/** A queued worker moves the artifact to `running` within seconds; five minutes without it means it never started. */
export const IMAGE_PENDING_DEADLINE_MS = 5 * 60 * 1000;
/**
 * The OpenAI client allows 10 minutes per attempt and 2 retries (3 attempts, 30 minutes plus back-off) and nothing
 * renews `updatedAt` during the call, so the deadline sits above that worst legitimate case.
 */
export const IMAGE_RUNNING_DEADLINE_MS = 45 * 60 * 1000;
/**
 * An artifact older than this is closed as `failed` without telling anyone: "ask for the image again" about a request
 * from weeks ago would wake a session and may spend money on an image nobody is waiting for.
 */
export const IMAGE_NOTIFY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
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
  /**
   * Tells the session that owns the artifact. It receives the `sessionKey` the runtime stamped when the artifact was
   * created, never the free `sessionName` label, which any caller of `ravi artifacts create/update` can write. A
   * failure here never undoes the `failed` state.
   */
  notifyOwner?: (sessionKey: string, message: string, artifact: ArtifactRecord) => Promise<void>;
}

function staleStatus(artifact: ArtifactRecord): "pending" | "running" | null {
  const status = artifact.status.trim().toLowerCase();
  return status === "pending" || status === "running" ? status : null;
}

function formatAge(ageMs: number): string {
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}

const ARTIFACT_ID_PATTERN = /^art_[a-z0-9_]{1,64}$/;

/**
 * The text goes to a session as a system notice and into the artifact's own events: it is built only from values the
 * core generates (the artifact id, the status and a number of minutes). Free fields of the artifact (provider, title,
 * prompt, session label) never enter it, because any caller of `ravi artifacts create/update` can write them.
 */
export function describeStaleImageArtifact(
  artifact: ArtifactRecord,
  previousStatus: "pending" | "running",
  ageMs: number,
): string {
  const minutes = formatAge(ageMs);
  const label = ARTIFACT_ID_PATTERN.test(artifact.id) ? `Image ${artifact.id}` : "An image";
  if (previousStatus === "pending") {
    return (
      `${label} was never generated: the background worker did not start within ${minutes}. ` +
      "Nothing was requested from the provider, so nothing was billed. Ask for the image again."
    );
  }
  return (
    `${label} did not finish: the background worker stopped answering ${minutes} after it started. ` +
    "The provider may already have generated and billed it, but the file was not saved. " +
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
    let failed: ArtifactRecord;
    try {
      failed = updateArtifact(
        current.id,
        {
          status: "failed",
          summary: `Image generation failed: ${message}`,
          metadata: { error: message, reaped: true, previousStatus },
          output: { error: message },
        },
        // Compare-and-set: a worker in another process that wrote after the read above keeps its result.
        { actor: "ravi.image.reaper", mergeMetadata: true, expectedUpdatedAt: current.updatedAt },
      );
    } catch (error) {
      if (error instanceof ArtifactChangedError) continue;
      throw error;
    }
    appendArtifactEvent(failed.id, {
      eventType: "failed",
      status: "failed",
      message,
      payload: { reaped: true, previousStatus, ageMs },
      source: "ravi.image.reaper",
    });

    let notified = false;
    const ownerKey = failed.sessionKey;
    if (options.notifyOwner && ageMs > IMAGE_NOTIFY_MAX_AGE_MS) {
      appendArtifactEvent(failed.id, {
        eventType: "notification_skipped",
        status: "failed",
        message: "The request is too old to ask its session to repeat it: closed without notifying anyone.",
        source: "ravi.image.reaper",
      });
    } else if (options.notifyOwner && !ownerKey) {
      appendArtifactEvent(failed.id, {
        eventType: "notification_skipped",
        status: "failed",
        message:
          "No session key stamped by the runtime on this artifact: no session was notified. See `ravi artifacts show`.",
        source: "ravi.image.reaper",
      });
    } else if (options.notifyOwner && ownerKey) {
      try {
        await options.notifyOwner(ownerKey, message, failed);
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

export interface ImageOwnerNotifierDeps {
  /** Current name of a session, by key; `null` when it no longer exists. */
  sessionNameForKey: (sessionKey: string) => string | null;
  publish: (sessionName: string, payload: Record<string, unknown>) => Promise<void>;
}

/**
 * The notifier the daemon hands to the sweep. It resolves the owner by the runtime-stamped session key at send time
 * (a renamed session is still found; a deleted one is an error recorded on the artifact) and sends a fixed-shape
 * system notice built from core values only.
 */
export function createImageOwnerNotifier(
  deps: ImageOwnerNotifierDeps,
): NonNullable<ReapStaleImageArtifactsOptions["notifyOwner"]> {
  return async (sessionKey, message, artifact) => {
    const sessionName = deps.sessionNameForKey(sessionKey);
    if (!sessionName) throw new Error("The session that asked for this image no longer exists.");
    await deps.publish(sessionName, {
      prompt: `[System] Inform: Artifact ${artifact.id} failed: ${message}`,
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
    });
  };
}
