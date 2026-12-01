import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ShadowObservationRecord } from "../router/router-db.js";
import { dbGetChannel, dbListShadowObservations, dbUpsertChannel } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { assertModeTransitionAllowed, registerShadowVerdictLookup } from "./channel-mode.js";
import {
  SHADOW_RETENTION_MS,
  type ShadowFingerprint,
  type ShadowSource,
  buildShadowReport,
  computeShadowReport,
  hashShadowText,
  lastShadowVerdict,
  recordShadowObservation,
  resetShadowHmacKeyCache,
  resetShadowPruneClock,
  saveShadowVerdict,
  shadowHmacKey,
  shadowMessageKey,
  shadowVerdictForModeGate,
} from "./shadow.js";

const NOW = 10_000_000;
const MIN = 60_000;

function fingerprint(overrides: Partial<ShadowFingerprint> = {}): ShadowFingerprint {
  return {
    chat: "5511999990001",
    sender: "5511999990001",
    isGroup: false,
    senderLid: false,
    kind: "text",
    textHash: "aaaa",
    fromMe: false,
    history: false,
    ...overrides,
  };
}

function record(
  source: ShadowSource,
  key: string,
  overrides: Partial<ShadowFingerprint> = {},
  observedAt = NOW - 10 * MIN,
): ShadowObservationRecord {
  return {
    account: "luis",
    source,
    messageKey: key,
    fingerprintJson: JSON.stringify(fingerprint(overrides)),
    observedAt,
  };
}

/** `count` DMs seen identically by both sides, plus one group message with a LID participant on both. */
function passingRecords(count = 50): ShadowObservationRecord[] {
  const records: ShadowObservationRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    records.push(record("native", `luis:dm:${i}`), record("reference", `luis:dm:${i}`));
  }
  const group = { chat: "1203630000@g.us", isGroup: true, senderLid: true, sender: "5511999990002" };
  records.push(record("native", "luis:grp:1", group), record("reference", "luis:grp:1", group));
  return records;
}

