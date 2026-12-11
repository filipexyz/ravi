import { logger } from "../utils/logger.js";
import { markPullRequestForRead } from "./reconcile.js";

const log = logger.child("handoffs:pr-events");

/** The PR lifecycle events the GitHub watch already publishes; the handoffs read no GitHub themselves. */
export const HANDOFF_PR_EVENT_TOPICS = [
  "ravi.watch.github.pull_request.merged",
  "ravi.watch.github.pull_request.closed",
] as const;

/**
 * The watch reported a PR merged or closed: the reconciler reads that PR on its next tick, ahead of the others.
 * The event closes no wait and retires no thread itself. Only the read does, by each wait's own canonical ref and
 * for a followed repository, so a ref the read would not tie (`o/r#1@next`) is never closed by an event, and the
 * retirement of a review thread never depends on which of the two saw the PR end first (review of #1435, B10-B12).
 * Returns whether the event named a PR.
 */
export async function handleHandoffPullRequestEvent(
  _topic: string,
  data: Record<string, unknown> | undefined,
): Promise<boolean> {
  const payload = (data?.payload ?? {}) as { repository?: unknown; number?: unknown };
  const repo = typeof payload.repository === "string" ? payload.repository.trim() : "";
  const number = typeof payload.number === "number" ? payload.number : Number(payload.number);
  if (!repo || !Number.isSafeInteger(number) || number <= 0) return false;
  markPullRequestForRead(repo, number);
  return true;
}

export function startHandoffPullRequestListener(): { stop(): Promise<void> } {
  const controller = new AbortController();
  const loop = (async () => {
    const { nats } = await import("../nats.js");
    for (const topic of HANDOFF_PR_EVENT_TOPICS) {
      void (async () => {
        try {
          for await (const event of nats.subscribe(topic, { signal: controller.signal })) {
            try {
              await handleHandoffPullRequestEvent(event.topic, event.data as Record<string, unknown>);
            } catch (error) {
              log.warn("Handoff PR event not applied", {
                topic: event.topic,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } catch (error) {
          if (!controller.signal.aborted)
            log.warn("Handoff PR event subscription ended", {
              topic,
              error: error instanceof Error ? error.message : String(error),
            });
        }
      })();
    }
  })();
  return {
    async stop() {
      controller.abort();
      await loop.catch((error) => {
        log.warn("Handoff PR event listener did not start", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
  };
}
