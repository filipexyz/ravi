import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { processReserve } from "./process-reserve";

// A stand-in worker: echoes each fd 3 line on fd 4 with the room id it was given,
// exits with the code named by an "exit" frame, and writes a log outside the protocol.
const WORKER = `
// net.Socket works for both kinds of inherited fd (pipe on macOS, socketpair on Linux); fs streams do not.
const net = require("node:net");
const room = process.argv.at(-1);
const out = new net.Socket({ fd: 4, readable: false, writable: true });
const input = new net.Socket({ fd: 3, readable: true, writable: false });
const rl = require("node:readline").createInterface({ input });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.exit !== undefined) { out.end(() => process.exit(msg.exit)); return; }
  require("node:fs").writeSync(1, "worker log\\n");
  out.write(JSON.stringify({ room, pid: process.pid, echo: msg }) + "\\n");
});
rl.on("close", () => process.exit(0));
`;

const scope = { organizationId: "o", projectId: "p", pageSiteId: "s", requestId: "r" };
const reserveFor = (maxRooms = 2, roomIdFor: (requestId: string) => string | undefined = () => randomUUID()) =>
  processReserve({ worker: ["node", "-e", WORKER, "--"], cwd: process.cwd(), env: { PATH: process.env.PATH ?? "" }, maxRooms, roomIdFor });

async function firstLine(stream: NodeJS.ReadableStream) {
  const lines = createInterface({ input: stream });
  for await (const line of lines) return JSON.parse(line);
  throw Error("worker closed before replying");
}

describe("processReserve", () => {
  test("names the process by the run id the Console reserved, and starts nothing without one", async () => {
    const run = randomUUID();
    const reserve = reserveFor(2, (requestId) => (requestId === "r" ? run : undefined));
    const a = await reserve(scope, new AbortController().signal);
    expect(a.roomId).toBe(run);
    await expect(reserve({ ...scope, requestId: "other" }, new AbortController().signal)).rejects.toThrow("media unavailable");
    await expect(reserveFor(2, () => "not-a-uuid")(scope, new AbortController().signal)).rejects.toThrow("media unavailable");
    expect(reserve.active()).toBe(1);
    await a.release(false);
  }, 20_000);

  test("gives each run its own process and private pipes", async () => {
    const reserve = reserveFor();
    // Free a pair of descriptors, then collect the old child while its successors are live.
    await (await reserve(scope, new AbortController().signal)).release(false);
    const a = await reserve(scope, new AbortController().signal);
    const b = await reserve(scope, new AbortController().signal);
    let confirmed = false;
    try {
      expect(a.roomId).not.toBe(b.roomId);
      expect(a.roomId).toMatch(/^[0-9a-f-]{36}$/);
      const replies = Promise.all([firstLine(a.fromWorker), firstLine(b.fromWorker)]);
      a.toWorker.write(JSON.stringify({ ping: 1 }) + "\n");
      b.toWorker.write(JSON.stringify({ ping: 2 }) + "\n");
      await new Promise<void>(resolve => setImmediate(resolve));
      Bun.gc(true);
      const [one, two] = await replies;
      expect(one).toEqual({ room: a.roomId, pid: expect.any(Number), echo: { ping: 1 } });
      expect(two).toEqual({ room: b.roomId, pid: expect.any(Number), echo: { ping: 2 } });
      expect(one.pid).not.toBe(two.pid);
      a.toWorker.write(JSON.stringify({ exit: 0 }) + "\n");
      b.toWorker.write(JSON.stringify({ exit: 0 }) + "\n");
      confirmed = true;
    } finally {
      await Promise.all([a.release(confirmed), b.release(confirmed)]);
    }
    expect(reserve.active()).toBe(0);
  }, 20_000);

  test("refuses beyond the room limit and after abort, before spawning", async () => {
    const reserve = reserveFor(1);
    const a = await reserve(scope, new AbortController().signal);
    await expect(reserve(scope, new AbortController().signal)).rejects.toThrow("media unavailable");
    const aborted = new AbortController();
    aborted.abort();
    await expect(reserveFor()(scope, aborted.signal)).rejects.toThrow();
    await a.release(false);
    expect(reserve.active()).toBe(0);
  }, 20_000);

  test("a confirmed release needs a clean exit; an unconfirmed one kills the process", async () => {
    const reserve = reserveFor();
    const bad = await reserve(scope, new AbortController().signal);
    bad.toWorker.write(JSON.stringify({ exit: 3 }) + "\n");
    await expect(bad.release(true)).rejects.toThrow("media unavailable");
    const stuck = await reserve(scope, new AbortController().signal);
    const started = Date.now();
    await stuck.release(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(reserve.active()).toBe(0);
  }, 20_000);
});