describe("shadow report verdict", () => {
  it("passes with enough matched messages, a group with a LID participant, and no divergence", () => {
    const report = computeShadowReport("luis", passingRecords(50), { now: NOW });
    expect(report.verdict).toBe("PASSA");
    expect(report.reasons).toEqual([]);
    expect(report.counts).toMatchObject({ matched: 51, identical: 51, divergent: 0, groupsWithLid: 1 });
  });

  it("does not pass with too few matched messages, and says how many were needed", () => {
    const report = computeShadowReport("luis", passingRecords(10), { now: NOW });
    expect(report.verdict).toBe("NAO_PASSA");
    expect(report.reasons.join(" ")).toContain("11 matched, 50 required");
  });

  it("does not pass without a group that has a LID participant on both sides", () => {
    const records = passingRecords(60).filter((r) => !r.messageKey.includes("grp"));
    const report = computeShadowReport("luis", records, { now: NOW });
    expect(report.verdict).toBe("NAO_PASSA");
    expect(report.reasons.join(" ")).toContain("groups with a LID participant: 0, 1 required");
    // The operator can lower the bar knowingly, and the verdict records the thresholds it used.
    const lowered = computeShadowReport("luis", records, { now: NOW, minGroups: 0 });
    expect(lowered.verdict).toBe("PASSA");
    expect(lowered.thresholds.minGroups).toBe(0);
  });

  it("a LID participant counts only when BOTH sides saw the sender as a LID", () => {
    const records = passingRecords(60).filter((r) => !r.messageKey.includes("grp"));
    const group = { chat: "1203630000@g.us", isGroup: true, sender: "5511999990002" };
    records.push(
      record("native", "luis:grp:1", { ...group, senderLid: true }),
      record("reference", "luis:grp:1", group),
    );
    expect(computeShadowReport("luis", records, { now: NOW }).counts.groupsWithLid).toBe(0);
  });

  it("a divergence of chat, sender or group flag blocks the verdict", () => {
    for (const field of ["chat", "sender", "isGroup"] as const) {
      const records = passingRecords(60);
      records.push(
        record("native", "luis:dm:x"),
        record("reference", "luis:dm:x", field === "isGroup" ? { isGroup: true } : { [field]: "other" }),
      );
      const report = computeShadowReport("luis", records, { now: NOW });
      expect(report.verdict).toBe("NAO_PASSA");
      expect(report.divergences.find((d) => d.messageKey === "luis:dm:x")).toMatchObject({ blocking: true });
      expect(report.reasons.join(" ")).toContain("divergence of chat or sender: 1");
    }
  });

  it("a divergence of text hash, kind, media kind, quote or echo flag is a warning and does not block", () => {
    for (const change of [
      { textHash: "bbbb" },
      { kind: "media" as const },
      { mediaKind: "image" },
      { quotedId: "q" },
      { fromMe: true },
    ]) {
      const records = passingRecords(60);
      records.push(record("native", "luis:dm:y"), record("reference", "luis:dm:y", change));
      const report = computeShadowReport("luis", records, { now: NOW });
      expect(report.verdict).toBe("PASSA");
      expect(report.counts.divergent).toBe(1);
      expect(report.divergences[0]).toMatchObject({ messageKey: "luis:dm:y", blocking: false });
    }
  });

  it("a message only the reference saw blocks after the tolerance, and is pending inside it", () => {
    const late = [...passingRecords(60), record("reference", "luis:dm:ref-only", {}, NOW - 5 * MIN)];
    const blocked = computeShadowReport("luis", late, { now: NOW });
    expect(blocked.verdict).toBe("NAO_PASSA");
    expect(blocked.counts.onlyReference).toBe(1);
    expect(blocked.onlyReference).toEqual(["luis:dm:ref-only"]);

    const fresh = [...passingRecords(60), record("reference", "luis:dm:ref-only", {}, NOW - 30_000)];
    const pending = computeShadowReport("luis", fresh, { now: NOW });
    expect(pending.verdict).toBe("PASSA");
    expect(pending.counts).toMatchObject({ pending: 1, onlyReference: 0 });
  });

  it("a message only the native side saw is listed but does not block", () => {
    const records = [...passingRecords(60), record("native", "luis:dm:native-only", {}, NOW - 5 * MIN)];
    const report = computeShadowReport("luis", records, { now: NOW });
    expect(report.verdict).toBe("PASSA");
    expect(report.counts.onlyNative).toBe(1);
    expect(report.onlyNative).toEqual(["luis:dm:native-only"]);
  });

  it("a message only the native side saw a moment ago is pending, not listed: the reference may still be on its way", () => {
    const records = [...passingRecords(60), record("native", "luis:dm:native-fresh", {}, NOW - 30_000)];
    const report = computeShadowReport("luis", records, { now: NOW });
    expect(report.counts).toMatchObject({ pending: 1, onlyNative: 0 });
    expect(report.onlyNative).toEqual([]);
  });

  it("a DM from a LID sender is not a group with a LID participant", () => {
    const records = passingRecords(60).filter((r) => !r.messageKey.includes("grp"));
    records.push(
      record("native", "luis:dm:lid", { senderLid: true }),
      record("reference", "luis:dm:lid", { senderLid: true }),
    );
    const report = computeShadowReport("luis", records, { now: NOW });
    expect(report.counts.groupsWithLid).toBe(0);
    expect(report.verdict).toBe("NAO_PASSA");
  });

  it("keeps history deliveries out of the comparison and counts them apart", () => {
    const records = [
      ...passingRecords(60),
      record("native", "luis:dm:old", { history: true }),
      record("reference", "luis:dm:old2", { history: true }),
    ];
    const report = computeShadowReport("luis", records, { now: NOW });
    expect(report.verdict).toBe("PASSA");
    expect(report.counts).toMatchObject({ history: 2, onlyReference: 0, onlyNative: 0 });
  });

  it("reads only the account and the window asked for", () => {
    const records = [
      ...passingRecords(60),
      { ...record("reference", "other:dm:1"), account: "other" },
      record("reference", "luis:dm:ancient", {}, NOW - 3 * 24 * 60 * MIN),
    ];
    const report = computeShadowReport("luis", records, { now: NOW, windowMs: 24 * 60 * MIN });
    expect(report.counts.onlyReference).toBe(0);
    expect(report.verdict).toBe("PASSA");
  });

  it("skips an unreadable row instead of failing the report", () => {
    const records = [...passingRecords(60), { ...record("native", "luis:dm:bad"), fingerprintJson: "{not json" }];
    expect(computeShadowReport("luis", records, { now: NOW }).verdict).toBe("PASSA");
  });
});

