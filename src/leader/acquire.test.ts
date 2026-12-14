import { afterAll, afterEach, beforeAll, beforeEach, expect, it, spyOn } from "bun:test";
import * as natsConnection from "../nats.js";
import { logger } from "../utils/logger.js";

// One leader module over one fake KV (the module caches its bucket), logging through the REAL logger: the
// assertions read the lines the logger writes, after its error-level projection, not the arguments given to it.
type CreateBehavior = () => Promise<number>;
let createBehavior: CreateBehavior = async () => 1;
let stored: string | null = null;
let now = Date.parse("2026-12-13T23:02:00Z");
let lines: string[] = [];
let leader: typeof import("./index.js");
const restore: Array<() => void> = [];

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

beforeAll(async () => {
  const connection = spyOn(natsConnection, "getNats").mockReturnValue({
    jetstream: () => ({
      views: {
        kv: async () => ({
          create: () => createBehavior(),
          get: async () => (stored === null ? null : { value: new TextEncoder().encode(stored) }),
          put: async () => 1,
          delete: async () => undefined,
        }),
      },
    }),
  } as unknown as ReturnType<typeof natsConnection.getNats>);
  restore.push(() => connection.mockRestore());
  leader = await import(new URL(`./index.ts?acquire-test=${crypto.randomUUID()}`, import.meta.url).href);
});

afterAll(() => {
  while (restore.length) restore.pop()?.();
});

beforeEach(() => {
  lines = [];
  stored = null;
  createBehavior = async () => 1;
  logger.setLevel("debug");
  logger.setTerminalStream("stderr");
  const capture = (chunk: unknown) => {
    lines.push(String(chunk).replace(ANSI, ""));
    return true;
  };
  const stderr = spyOn(process.stderr, "write").mockImplementation(capture as never);
  const stdout = spyOn(process.stdout, "write").mockImplementation(capture as never);
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  restore.push(
    () => stderr.mockRestore(),
    () => stdout.mockRestore(),
    () => clock.mockRestore(),
  );
});

afterEach(() => {
  // Undo this test's spies, keep the module-level KV spy for the next test.
  while (restore.length > 1) restore.pop()?.();
  logger.setLevel("info");
});

/** The 503 the installed client (nats 2.29.3) raises: status as message, JetStream reason in `api_error`. */
function jetStreamError(errCode: number, description: string): Error {
  return Object.assign(new Error("503"), {
    code: "503",
    chainedError: new Error(description),
    api_error: { code: 503, err_code: errCode, description },
  });
}
const STORE_10077 = 'error opening msg block file [""]: open : no such file or directory';
const fail = (error: unknown) => () => Promise.reject(error);

const leaderLines = () => lines.filter((line) => line.includes("[ravi:leader]"));
const errorLines = () => leaderLines().filter((line) => / ERROR /.test(line));
const debugLines = (text: string) => leaderLines().filter((line) => / DEBUG /.test(line) && line.includes(text));
const STILL = "still does not confirm";

it("logs a held lease (10071) with its holder, at info, and no error", async () => {
  createBehavior = fail(jetStreamError(10071, "wrong last sequence: 7"));
  stored = "4242-abcdef";

  expect(await leader.tryAcquireLeadership("held")).toBe(false);
  expect(errorLines()).toEqual([]);
  expect(leaderLines().some((line) => line.includes("Leadership already held") && line.includes("4242-abcdef"))).toBe(
    true,
  );
});

it("B1: the error line the logger writes carries the JetStream code and reason of a refused write", async () => {
  createBehavior = fail(jetStreamError(10077, STORE_10077));

  expect(await leader.tryAcquireLeadership("refused")).toBe(false);
  const [line, ...rest] = errorLines();
  expect(rest).toEqual([]);
  expect(line).toContain(`Daemon ${leader.daemonId} did not take the refused lease`);
  // The documented field: `cause=` holds the code and the reason (the logger redacts the quoted empty path).
  expect(line).toContain("cause=Lease write not confirmed: err_code=10077 error opening msg block file");
  expect(line).toMatch(/cause=[^\n]*open : no such file or directory/);
  expect(leaderLines().some((entry) => entry.includes("Leadership already held"))).toBe(false);
});

