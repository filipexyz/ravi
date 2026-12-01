import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { loadRouterConfig } from "./config.js";
import { dbDeleteChannel, dbGetChannel, dbUpdateChannel, dbUpsertChannel } from "./router-db.js";

let stateDir: string | null = null;

/** Fake clock: `mode_since` is the instant the mode changed, so the tests pin it. */
function atTime<T>(ms: number, run: () => T): T {
  const real = Date.now;
  Date.now = () => ms;
  try {
    return run();
  } finally {
    Date.now = real;
  }
}

describe("channels.mode_since: the instant the mode last changed", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-channel-mode-since-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("stamps a new row with its creation instant, in either mode", () => {
    const shadow = atTime(1_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "shadow" }));
    expect(shadow.modeSince).toBe(1_000);
    const active = atTime(2_000, () => dbUpsertChannel({ name: "other", provider: "whatsapp", mode: "active" }));
    expect(active.mode).toBe("active");
    expect(active.modeSince).toBe(2_000);
    // Without a mode a WhatsApp row is born in shadow (A1c), and its stamp is its creation instant too.
    const defaulted = atTime(3_000, () => dbUpsertChannel({ name: "third", provider: "whatsapp" }));
    expect(defaulted.mode).toBe("shadow");
    expect(defaulted.modeSince).toBe(3_000);
  });

  it("moves the stamp only when the mode really changes (set, then the same value again)", () => {
    atTime(1_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "shadow" }));
    const toActive = atTime(5_000, () => dbUpdateChannel("luis", { mode: "active" }));
    expect(toActive.mode).toBe("active");
    expect(toActive.modeSince).toBe(5_000);
    const same = atTime(9_000, () => dbUpdateChannel("luis", { mode: "active" }));
    expect(same.modeSince).toBe(5_000);
    const back = atTime(12_000, () => dbUpdateChannel("luis", { mode: "shadow" }));
    expect(back.modeSince).toBe(12_000);
  });

  it("keeps the stamp when another property changes or an upsert repeats the mode", () => {
    atTime(1_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "active" }));
    expect(atTime(3_000, () => dbUpdateChannel("luis", { enabled: false })).modeSince).toBe(1_000);
    expect(atTime(4_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "active" })).modeSince).toBe(
      1_000,
    );
    expect(atTime(6_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "shadow" })).modeSince).toBe(
      6_000,
    );
  });

  it("counts a revived (soft-deleted) row as a change, so it never inherits an old handover instant", () => {
    atTime(1_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "active" }));
    expect(dbDeleteChannel("luis")).toBe(true);
    const revived = atTime(8_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "active" }));
    expect(revived.modeSince).toBe(8_000);
  });

  it("restarts a recreated row without a mode in the default mode and at the recreation instant (no inherited mode or stamp)", () => {
    atTime(1_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "active" }));
    expect(dbDeleteChannel("luis")).toBe(true);
    const revived = atTime(9_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp" }));
    expect(revived.mode).toBe("shadow");
    expect(revived.modeSince).toBe(9_000);
    // A live row upserted without a mode keeps its mode and its stamp.
    atTime(9_500, () => dbUpdateChannel("luis", { mode: "active" }));
    const kept = atTime(10_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp" }));
    expect(kept.mode).toBe("active");
    expect(kept.modeSince).toBe(9_500);
  });

  it("projects the stamp into the router config the consumer and the driver read", () => {
    atTime(7_000, () => dbUpsertChannel({ name: "luis", provider: "whatsapp", mode: "active" }));
    expect(loadRouterConfig().channels?.luis?.modeSince).toBe(7_000);
    expect(dbGetChannel("luis")?.modeSince).toBe(7_000);
  });
});
