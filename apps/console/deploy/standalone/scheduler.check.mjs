// Checks of the standalone scheduler. Run with: node --test deploy/standalone/scheduler.check.mjs
// (not named *.test.* on purpose: the Console's bun suites must not pick up a node:test file).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { callJob, dueJobs, errorCode, loadJobs, matches, parseCron, parseField, run } from "./scheduler.mjs";

const at = (iso) => new Date(iso);

test("fields: star, number, range, list and steps", () => {
  const minute = { name: "minute", min: 0, max: 59 };
  assert.equal(parseField("*", minute).size, 60);
  assert.deepEqual([...parseField("17", minute)], [17]);
  assert.deepEqual([...parseField("*/20", minute)], [0, 20, 40]);
  assert.deepEqual([...parseField("1-3,10", minute)], [1, 2, 3, 10]);
  assert.deepEqual([...parseField("5/30", minute)], [5, 35]);
  assert.deepEqual([...parseField("10-20/5", minute)], [10, 15, 20]);
});

test("fields: invalid input is refused, never guessed", () => {
  const minute = { name: "minute", min: 0, max: 59 };
  for (const bad of ["60", "-1", "a", "*/0", "5-1", "1,,2", ""]) {
    assert.throws(() => parseField(bad, minute), undefined, bad);
  }
  assert.throws(() => parseCron("* * * *"), /five fields/);
});

test("the cron expressions the open modules declare", () => {
  // The five schedules of the open modules in vercel.json: bugs, knowledge, calendar and bases.
  assert.equal(matches("* * * * *", at("2026-11-25T12:34:00Z")), true);
  assert.equal(matches("*/10 * * * *", at("2026-11-25T12:30:00Z")), true);
  assert.equal(matches("*/10 * * * *", at("2026-11-25T12:34:00Z")), false);
  assert.equal(matches("*/5 * * * *", at("2026-11-25T12:35:00Z")), true);
  assert.equal(matches("17 * * * *", at("2026-11-25T03:17:00Z")), true);
  assert.equal(matches("17 * * * *", at("2026-11-25T03:18:00Z")), false);
  assert.equal(matches("0 9 * * *", at("2026-11-25T09:00:00Z")), true);
  assert.equal(matches("0 9 * * *", at("2026-11-25T10:00:00Z")), false);
});

test("schedules are evaluated in UTC, like Vercel's", () => {
  // 21:00 in Sao Paulo (UTC-3) is 00:00 UTC of the next day.
  assert.equal(matches("0 0 * * *", at("2026-11-25T21:00:00-03:00")), true);
  assert.equal(matches("0 21 * * *", at("2026-11-25T21:00:00-03:00")), false);
});

test("day of month and weekday: both restricted means either, one restricted means that one", () => {
  // 2026-11-25 is a Wednesday (3).
  assert.equal(matches("0 0 25 * 1", at("2026-11-25T00:00:00Z")), true);
  assert.equal(matches("0 0 20 * 3", at("2026-11-25T00:00:00Z")), true);
  assert.equal(matches("0 0 20 * 1", at("2026-11-25T00:00:00Z")), false);
  assert.equal(matches("0 0 * * 3", at("2026-11-25T00:00:00Z")), true);
  assert.equal(matches("0 0 * 12 *", at("2026-11-25T00:00:00Z")), false);
});

test("dueJobs picks exactly the matching jobs", () => {
  const jobs = [
    { id: "a", path: "/a", schedule: "* * * * *" },
    { id: "b", path: "/b", schedule: "17 * * * *" },
  ];
  assert.deepEqual(dueJobs(jobs, at("2026-11-25T03:17:00Z")).map((job) => job.id), ["a", "b"]);
  assert.deepEqual(dueJobs(jobs, at("2026-11-25T03:18:00Z")).map((job) => job.id), ["a"]);
});

