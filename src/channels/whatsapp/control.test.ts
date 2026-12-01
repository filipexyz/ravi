import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelControlRequestSchema,
  type NativeChannelControlRequest,
  type NativeChannelControlResult,
} from "../native/driver.js";
import { dispatchNativeChannelControl } from "../control.js";
import { createWhatsAppControlHandler, WHATSAPP_CONTROL_ACTIONS } from "./control.js";
import { PAIRING_FIRST_SECRET_DEADLINE_MS, PAIRING_ROTATION_GRACE_MS, WhatsAppPairingSession } from "./pairing.js";
import { pairingDirFor, pairingSecretPathFor, readPairingSecret } from "./pairing-secret.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";
import { WhatsAppTransportError } from "./transport/port.js";

const SECRET_QR = "2@SECRET-QR-PAYLOAD-0123456789abcdefghijklmnop,KEYMATERIAL,ZZZ";
const SECRET_QR_2 = "2@SECOND-QR-PAYLOAD-ABCDEFGHIJKLMNOPQRSTUVWXYZ,OTHERKEY,YYY";
const SECRET_CODE = "WXYZ1234";
const PHONE = "5511987654321";

let stateDir: string;
let clock: number;
let timers: Array<{ at: number; callback: () => void; cleared: boolean }>;

