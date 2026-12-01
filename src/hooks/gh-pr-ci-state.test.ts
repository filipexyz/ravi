import { describe, expect, it } from "bun:test";
import { ciWaitPendingNote, ciWaitSettlement } from "../channels/slack/thread-wait.js";
import { parsePrRef, readPrCiState, summarizeCheckRuns } from "./gh-pr-ci-state.js";

describe("summarizeCheckRuns", () => {
  it("none without runs, pending while one runs, failure on a red conclusion, success otherwise", () => {
    expect(summarizeCheckRuns([])).toBe("none");
    expect(summarizeCheckRuns([{ status: "completed", conclusion: "success" }, { status: "queued" }])).toBe("pending");
    expect(
      summarizeCheckRuns([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "failure" },
      ]),
    ).toBe("failure");
    expect(summarizeCheckRuns([{ status: "completed", conclusion: "timed_out" }])).toBe("failure");
    // A cancelled or skipped job (a runner that never picked it up) does not make CI red.
    expect(
      summarizeCheckRuns([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "cancelled" },
        { status: "completed", conclusion: "skipped" },
        { status: "completed", conclusion: "neutral" },
      ]),
    ).toBe("success");
    // Only cancelled/skipped/neutral (a run cancelled by concurrency, no new run): not green.
    expect(summarizeCheckRuns([{ status: "completed", conclusion: "cancelled" }])).toBe("inconclusive");
    expect(
      summarizeCheckRuns([
        { status: "completed", conclusion: "cancelled" },
        { status: "completed", conclusion: "skipped" },
        { status: "completed", conclusion: "neutral" },
      ]),
    ).toBe("inconclusive");
  });

  it("a wait whose head only has cancelled runs settles, but never as green", () => {
    const settlement = ciWaitSettlement({ pr: "open", headSha: "2a6af117cc3d", checks: "inconclusive" });
    expect(settlement.settled).toBe(true);
    if (settlement.settled) {
      expect(settlement.headline).not.toContain("verde");
      expect(settlement.headline).toContain("cancelados");
    }
  });
});

describe("parsePrRef", () => {
  it("accepts owner/repo#n only", () => {
    expect(parsePrRef("filipexyz/ravi-console#187")).toEqual({ repo: "filipexyz/ravi-console", prNumber: 187 });
    expect(parsePrRef("ravi#1")).toBeNull();
    expect(parsePrRef("a/b#x")).toBeNull();
    expect(parsePrRef("a/b;rm#1")).toBeNull();
  });
});

describe("readPrCiState", () => {
  function api(routes: Record<string, unknown>) {
    const calls: string[] = [];
    return {
      calls,
      read: async (path: string) => {
        calls.push(path);
        if (!(path in routes)) throw new Error(`404 ${path}`);
        return routes[path];
      },
    };
  }

  it("a merged PR is merged, without reading its checks", async () => {
    const gh = api({
      "repos/filipexyz/ravi/pulls/995": { state: "closed", merged_at: "2026-12-01T12:52:41Z", head: { sha: "s" } },
    });
    expect(await readPrCiState("filipexyz/ravi#995", gh.read)).toEqual({ pr: "merged", headSha: "s", checks: "none" });
    expect(gh.calls).toHaveLength(1);
  });

  it("a closed PR without merge is closed", async () => {
    const gh = api({ "repos/o/r/pulls/2": { state: "closed", merged_at: null, head: { sha: "s" } } });
    expect(await readPrCiState("o/r#2", gh.read)).toMatchObject({ pr: "closed" });
  });

  it("an open PR reads the check-runs of its head SHA", async () => {
    const gh = api({
      "repos/o/r/pulls/187": { state: "open", merged_at: null, head: { sha: "7b929e48" } },
      "repos/o/r/commits/7b929e48/check-runs?per_page=100": {
        check_runs: [
          { status: "completed", conclusion: "success" },
          { status: "completed", conclusion: "skipped" },
        ],
      },
    });
    expect(await readPrCiState("o/r#187", gh.read)).toEqual({ pr: "open", headSha: "7b929e48", checks: "success" });
  });

  it("anything it cannot read is null, never a finished state", async () => {
    expect(await readPrCiState("o/r#1", api({}).read)).toBeNull();
    expect(await readPrCiState("not-a-ref", api({}).read)).toBeNull();
    const noChecks = api({ "repos/o/r/pulls/3": { state: "open", head: { sha: "x" } } });
    expect(await readPrCiState("o/r#3", noChecks.read)).toBeNull();
    expect(await readPrCiState("o/r#4", api({ "repos/o/r/pulls/4": { state: "weird" } }).read)).toBeNull();
  });
});

describe("ciWaitSettlement", () => {
  it("merged, closed, green, red and no run settle the wait; a run in progress or an unread state do not", () => {
    expect(ciWaitSettlement({ pr: "merged", headSha: "a", checks: "none" })).toMatchObject({ settled: true });
    expect(ciWaitSettlement({ pr: "closed", headSha: "a", checks: "none" })).toMatchObject({ settled: true });
    expect(ciWaitSettlement({ pr: "open", headSha: "a", checks: "success" })).toMatchObject({ settled: true });
    expect(ciWaitSettlement({ pr: "open", headSha: "a", checks: "failure" })).toMatchObject({ settled: true });
    expect(ciWaitSettlement({ pr: "open", headSha: "a", checks: "none" })).toMatchObject({ settled: true });
    expect(ciWaitSettlement({ pr: "open", headSha: "a", checks: "pending" })).toEqual({ settled: false });
    expect(ciWaitSettlement(null)).toEqual({ settled: false });
    expect(ciWaitPendingNote({ pr: "open", headSha: "abcdef0123", checks: "pending" })).toBe(
      "CI ainda rodando no head abcdef01.",
    );
  });
});