it("B2: a standby whose write times out while another daemon leads reports only itself as standby", async () => {
  stored = "leader-daemon-a";
  createBehavior = fail(new Error("TIMEOUT"));

  expect(await leader.tryAcquireLeadership("standby")).toBe(false);
  const [line] = errorLines();
  expect(line).toContain("It stays standby and retries; leader-only runners do not start on this daemon");
  expect(line).toContain("Lease write not confirmed: TIMEOUT");
  expect(line).not.toMatch(/no daemon is leader|another daemon/i);
  expect(leaderLines().some((entry) => entry.includes("Leadership already held"))).toBe(false);
});

it("N1: a persisting reason is logged at error again only once the 5 min window has passed", async () => {
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  const start = now;

  await leader.tryAcquireLeadership("window");
  now = start + 299_999;
  await leader.tryAcquireLeadership("window");
  expect(errorLines()).toHaveLength(1);
  expect(debugLines(STILL)).toHaveLength(1);

  now = start + 300_000;
  await leader.tryAcquireLeadership("window");
  expect(errorLines()).toHaveLength(2);
});

it("N1: a changed reason is logged at error at once", async () => {
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  await leader.tryAcquireLeadership("changing");
  createBehavior = fail(jetStreamError(10047, "insufficient storage resources available"));
  await leader.tryAcquireLeadership("changing");

  expect(errorLines()).toHaveLength(2);
  expect(errorLines()[1]).toContain("err_code=10047 insufficient storage resources available");
});

it("N1: winning the lease clears the recorded failure, so the same failure later is an error again", async () => {
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  await leader.tryAcquireLeadership("won");
  createBehavior = async () => 1;
  expect(await leader.tryAcquireLeadership("won")).toBe(true);
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  await leader.tryAcquireLeadership("won");

  expect(errorLines()).toHaveLength(2);
});

it("N1: a held lease clears the recorded failure, so the same failure later is an error again", async () => {
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  await leader.tryAcquireLeadership("contended");
  createBehavior = fail(jetStreamError(10071, "wrong last sequence: 9"));
  stored = "other-daemon";
  await leader.tryAcquireLeadership("contended");
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  await leader.tryAcquireLeadership("contended");

  expect(errorLines()).toHaveLength(2);
});

it("N1: the vacancy poll logs its line at info first, at debug while the failure is recorded, and takes over after", async () => {
  createBehavior = fail(jetStreamError(10077, STORE_10077));
  let vacancies = 0;
  const onVacancy = async () => {
    vacancies++;
  };
  const vacancyAt = (level: string) =>
    leaderLines().filter((line) => line.includes(` ${level} `) && line.includes("Leadership vacancy detected")).length;

  expect(await leader.pollLeadershipVacancyOnce("poll", onVacancy)).toBe(false);
  expect(vacancyAt("INFO")).toBe(1);
  expect(await leader.pollLeadershipVacancyOnce("poll", onVacancy)).toBe(false);
  expect(vacancyAt("INFO")).toBe(1);
  expect(vacancyAt("DEBUG")).toBe(1);
  expect(errorLines()).toHaveLength(1);

  createBehavior = async () => 1;
  try {
    expect(await leader.pollLeadershipVacancyOnce("poll", onVacancy)).toBe(true);
    expect(vacancies).toBe(1);
  } finally {
    await leader.releaseLeadership("poll");
  }
});

it("N1: the vacancy poll does nothing while some daemon holds the key", async () => {
  stored = "other-daemon";
  createBehavior = fail(new Error("create must not be called"));

  expect(await leader.pollLeadershipVacancyOnce("held-key", async () => {})).toBe(false);
  expect(leaderLines()).toEqual([]);
});