test("loadJobs refuses an empty or malformed list", () => {
  const directory = mkdtempSync(join(tmpdir(), "scheduler-"));
  const write = (name, value) => {
    const file = join(directory, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  assert.throws(() => loadJobs(write("empty.json", [])), /No jobs/);
  assert.throws(() => loadJobs(write("relative.json", [{ id: "x", path: "no-slash", schedule: "* * * * *" }])), /Invalid job/);
  assert.throws(() => loadJobs(write("cron.json", [{ id: "x", path: "/x", schedule: "nope" }])), /five fields/);
  assert.equal(loadJobs(write("ok.json", [{ id: "x", path: "/x", schedule: "* * * * *" }])).length, 1);
});

test("callJob sends the bearer, reports the status and survives a network failure", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url: String(url), authorization: init.headers.authorization, method: init.method };
    return new Response("{}", { status: 200 });
  };
  const ok = await callJob({ id: "bases.tick", path: "/api/internal/admin/bases/tick" }, { baseUrl: "http://console:3000", secret: "s3cret", fetchImpl });
  assert.equal(ok.status, 200);
  assert.deepEqual(seen, { url: "http://console:3000/api/internal/admin/bases/tick", authorization: "Bearer s3cret", method: "GET" });

  const failed = await callJob({ id: "x", path: "/x" }, { baseUrl: "http://console:3000", secret: "s", fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  assert.equal(failed.status, 0);
  assert.equal(failed.error, "TypeError");
});

test("errorCode keeps a short identifier and nothing else of the body", () => {
  // The shape of the admin routes and of a ConsoleApiError.
  assert.equal(errorCode('{"status":"error","code":"triage_engine_not_configured","requestId":"r1"}'), "triage_engine_not_configured");
  assert.equal(errorCode('{"error":"feature_unavailable"}'), "feature_unavailable");
  assert.equal(errorCode('{"code":"bases.tick:failed-1"}'), "bases.tick:failed-1");
  // Not an identifier, not a string, not JSON, or empty: no code, and no free text in the log.
  for (const body of ['{"code":"two words"}', '{"code":"line\\nbreak"}', `{"code":"${"a".repeat(81)}"}`, '{"code":42}', '{"code":{"x":1}}', '{"code":""}', "<html>502</html>", "", "null", "[]"]) {
    assert.equal(errorCode(body), undefined, body);
  }
});

test("callJob adds the code of a failed answer and only of a failed answer", async () => {
  const job = { id: "bugs.triage", path: "/api/internal/admin/bugs/triage-jobs/run" };
  const call = (response) => callJob(job, { baseUrl: "http://console:3000", secret: "s", fetchImpl: async () => response });

  const notConfigured = await call(new Response('{"status":"error","code":"triage_engine_not_configured"}', { status: 503 }));
  assert.equal(notConfigured.status, 503);
  assert.equal(notConfigured.code, "triage_engine_not_configured");

  const fine = await call(new Response('{"status":"ok","code":"fine"}', { status: 200 }));
  assert.equal("code" in fine, false);

  const proxyPage = await call(new Response("<html>bad gateway</html>", { status: 502 }));
  assert.equal(proxyPage.status, 502);
  assert.equal("code" in proxyPage, false);
});

test("--run calls one job and exits 0 on a 2xx, 1 otherwise, 2 for an unknown job", async () => {
  const directory = mkdtempSync(join(tmpdir(), "scheduler-"));
  const jobsFile = join(directory, "jobs.json");
  writeFileSync(jobsFile, JSON.stringify([{ id: "bases.tick", path: "/api/internal/admin/bases/tick", schedule: "17 * * * *" }]));
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.statusCode = request.headers.authorization === "Bearer right" ? 200 : 401;
    response.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    assert.equal(await run(["--run", "bases.tick"], { JOBS_FILE: jobsFile, CRON_SECRET: "right", CONSOLE_INTERNAL_URL: baseUrl }), 0);
    assert.equal(await run(["--run", "bases.tick"], { JOBS_FILE: jobsFile, CRON_SECRET: "wrong", CONSOLE_INTERNAL_URL: baseUrl }), 1);
    await assert.rejects(run(["--run", "nope"], { JOBS_FILE: jobsFile, CRON_SECRET: "right", CONSOLE_INTERNAL_URL: baseUrl }), /Unknown job/);
    await assert.rejects(run(["--run", "bases.tick"], { JOBS_FILE: jobsFile, CONSOLE_INTERNAL_URL: baseUrl }), /CRON_SECRET/);
  } finally {
    console.log = original;
    server.close();
  }
  assert.equal(requests.length, 2);
  assert.ok(lines.some((line) => JSON.parse(line).status === 200));
});
