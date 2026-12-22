import { auditPullTargets, type PullRequestReader } from "./audit.js";
import { isFullSha, readPullLifecycle, reviewBriefTarget, reviewGithubRead } from "./review-dispatch.js";
import { isRuntimeReviewRecord, type ReviewThreadRecord } from "./review-liveness.js";

export interface ReviewResumePorts {
  readThread: (id: string) => ReviewThreadRecord | null;
  requestIdForKey: (parent: string, key: string) => string;
  readPull?: PullRequestReader;
  followedRepositories?: () => ReadonlySet<string>;
}

export interface HeldThreadStart {
  requestId: string;
  parentSessionKey: string;
  childSessionKey: string;
}

export type ReviewResumeDecision = "keep" | "obsolete" | "retry";

/** Only the persisted runtime review can select a PR. Neither message text nor a session name is authority. */
function boundThread(start: HeldThreadStart, ports: ReviewResumePorts) {
  const record = ports.readThread(start.requestId);
  if (
    !record ||
    record.requestId !== start.requestId ||
    record.parentSessionKey !== start.parentSessionKey ||
    record.childSessionKey !== start.childSessionKey
  )
    return;
  return record;
}

export function boundReview(start: HeldThreadStart, ports: ReviewResumePorts) {
  const record = boundThread(start, ports);
  return record && isRuntimeReviewRecord(record, ports.requestIdForKey) ? record : undefined;
}

export function sameReviewAttempt(a: HeldThreadStart, b: HeldThreadStart | undefined): boolean {
  return (
    !!b &&
    a.requestId === b.requestId &&
    a.parentSessionKey === b.parentSessionKey &&
    a.childSessionKey === b.childSessionKey
  );
}

export function heldReviewState(start: HeldThreadStart, ports: ReviewResumePorts) {
  const record = boundThread(start, ports);
  if (!record) return "retry";
  if (!isRuntimeReviewRecord(record, ports.requestIdForKey)) return "keep";
  if (record.status === "closed" || record.status === "failed") return "obsolete";
  const target = reviewBriefTarget(record.initialPrompt ?? "");
  return record.status === "open" && target ? target : "retry";
}

/** A partial read is not proof of a live head. Reuse the audit's repository boundary and read deadline. */
export async function reviewResumeDecision(
  start: HeldThreadStart,
  ports: ReviewResumePorts,
): Promise<ReviewResumeDecision> {
  const target = heldReviewState(start, ports);
  if (typeof target === "string") return target;
  const read = ports.readPull ?? ((pr) => readPullLifecycle(pr, reviewGithubRead()));
  const { findings } = await auditPullTargets(
    [{ id: start.requestId, target }],
    async (pr) => {
      const result = await read(pr);
      if (!result || !("state" in result) || (result.state === "open" && !isFullSha(result.headSha ?? "")))
        throw new Error("Review resume needs the current PR head");
      return result;
    },
    { followedRepositories: ports.followedRepositories },
  );
  // The thread may have closed while we waited for GitHub.
  const fresh = heldReviewState(start, ports);
  if (typeof fresh === "string") return fresh === "obsolete" ? fresh : "retry";
  if (target.repo !== fresh.repo || target.pr !== fresh.pr || target.sha !== fresh.sha) return "retry";
  switch (findings[0]?.verdict) {
    case "live":
      return "keep";
    case "pr-ended":
    case "head-moved":
      return "obsolete";
    default:
      return "retry";
  }
}
