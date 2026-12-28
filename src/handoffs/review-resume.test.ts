import { describe, expect, it, mock } from "bun:test";
import { boundReview, sameReviewAttempt, reviewResumeDecision, type ReviewResumePorts } from "./review-resume.js";
import { reviewThreadKey } from "./review-dispatch.js";

const target = { repo: "o/r", pr: 1484, sha: "ddba6b8" + "a".repeat(33) };
const start = { requestId: reviewThreadKey(target), parentSessionKey: "parent", childSessionKey: "child" };
const record = {
  ...start,
  status: "open",
  createdAt: 1,
  initialPrompt: `Revisão independente: o/r #1484 @ ddba6b8\n- SHA a revisar: ${target.sha}`,
};
function ports(over: Partial<ReviewResumePorts> = {}): ReviewResumePorts {
  return {
    readThread: () => record,
    requestIdForKey: (_, key) => key,
    followedRepositories: () => new Set(["o/r"]),
    readPull: async () => ({ state: "open", headSha: target.sha }),
    ...over,
  };
}
describe("held review resume", () => {
  it("coalesces only the persisted review with the same request, parent and child", () => {
    expect(boundReview(start, ports())).toEqual(record);
    expect(sameReviewAttempt(start, { ...start })).toBe(true);
    for (const key of ["requestId", "parentSessionKey", "childSessionKey"] as const) {
      const other = { ...start, [key]: "different" };
      expect(sameReviewAttempt(start, other)).toBe(false);
      expect(boundReview(other, ports())).toBeUndefined();
    }
    expect(
      boundReview({ ...start, requestId: "manual" }, ports({ readThread: () => ({ ...record, requestId: "manual" }) })),
    ).toBeUndefined();
  });
  it("drops only the closed attempt and keeps a fresh request on the same PR", async () => {
    const read = mock(async () => null);
    expect(
      await reviewResumeDecision(start, ports({ readThread: () => ({ ...record, status: "closed" }), readPull: read })),
    ).toBe("obsolete");
    expect(read).not.toHaveBeenCalled();
    expect(await reviewResumeDecision(start, ports())).toBe("keep");
  });
  it("checks the full head even with an identical short SHA, and respects PR closure", async () => {
    expect(
      await reviewResumeDecision(
        start,
        ports({ readPull: async () => ({ state: "open", headSha: "ddba6b8" + "b".repeat(33) }) }),
      ),
    ).toBe("obsolete");
    expect(await reviewResumeDecision(start, ports({ readPull: async () => ({ state: "merged" }) }))).toBe("obsolete");
  });
  it("an unreadable or incomplete head does not run or discard the request", async () => {
    expect(
      await reviewResumeDecision(
        start,
        ports({
          readPull: async () => {
            throw new Error("timeout");
          },
        }),
      ),
    ).toBe("retry");
    expect(await reviewResumeDecision(start, ports({ readPull: async () => ({ state: "open", headSha: null }) }))).toBe(
      "retry",
    );
    const read = mock(async () => null);
    expect(await reviewResumeDecision(start, ports({ readPull: read, followedRepositories: () => new Set() }))).toBe(
      "retry",
    );
    expect(read).not.toHaveBeenCalled();
  });
  it("rechecks ownership and thread closure after the remote read and ignores a manual lookalike", async () => {
    let status = "open";
    expect(
      await reviewResumeDecision(
        start,
        ports({
          readThread: () => ({ ...record, status }),
          readPull: async () => {
            status = "closed";
            return { state: "open", headSha: target.sha };
          },
        }),
      ),
    ).toBe("obsolete");
    const read = mock(async () => null);
    expect(
      await reviewResumeDecision(
        start,
        ports({ readThread: () => ({ ...record, childSessionKey: "different" }), readPull: read }),
      ),
    ).toBe("retry");
    expect(
      await reviewResumeDecision(
        { ...start, requestId: "manual" },
        ports({ readThread: () => ({ ...record, requestId: "manual" }), readPull: read }),
      ),
    ).toBe("keep");
    expect(read).not.toHaveBeenCalled();
  });
});