function newHarness(connection: "connected" | "disconnected" = "disconnected") {
  const transport = new FakeWhatsAppTransport({ initialConnection: connection });
  const pairing = new WhatsAppPairingSession({
    instance: "main",
    stateDir,
    transport,
    now: () => clock,
    setTimer: (callback, ms) => {
      const entry = { at: clock + ms, callback, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  });
  pairing.attach();
  const handler = createWhatsAppControlHandler({ transport, pairing });
  let sequence = 0;
  const call = async (action: string, args: Record<string, unknown> = {}): Promise<NativeChannelControlResult> => {
    sequence += 1;
    const request: NativeChannelControlRequest = NativeChannelControlRequestSchema.parse({
      protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
      schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
      requestId: `req-${sequence}`,
      channel: "main",
      action,
      args,
      actor: { kind: "operator", source: "local-cli" },
      requestedAt: "2026-12-01T00:00:00.000Z",
    });
    return handler.handle(request) as Promise<NativeChannelControlResult>;
  };
  return { transport, pairing, handler, call };
}

/** Advances the injected clock and fires the timers that came due, like the real ones would. */
function advance(ms: number): void {
  clock += ms;
  for (const timer of timers) {
    if (!timer.cleared && timer.at <= clock) {
      timer.cleared = true;
      timer.callback();
    }
  }
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ravi-wa-control-"));
  clock = 1_000_000;
  timers = [];
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

describe("whatsapp control actions", () => {
  it("handles exactly the pairing and logout actions", () => {
    const { handler } = newHarness();
    for (const action of WHATSAPP_CONTROL_ACTIONS) expect(handler.supports(action)).toBe(true);
    expect(handler.supports("whatsapp.group.promote")).toBe(false);
    expect(handler.supports("slack.pair.start")).toBe(false);
  });

  it("a QR window: start, QR written to the 0600 file, rotation replaces it, success removes it", async () => {
    const { transport, call } = newHarness();
    await transport.start();

    const started = await call("whatsapp.pair.start");
    expect(started.ok).toBe(true);
    expect(started.result).toMatchObject({ state: "starting", seq: 0, mode: "qr" });
    expect(transport.calls.filter((c) => c.op === "pair")).toEqual([{ op: "pair", args: { mode: "qr" } }]);

    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    const first = await call("whatsapp.pair.poll");
    expect(first.result).toMatchObject({ state: "waiting", seq: 1, mode: "qr", expiresAt: clock + 60_000 });
    expect(readPairingSecret(stateDir, "main")).toBe(SECRET_QR);
    expect(statSync(pairingSecretPathFor(stateDir, "main")).mode & 0o777).toBe(0o600);
    expect(statSync(pairingDirFor(stateDir, "main")).mode & 0o777).toBe(0o700);

    await transport.emit("pairing.qr", { code: SECRET_QR_2, expiresAt: clock + 60_000 });
    const second = await call("whatsapp.pair.poll");
    expect(second.result).toMatchObject({ state: "waiting", seq: 2 });
    expect(readPairingSecret(stateDir, "main")).toBe(SECRET_QR_2);

    await transport.emit("pairing.success", { jid: "5511999990000@s.whatsapp.net" });
    const done = await call("whatsapp.pair.poll");
    expect(done.result).toMatchObject({ state: "paired", jid: "5511999990000@s.whatsapp.net" });
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("a code window with a phone number asks the sidecar for `code` and shows the code only in the file", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    const started = await call("whatsapp.pair.start", {
      phone: `+${PHONE.slice(0, 2)} (${PHONE.slice(2, 4)}) ${PHONE.slice(4)}`,
    });
    expect(started.ok).toBe(true);
    expect(transport.calls.find((c) => c.op === "pair")?.args).toEqual({ mode: "code", phone: PHONE });
    await transport.emit("pairing.code", { code: SECRET_CODE, phone: PHONE, expiresAt: clock + 60_000 });
    const polled = await call("whatsapp.pair.poll");
    expect(polled.result).toMatchObject({ state: "waiting", mode: "code" });
    expect(readPairingSecret(stateDir, "main")).toBe(SECRET_CODE);
  });

  it("one window per invocation: a second start while open answers the same window and asks the sidecar once", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    const again = await call("whatsapp.pair.start");
    expect(again.result).toMatchObject({ state: "waiting", seq: 1 });
    expect(transport.calls.filter((c) => c.op === "pair")).toHaveLength(1);
  });

  it("the window ends by expiry: the timer removes the file and poll says expired", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    expect(existsSync(pairingSecretPathFor(stateDir, "main"))).toBe(true);
    // The local expiry is only a safety net: it waits the rotation grace past the code's validity.
    advance(60_000 + PAIRING_ROTATION_GRACE_MS);
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "expired" });
  });

  it("QR rotation: a poll at the instant a code expires does not close a live window (the sidecar decides the end)", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    const expiresAt = clock + 60_000;
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt });
    for (const offset of [0, 250]) {
      advance(expiresAt + offset - clock);
      const polled = await call("whatsapp.pair.poll");
      expect(polled.result).toMatchObject({ state: "waiting", seq: 1 });
      // The secret is never missing in the middle of a window.
      expect(readPairingSecret(stateDir, "main")).toBe(SECRET_QR);
    }
    // whatsmeow sends the next code after the previous one expired; the sidecar stamps 20 s from receipt.
    await transport.emit("pairing.qr", { code: SECRET_QR_2, expiresAt: clock + 20_000 });
    const rotated = await call("whatsapp.pair.poll");
    expect(rotated.result).toMatchObject({ state: "waiting", seq: 2, expiresAt: clock + 20_000 });
    expect(readPairingSecret(stateDir, "main")).toBe(SECRET_QR_2);
  });

  it("the safety net still closes a window whose sidecar went silent, in the timer and in poll alike", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    const expiresAt = clock + 60_000;
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt });
    // No timer fires here: only the poll path decides.
    clock = expiresAt + PAIRING_ROTATION_GRACE_MS - 1;
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "waiting" });
    clock = expiresAt + PAIRING_ROTATION_GRACE_MS;
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "expired" });
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("the timer closes a silent window at the grace, not before and not never (no poll needed)", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    const expiresAt = clock + 60_000;
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt });
    advance(expiresAt + PAIRING_ROTATION_GRACE_MS - 1 - clock);
    expect(existsSync(pairingSecretPathFor(stateDir, "main"))).toBe(true);
    advance(1);
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("the sidecar's own end of the window (`pairing.failed` with reason timeout) is expired, not failed", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    await transport.emit("pairing.failed", { reason: "timeout" });
    const polled = await call("whatsapp.pair.poll");
    expect(polled.result).toMatchObject({ state: "expired" });
    expect(polled.result).not.toHaveProperty("reason");
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("a timeout that only contains the word is still a failure (exact comparison)", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    await transport.emit("pairing.failed", { reason: "timeout while talking to 5511987654321" });
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "failed", reason: "pairing_failed" });
  });

  it("a start after the first-secret deadline opens a new window instead of answering the dead one", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    advance(PAIRING_FIRST_SECRET_DEADLINE_MS + 1);
    const again = await call("whatsapp.pair.start");
    expect(again.result).toMatchObject({ state: "starting", seq: 0 });
    expect(transport.calls.filter((c) => c.op === "pair")).toHaveLength(2);
  });

  it("a late rejection of an old pair() does not reset a newer window to idle", async () => {
    const transport = new FakeWhatsAppTransport({ initialConnection: "disconnected" });
    const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
    const original = transport.pair.bind(transport);
    let calls = 0;
    transport.pair = (args) => {
      calls += 1;
      if (calls > 1) return original(args);
      return new Promise((resolve, reject) => pending.push({ resolve: () => resolve({ started: true }), reject }));
    };
    const pairing = new WhatsAppPairingSession({ instance: "main", stateDir, transport });
    await transport.start();
    const first = pairing.start({ mode: "qr" });
    first.catch(() => undefined);
    pairing.cancel();
    await pairing.start({ mode: "qr" });
    expect(pairing.status().state).toBe("starting");
    pending[0]?.reject(new WhatsAppTransportError("timeout", "late", true));
    await first.catch(() => undefined);
    expect(pairing.status().state).toBe("starting");
    pairing.dispose();
  });

  it("the window ends when the sidecar goes back to disconnected after a secret was issued", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    transport.setConnection("disconnected");
    await Promise.resolve();
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "expired" });
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("a disconnected report before the first secret does not end the window", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    transport.setConnection("disconnected");
    await Promise.resolve();
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "starting" });
  });

  it("a failed pairing reports a stable reason, never the sidecar's text, and removes the file", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    await transport.emit("pairing.failed", { reason: "the phone said no to 5511987654321" });
    const polled = await call("whatsapp.pair.poll");
    expect(polled.result).toMatchObject({ state: "failed", reason: "pairing_failed" });
    expect(JSON.stringify(polled)).not.toContain("5511987654321");
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("no first secret within the deadline is a failed window", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    advance(PAIRING_FIRST_SECRET_DEADLINE_MS + 1);
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "failed", reason: "no_pairing_code" });
  });

  it("cancel ends the window and removes the file", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    const cancelled = await call("whatsapp.pair.cancel");
    expect(cancelled.result).toMatchObject({ state: "cancelled" });
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("a pairing event outside an open window writes nothing", async () => {
    const { transport } = newHarness();
    await transport.start();
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    await transport.emit("pairing.code", { code: SECRET_CODE, expiresAt: clock + 60_000 });
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });

  it("an already paired account answers ALREADY_PAIRED and never reaches the sidecar's pair", async () => {
    const { transport, call } = newHarness("connected");
    await transport.start();
    const result = await call("whatsapp.pair.start");
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "ALREADY_PAIRED", retryable: false });
    expect(transport.calls.some((c) => c.op === "pair")).toBe(false);
  });

  it("--relink logs out first and then pairs", async () => {
    const { transport, call } = newHarness("connected");
    await transport.start();
    const result = await call("whatsapp.pair.start", { relink: true });
    expect(result.ok).toBe(true);
    const ops = transport.calls.map((c) => c.op).filter((op) => op === "logout" || op === "pair");
    expect(ops).toEqual(["logout", "pair"]);
  });

  it("logout needs a paired account and clears any window", async () => {
    const unpaired = newHarness("disconnected");
    await unpaired.transport.start();
    expect((await unpaired.call("whatsapp.logout")).error).toMatchObject({ code: "NOT_PAIRED" });

    const paired = newHarness("connected");
    await paired.transport.start();
    const result = await paired.call("whatsapp.logout");
    expect(result.result).toEqual({ state: "logged_out" });
    expect(paired.transport.calls.some((c) => c.op === "logout")).toBe(true);
  });

  it("invalid arguments are refused before the transport is touched", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    expect((await call("whatsapp.pair.start", { phone: "12ab" })).error).toMatchObject({
      code: "PAIRING_ARGS_INVALID",
    });
    expect((await call("whatsapp.pair.start", { phone: 5511987654321 })).error).toMatchObject({
      code: "PAIRING_ARGS_INVALID",
    });
    expect((await call("whatsapp.pair.start", { relink: "yes" })).error).toMatchObject({
      code: "PAIRING_ARGS_INVALID",
    });
    expect(transport.calls).toEqual([]);
  });

  it("a transport refusal becomes a stable TRANSPORT_ code without the sidecar's message", async () => {
    const { transport, call } = newHarness();
    await transport.start();
    transport.failNext("pair", new WhatsAppTransportError("not_connected", "dial 5511987654321 failed", true));
    const result = await call("whatsapp.pair.start");
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "TRANSPORT_NOT_CONNECTED", retryable: true });
    expect(JSON.stringify(result)).not.toContain("5511987654321");
    expect((await call("whatsapp.pair.poll")).result).toMatchObject({ state: "idle" });
  });

  it("dispose removes an open window's secret", async () => {
    const { transport, pairing, call } = newHarness();
    await transport.start();
    await call("whatsapp.pair.start");
    await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: clock + 60_000 });
    pairing.dispose();
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
  });
});

