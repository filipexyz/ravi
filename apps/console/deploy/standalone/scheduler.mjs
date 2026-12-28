// The scheduler of a standalone installation.
//
// On Vercel the crons of `vercel.json` call HTTP routes of the Console with
// `Authorization: Bearer <CRON_SECRET>`. A standalone host has no Vercel, so this
// process does the same: once a minute it calls every route whose five-field cron
// expression matches that minute (UTC, as Vercel evaluates them).
//
// The jobs come from `jobs.json`, which `prepare.py` writes from the module
// manifests of the open distribution. Nothing here lists a route by hand.
//
// Every call is one JSON line on stdout: job, path, status, ms. A call that is not
// a 2xx also carries the `code` the Console gave (for instance a job whose optional
// engine is not configured answers 503 `triage_engine_not_configured` every minute).
//
//   node scheduler.mjs               run until stopped
//   node scheduler.mjs --run <id>    call one job now and exit 0 on a 2xx, 1 otherwise
//
// No dependency: it runs inside the Console image.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 6 },
];

/** One field of a cron expression as the set of values it matches: a star, N, A-B, a list, or any of them with a /step. */
export function parseField(text, { min, max, name }) {
  const values = new Set();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid step in ${name}: ${part}`);
    let from;
    let to;
    if (range === "*") {
      from = min;
      to = max;
    } else if (/^\d+$/.test(range)) {
      from = Number(range);
      to = stepText === undefined ? from : max;
    } else if (/^\d+-\d+$/.test(range)) {
      [from, to] = range.split("-").map(Number);
    } else {
      throw new Error(`Invalid ${name} field: ${part}`);
    }
    if (from < min || to > max || from > to) throw new Error(`Out of range in ${name}: ${part}`);
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression) {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`A cron expression has five fields: ${expression}`);
  const [minute, hour, day, month, weekday] = parts.map((part, index) => parseField(part, FIELDS[index]));
  return { minute, hour, day, month, weekday, dayRestricted: parts[2] !== "*", weekdayRestricted: parts[4] !== "*" };
}

/** True when the expression matches the UTC minute of `date`. Day and weekday follow the cron rule: both restricted means either. */
export function matches(expression, date) {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  if (!cron.minute.has(date.getUTCMinutes()) || !cron.hour.has(date.getUTCHours()) || !cron.month.has(date.getUTCMonth() + 1)) return false;
  const day = cron.day.has(date.getUTCDate());
  const weekday = cron.weekday.has(date.getUTCDay());
  if (cron.dayRestricted && cron.weekdayRestricted) return day || weekday;
  return day && weekday;
}

export function dueJobs(jobs, date) {
  return jobs.filter((job) => matches(job.schedule, date));
}

export function loadJobs(file) {
  const jobs = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(jobs) || jobs.length === 0) throw new Error(`No jobs in ${file}`);
  for (const job of jobs) {
    if (!job.id || !job.path?.startsWith("/")) throw new Error(`Invalid job: ${JSON.stringify(job)}`);
    parseCron(job.schedule);
  }
  return jobs;
}

/**
 * The `code` of a failed answer, so a bare 503 in the log says why. The admin routes of the Console answer
 * `{"status":"error","code":"..."}`. Only a short identifier is kept: the rest of a body never reaches the log.
 */
export function errorCode(text) {
  try {
    const body = JSON.parse(text);
    const code = body?.code ?? body?.error;
    return typeof code === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

// How long a call may take before the scheduler gives up on it. The routes it calls declare their own budget
// (`maxDuration`, in seconds): 60 for bases and bugs, 300 for calendar and knowledge. The timeout is above the largest
// one, so a slow job is waited for instead of being reported as a failure while the Console is still doing the work.
// A job that is still running is not started again on top of itself, so a long wait does not pile calls up.
// A test of the installer reads the `maxDuration` of every route of `jobs.json` and fails if one reaches this value.
export const DEFAULT_TIMEOUT_MS = 330_000;

export async function callJob(job, { baseUrl, secret, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const started = Date.now();
  try {
    const response = await fetchImpl(new URL(job.path, baseUrl), {
      method: "GET",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const result = { job: job.id, path: job.path, status: response.status, ms: Date.now() - started };
    if (response.status < 200 || response.status >= 300) {
      const code = errorCode(text);
      if (code) result.code = code;
    }
    return result;
  } catch (error) {
    return { job: job.id, path: job.path, status: 0, ms: Date.now() - started, error: error instanceof Error ? error.name : "error" };
  }
}

function log(entry) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
}

export async function run(argv, env) {
  const file = env.JOBS_FILE ?? "/opt/standalone/jobs.json";
  const secret = env.CRON_SECRET?.trim();
  const baseUrl = env.CONSOLE_INTERNAL_URL ?? "http://console:3000";
  if (!secret) throw new Error("CRON_SECRET is required");
  const jobs = loadJobs(file);

  const index = argv.indexOf("--run");
  if (index !== -1) {
    const id = argv[index + 1];
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) throw new Error(`Unknown job ${id}; known: ${jobs.map((candidate) => candidate.id).join(", ")}`);
    const result = await callJob(job, { baseUrl, secret });
    log(result);
    return result.status >= 200 && result.status < 300 ? 0 : 1;
  }

  log({ event: "started", jobs: jobs.map((job) => `${job.id} ${job.schedule}`) });
  const running = new Set();
  let lastMinute = -1;
  for (;;) {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    if (minute !== lastMinute) {
      lastMinute = minute;
      for (const job of dueJobs(jobs, now)) {
        // A slow job is not started again on top of itself.
        if (running.has(job.id)) {
          log({ job: job.id, skipped: "still running" });
          continue;
        }
        running.add(job.id);
        callJob(job, { baseUrl, secret }).then(log).finally(() => running.delete(job.id));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000 - (Date.now() % 1_000)));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`scheduler: ${error.message}`);
      process.exit(2);
    },
  );
}