describe("shadow store, key and verdict", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-shadow-");
    resetShadowHmacKeyCache();
    resetShadowPruneClock();
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("the join key does not carry the channel instance", () => {
    expect(shadowMessageKey("luis", "5511999990001", "ABC123")).toBe("luis:5511999990001:ABC123");
  });

  it("keeps the text hash key in a 0600 file inside a 0700 directory, and reuses it", () => {
    const first = shadowHmacKey();
    const path = join(stateDir!, "channels", "shadow-hmac.key");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(stateDir!, "channels")).mode & 0o777).toBe(0o700);
    resetShadowHmacKeyCache();
    expect(shadowHmacKey().equals(first)).toBe(true);
  });

  it("tightens a key file left with a loose mode and refuses a truncated one", () => {
    const path = join(stateDir!, "channels", "shadow-hmac.key");
    shadowHmacKey();
    resetShadowHmacKeyCache();
    writeFileSync(path, Buffer.alloc(32, 7));
    chmodSync(path, 0o644);
    expect(statSync(path).mode & 0o777).toBe(0o644);
    shadowHmacKey();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    resetShadowHmacKeyCache();
    writeFileSync(path, Buffer.alloc(4, 1), { mode: 0o600 });
    expect(() => shadowHmacKey()).toThrow("truncated");
  });

  it("hashes with a key, not with the text alone: the same text with another key differs, and a short text is not a plain SHA", () => {
    const a = hashShadowText("oi", Buffer.alloc(32, 1));
    const b = hashShadowText("oi", Buffer.alloc(32, 2));
    expect(a).not.toBe(b);
    expect(a).toBe(hashShadowText("oi", Buffer.alloc(32, 1)));
    // sha256("oi") starts with 5c7c... : the stored value must not be it.
    expect(a).not.toBe("5c7c8b0b5b3ec5ddc7c9cc1f6bba2b9a".slice(0, 32));
    expect(a).toHaveLength(32);
    // The same text normalizes the same way on both sides.
    expect(hashShadowText("é", Buffer.alloc(32, 1))).toBe(hashShadowText("é", Buffer.alloc(32, 1)));
  });

  it("stores one row per (account, source, key): a redelivery adds nothing and the first one wins", () => {
    const base = { account: "luis", source: "native" as const, messageKey: "luis:c:1", observedAt: NOW };
    expect(recordShadowObservation({ ...base, fingerprint: fingerprint({ textHash: "first" }) }, NOW)).toBe(true);
    expect(recordShadowObservation({ ...base, fingerprint: fingerprint({ textHash: "second" }) }, NOW)).toBe(false);
    expect(recordShadowObservation({ ...base, source: "reference", fingerprint: fingerprint() }, NOW)).toBe(true);
    const rows = dbListShadowObservations("luis", 0);
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows.find((r) => r.source === "native")!.fingerprintJson).textHash).toBe("first");
  });

  it("never stores the message text: the fingerprint has a hash and no text field", () => {
    recordShadowObservation(
      {
        account: "luis",
        source: "native",
        messageKey: "luis:c:2",
        fingerprint: fingerprint({ textHash: hashShadowText("segredo do cliente") }),
        observedAt: NOW,
      },
      NOW,
    );
    const stored = dbListShadowObservations("luis", 0)[0]!.fingerprintJson;
    expect(stored).not.toContain("segredo");
    expect(Object.keys(JSON.parse(stored))).not.toContain("text");
  });

  it("prunes observations older than the retention, on the next record after an hour", () => {
    const now = 20 * SHADOW_RETENTION_MS;
    const old = now - SHADOW_RETENTION_MS - MIN;
    recordShadowObservation(
      { account: "luis", source: "native", messageKey: "luis:c:old", fingerprint: fingerprint(), observedAt: old },
      now,
    );
    expect(dbListShadowObservations("luis", 0).map((r) => r.messageKey)).toContain("luis:c:old");
    // A record two hours later runs the retention first.
    recordShadowObservation(
      {
        account: "luis",
        source: "native",
        messageKey: "luis:c:new",
        fingerprint: fingerprint(),
        observedAt: now + 2 * 60 * MIN,
      },
      now + 2 * 60 * MIN,
    );
    expect(dbListShadowObservations("luis", 0).map((r) => r.messageKey)).toEqual(["luis:c:new"]);
  });

  it("builds a report from the store and keeps the last verdict per account", () => {
    for (const r of passingRecords(50)) {
      recordShadowObservation(
        {
          account: "luis",
          source: r.source,
          messageKey: r.messageKey,
          fingerprint: JSON.parse(r.fingerprintJson),
          observedAt: r.observedAt,
        },
        r.observedAt,
      );
    }
    expect(lastShadowVerdict("luis")).toBeNull();
    const report = buildShadowReport("luis", { now: NOW });
    expect(report.verdict).toBe("PASSA");
    saveShadowVerdict(report);
    expect(lastShadowVerdict("luis")).toMatchObject({ account: "luis", passed: true, generatedAt: NOW });
    expect(lastShadowVerdict("luis")?.thresholds).toEqual({ minMessages: 50, minGroups: 1, toleranceMs: 2 * MIN });
    expect(lastShadowVerdict("someone-else")).toBeNull();
    // A later failing report replaces it.
    saveShadowVerdict({ ...report, verdict: "NAO_PASSA", generatedAt: NOW + 1 });
    expect(lastShadowVerdict("luis")).toMatchObject({ passed: false, generatedAt: NOW + 1 });
  });
});

