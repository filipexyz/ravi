import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { GET, POST, maxDuration } from "@/app/api/internal/admin/bugs/triage-jobs/run/route";
import bugsModule from "../../../modules/bugs/module.json";
import { runBugTriageJobs } from "./bug-triage-jobs";
import { handleBugTriageTickHttp } from "./bug-triage-tick";

const ADMIN = "admin-test-".repeat(4);
const CRON = "cron-test-".repeat(4);
const keys = ["RAVI_ADMIN_TOKEN", "CRON_SECRET", "RAVI_BUG_TRIAGE_API_BASE", "RAVI_BUG_TRIAGE_API_KEY"];
let previous: Record<string, string | undefined>;
let calls: number[];
let ip = 0;

beforeEach(() => {
  previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.RAVI_ADMIN_TOKEN = ADMIN;
  process.env.CRON_SECRET = CRON;
  delete process.env.RAVI_BUG_TRIAGE_API_BASE;
  delete process.env.RAVI_BUG_TRIAGE_API_KEY;
  calls = [];
});

afterEach(() => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
});

function request(method: string, token?: string, body?: string) {
  return new Request("https://console.test/api/internal/admin/bugs/triage-jobs/run?limit=25", {
    method,
    headers: { "x-forwarded-for": `10.20.0.${++ip}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body,
  });
}

const run: typeof runBugTriageJobs = async (input) => {
  calls.push(input?.limit ?? 0);
  return { claimed: 1, completed: 1, failed: 0 };
};

describe("bug triage scheduled and manual HTTP execution", () => {
  test("cron auth fails closed, including an admin bearer and forged schedule header", async () => {
    const missing = await handleBugTriageTickHttp(request("GET", CRON), { cronSecret: () => undefined, run });
    expect(missing.status).toBe(503);
    expect((await missing.json()).code).toBe("cron_secret_not_configured");
    for (const token of [undefined, "wrong", ADMIN, "é".repeat(CRON.length)]) {
      const req = request("GET", token);
      req.headers.set("x-vercel-cron-schedule", "* * * * *");
      expect((await handleBugTriageTickHttp(req, { run })).status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  test("POST requires admin auth; cron bearer cannot run manual batches", async () => {
    for (const token of [undefined, "wrong", CRON]) {
      expect((await handleBugTriageTickHttp(request("POST", token, "{}"), { run })).status).toBe(401);
    }
    delete process.env.RAVI_ADMIN_TOKEN;
    expect((await handleBugTriageTickHttp(request("POST", ADMIN), { run })).status).toBe(503);
    expect(calls).toEqual([]);
  });

  test("authorized GET and POST run one job; query cannot increase the batch", async () => {
    for (const req of [request("GET", CRON), request("POST", ADMIN), request("POST", ADMIN, '{"limit":1}')]) {
      const response = await handleBugTriageTickHttp(req, { run });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect((await response.json()).result).toEqual({ claimed: 1, completed: 1, failed: 0 });
    }
    expect(calls).toEqual([1, 1, 1]);
  });

  test("invalid JSON, invalid limits and unsupported methods never reach the runner", async () => {
    const invalid = await handleBugTriageTickHttp(request("POST", ADMIN, "{"), { run });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).code).toBe("invalid_json");
    for (const limit of [0, 2, 25, -1, 1.5, "1", null]) {
      const response = await handleBugTriageTickHttp(request("POST", ADMIN, JSON.stringify({ limit })), { run });
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe("validation_failed");
    }
    expect((await handleBugTriageTickHttp(request("PUT", ADMIN), { run })).status).toBe(405);
    expect(calls).toEqual([]);
  });

  test("real route exports return 503 when engine is missing, before any DB access", async () => {
    for (const response of [await GET(request("GET", CRON)), await POST(request("POST", ADMIN))]) {
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe("triage_engine_not_configured");
    }
  });

  test("schedule targets the route with a bounded function duration", () => {
    // The bugs module declares the job; the standalone scheduler and the hosted crons call the route on it.
    expect(bugsModule.jobs.filter((job) => job.path === "/api/internal/admin/bugs/triage-jobs/run"))
      .toEqual([{ id: "triage", path: "/api/internal/admin/bugs/triage-jobs/run", schedule: "* * * * *" }]);
    expect(maxDuration).toBe(60);
  });

  test("runner checks configuration before claim, even with an injected completer", async () => {
    let claims = 0;
    for (const config of [{}, { RAVI_BUG_TRIAGE_API_BASE: "https://models.test" }, { RAVI_BUG_TRIAGE_API_KEY: "test-key" }]) {
      delete process.env.RAVI_BUG_TRIAGE_API_BASE;
      delete process.env.RAVI_BUG_TRIAGE_API_KEY;
      Object.assign(process.env, config);
      await expect(runBugTriageJobs({ limit: 25, complete: async () => { throw new Error("must not call"); } }, {
        claim: async () => { claims++; return []; },
      })).rejects.toMatchObject({ status: 503, payload: { error: "triage_engine_not_configured" } });
    }
    expect(claims).toBe(0);
  });

  test("standalone batches default to five and cap at 25", async () => {
    process.env.RAVI_BUG_TRIAGE_API_BASE = "https://models.test";
    process.env.RAVI_BUG_TRIAGE_API_KEY = "test-key";
    for (const [limit, expected] of [[undefined, 5], [1, 1], [5, 5], [500, 25], [NaN, 5], [-1, 5]] as const) {
      let observed = 0;
      const result = await runBugTriageJobs({ limit }, { claim: async (input) => { observed = input.limit; return []; } });
      expect(observed).toBe(expected);
      expect(result).toEqual({ claimed: 0, completed: 0, failed: 0 });
    }
  });
});
