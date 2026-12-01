/**
 * The state of a followed PR, read from GitHub: whether it is still open, and how the check-runs of its
 * head SHA ended. The waiting-thread rule uses it to tell a CI wait that is over (merged, closed, CI
 * finished, no run at all) from one that is still running, instead of asking the thread's model to look.
 *
 * The reader is the caller's (the daemon passes the authenticated client `ravi pr publish` and the review
 * dispatch use). Reading only: nothing here changes the PR, the follow or the thread. Any failure to read (no `gh`, no
 * network, unknown PR) is `null`, and the caller keeps its previous behaviour: what could not be verified
 * is not declared finished.
 */

export type PrLifecycleState = "open" | "merged" | "closed";
/**
 * `none`: the head SHA has no check-run at all. `pending`: at least one run has not completed.
 * `inconclusive`: every run completed, none red and none green (only cancelled, skipped, neutral or stale:
 * a run cancelled by concurrency, a base change with no new run). That is not green.
 */
export type PrChecksState = "success" | "failure" | "pending" | "none" | "inconclusive";

export interface PrCiState {
  pr: PrLifecycleState;
  headSha: string | null;
  checks: PrChecksState;
}

export interface CheckRunLike {
  status?: string | null;
  conclusion?: string | null;
}

/** Conclusions that make a finished run red. `cancelled`, `skipped` and `neutral` do not. */
const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "startup_failure"]);

export function summarizeCheckRuns(runs: readonly CheckRunLike[]): PrChecksState {
  if (runs.length === 0) return "none";
  if (runs.some((run) => (run.status ?? "").toLowerCase() !== "completed")) return "pending";
  if (runs.some((run) => FAILING_CONCLUSIONS.has((run.conclusion ?? "").toLowerCase()))) return "failure";
  if (!runs.some((run) => (run.conclusion ?? "").toLowerCase() === "success")) return "inconclusive";
  return "success";
}

/** `owner/repo#123` → its parts; null for anything else. */
export function parsePrRef(ref: string): { repo: string; prNumber: number } | null {
  const separator = ref.lastIndexOf("#");
  if (separator <= 0) return null;
  const repo = ref.slice(0, separator);
  const prNumber = Number.parseInt(ref.slice(separator + 1), 10);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(prNumber) || prNumber <= 0) return null;
  return { repo, prNumber };
}

export type GhApiReader = (path: string) => Promise<unknown>;

/** Reads the PR and the check-runs of its head. Null when anything could not be read. */
export async function readPrCiState(ref: string, ghApi: GhApiReader): Promise<PrCiState | null> {
  const parsed = parsePrRef(ref);
  if (!parsed) return null;
  try {
    const pull = (await ghApi(`repos/${parsed.repo}/pulls/${parsed.prNumber}`)) as {
      state?: string;
      merged_at?: string | null;
      merged?: boolean;
      head?: { sha?: string };
    };
    const headSha = typeof pull?.head?.sha === "string" ? pull.head.sha : null;
    const merged = Boolean(pull?.merged) || (typeof pull?.merged_at === "string" && pull.merged_at.length > 0);
    const state = (pull?.state ?? "").toLowerCase();
    if (state !== "open" && state !== "closed") return null;
    const pr: PrLifecycleState = merged ? "merged" : state === "open" ? "open" : "closed";
    if (pr !== "open" || !headSha) return { pr, headSha, checks: "none" };
    const checks = (await ghApi(`repos/${parsed.repo}/commits/${headSha}/check-runs?per_page=100`)) as {
      check_runs?: CheckRunLike[];
    };
    if (!Array.isArray(checks?.check_runs)) return null;
    return { pr, headSha, checks: summarizeCheckRuns(checks.check_runs) };
  } catch {
    // no-cause: A state that could not be read is never declared finished; the caller keeps the recheck.
    return null;
  }
}