describe("mode active needs a passing shadow verdict", () => {
  let stateDir: string | null = null;
  let previousLookup: ReturnType<typeof registerShadowVerdictLookup>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-shadow-mode-");
    mkdirSync(join(stateDir, "channels"), { recursive: true });
    // `ravi channels` registers this adapter when it loads; the gate reads the verdict only through it.
    previousLookup = registerShadowVerdictLookup(shadowVerdictForModeGate);
  });

  afterEach(async () => {
    registerShadowVerdictLookup(previousLookup);
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const passing = () => buildShadowReportFrom(passingRecords(50));

  function buildShadowReportFrom(records: ShadowObservationRecord[]) {
    return computeShadowReport("luis", records, { now: NOW });
  }

  it("refuses shadow → active without a verdict, then with a failing one, and allows it after a passing one", () => {
    const row = dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "shadow" });
    const move = () => assertModeTransitionAllowed({ name: "luis", current: dbGetChannel("luis")!, to: "active" });
    expect(row.mode).toBe("shadow");
    expect(move).toThrow("no shadow report yet");
    saveShadowVerdict(computeShadowReport("luis", passingRecords(5), { now: NOW }));
    expect(move).toThrow("did not pass");
    saveShadowVerdict(passing());
    expect(move).not.toThrow();
  });

  it("does not gate the way back, a row that is already active, a native-only provider or an operator override; a new active row is gated", () => {
    dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "shadow" });
    const shadowRow = dbGetChannel("luis")!;
    expect(() => assertModeTransitionAllowed({ name: "luis", current: shadowRow, to: "shadow" })).not.toThrow();
    expect(() =>
      assertModeTransitionAllowed({ name: "luis", current: { ...shadowRow, mode: "active" }, to: "active" }),
    ).not.toThrow();
    expect(() => assertModeTransitionAllowed({ name: "luis", current: null, to: "active" })).toThrow(
      "no shadow report yet",
    );
    expect(() =>
      assertModeTransitionAllowed({
        name: "team",
        current: { ...shadowRow, name: "team", provider: "slack" },
        to: "active",
      }),
    ).not.toThrow();
    expect(() =>
      assertModeTransitionAllowed({ name: "luis", current: shadowRow, to: "active" }, { force: true }),
    ).not.toThrow();
    expect(() =>
      assertModeTransitionAllowed({ name: "luis", current: null, to: "active" }, { force: true }),
    ).not.toThrow();
  });
});