describe("the pairing secret never leaves the file", () => {
  it("is in no control result, no runner log line and no console output of a whole pairing", async () => {
    const written: string[] = [];
    const capture = (chunk: unknown): boolean => {
      written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    };
    const stdout = spyOn(process.stdout, "write").mockImplementation(capture as never);
    const stderr = spyOn(process.stderr, "write").mockImplementation(capture as never);
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      }),
    );
    const results: unknown[] = [];
    try {
      const { transport, call, handler } = newHarness();
      await transport.start();
      // The runner's own path (audit log, deadline, schema parse) on the SAME session the secrets are written by.
      const routes = [{ channel: "main", handler }];
      let sequence = 0;
      const dispatch = (action: string) =>
        dispatchNativeChannelControl(
          routes,
          NativeChannelControlRequestSchema.parse({
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            requestId: `req-dispatch-${++sequence}`,
            channel: "main",
            action,
            args: {},
            actor: { kind: "operator", source: "local-cli" },
            requestedAt: "2026-12-01T00:00:00.000Z",
          }),
        );
      results.push(await dispatch("whatsapp.pair.start"));
      await transport.emit("pairing.qr", { code: SECRET_QR, expiresAt: Date.now() + 60_000 });
      results.push(await dispatch("whatsapp.pair.poll"));
      expect(readPairingSecret(stateDir, "main")).toBe(SECRET_QR);
      await transport.emit("pairing.qr", { code: SECRET_QR_2, expiresAt: Date.now() + 20_000 });
      results.push(await dispatch("whatsapp.pair.poll"));
      expect(readPairingSecret(stateDir, "main")).toBe(SECRET_QR_2);
      results.push(await dispatch("whatsapp.pair.cancel"));
      // And a code window, through the direct handler.
      results.push(await call("whatsapp.pair.start", { phone: PHONE }));
      await transport.emit("pairing.code", { code: SECRET_CODE, expiresAt: Date.now() + 60_000 });
      results.push(await dispatch("whatsapp.pair.poll"));
      expect(readPairingSecret(stateDir, "main")).toBe(SECRET_CODE);
      results.push(await call("whatsapp.pair.cancel"));
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      for (const spy of consoleSpies) spy.mockRestore();
    }
    const everything = JSON.stringify(results) + written.join("\n");
    for (const secret of [SECRET_QR, SECRET_QR_2, SECRET_CODE, "KEYMATERIAL"]) {
      expect(everything).not.toContain(secret);
    }
  });
});
