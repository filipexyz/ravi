import { afterAll, beforeAll, beforeEach, expect, it, spyOn } from "bun:test";
import * as natsConnection from "../nats.js";
import { logger } from "../utils/logger.js";

type LoggedCall = { level: string; message: string; data?: unknown };

// One leader module over one fake KV: the module caches its bucket and binds its logger at import.
const calls: LoggedCall[] = [];
let createError: unknown = null;
let stored: string | null = null;
let leader: typeof import("./index.js");
const restore: Array<() => void> = [];

beforeAll(async () => {
  const fakeLog = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (message: string, data?: unknown) => calls.push({ level, message, data }),
    ]),
  );
  const child = spyOn(logger, "child").mockReturnValue(fakeLog as unknown as ReturnType<typeof logger.child>);
  const connection = spyOn(natsConnection, "getNats").mockReturnValue({
    jetstream: () => ({
      views: {
        kv: async () => ({
          create: async () => {
            throw createError;
          },
          get: async () => (stored === null ? null : { value: new TextEncoder().encode(stored) }),
        }),
      },
    }),
  } as unknown as ReturnType<typeof natsConnection.getNats>);
  restore.push(
    () => child.mockRestore(),
    () => connection.mockRestore(),
  );
  leader = await import(new URL(`./index.ts?acquire-test=${crypto.randomUUID()}`, import.meta.url).href);
});

afterAll(() => {
  while (restore.length) restore.pop()?.();
});

beforeEach(() => {
  calls.length = 0;
  createError = null;
  stored = null;
});

function apiError(errCode: number, description: string): Error {
  return Object.assign(new Error(description), { api_error: { code: 503, err_code: errCode, description } });
}

const errors = () => calls.filter((call) => call.level === "error");
const reportedHeld = () => calls.some((call) => call.message === "Leadership already held");

it("reports a held lease with its holder when create finds a value under the key", async () => {
  createError = apiError(10071, "wrong last sequence: 7");
  stored = "4242-abcdef";

  expect(await leader.tryAcquireLeadership("held")).toBe(false);
  expect(errors()).toEqual([]);
  expect(calls).toContainEqual(
    expect.objectContaining({
      level: "info",
      message: "Leadership already held",
      data: expect.objectContaining({ role: "held", currentLeader: "4242-abcdef" }),
    }),
  );
});

it("reports a store that refuses the lease write as a store failure, not as a held lease", async () => {
  const description = 'error opening msg block file [""]: open : no such file or directory';
  createError = apiError(10077, description);

  expect(await leader.tryAcquireLeadership("refused")).toBe(false);
  expect(reportedHeld()).toBe(false);
  expect(errors()).toHaveLength(1);
  expect(errors()[0]?.message).toBe(
    "Leader store refused the lease write; no daemon is leader and leader-only runners stay stopped",
  );
  expect(errors()[0]?.data).toEqual(
    expect.objectContaining({ role: "refused", cause: `err_code=10077 ${description}` }),
  );
});

it("logs a persisting store failure at error level once, then at debug level", async () => {
  createError = apiError(10077, "error opening msg block file");

  for (let attempt = 0; attempt < 3; attempt++) expect(await leader.tryAcquireLeadership("persisting")).toBe(false);

  expect(errors()).toHaveLength(1);
  expect(
    calls.filter((call) => call.level === "debug" && call.message === "Leader store still refuses the lease write"),
  ).toHaveLength(2);
});

it("logs a changed store failure at error level again", async () => {
  createError = apiError(10077, "error opening msg block file");
  await leader.tryAcquireLeadership("changing");
  createError = apiError(10047, "insufficient storage resources available");
  await leader.tryAcquireLeadership("changing");

  expect(errors().map((call) => (call.data as { cause: string }).cause)).toEqual([
    "err_code=10077 error opening msg block file",
    "err_code=10047 insufficient storage resources available",
  ]);
});

it("treats a create failure without a JetStream code (timeout, closed connection) as a store failure", async () => {
  createError = new Error("TIMEOUT");

  expect(await leader.tryAcquireLeadership("timeout")).toBe(false);
  expect(reportedHeld()).toBe(false);
  expect(errors()[0]?.data).toEqual(expect.objectContaining({ cause: "TIMEOUT" }));
});
