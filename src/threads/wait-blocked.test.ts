import { describe, expect, it } from "bun:test";
import {
  decideThreadWaitBlocked,
  describeThreadWaitBlocked,
  THREAD_WAIT_BLOCKED_FIRST_MS,
  THREAD_WAIT_BLOCKED_MAX_NOTICES,
  THREAD_WAIT_BLOCKED_RESERVATION_LEASE_MS,
  type ThreadWaitBlockedInput,
  type ThreadWaitBlockedRecord,
} from "./wait-blocked.js";

const NOW = 1_800_000_000_000;
const H = 3_600_000;
const REINFORM = 12 * H;

function input(overrides: Partial<ThreadWaitBlockedInput> = {}): ThreadWaitBlockedInput {
  return {
    now: NOW,
    threadOpen: true,
    wait: { kind: "ci", ref: "filipexyz/ravi#1500", since: NOW - 100 * H },
    turn: { turnId: "t-failed", startedAt: NOW - 50 * H - 5_000, completedAt: NOW - 50 * H },
    health: { state: "attention", reason: "failed", turnId: "t-failed", since: NOW - 50 * H },
    queuedPrompt: false,
    record: null,
    reinformMs: REINFORM,
    ...overrides,
  };
}

function record(overrides: Partial<ThreadWaitBlockedRecord> = {}): ThreadWaitBlockedRecord {
  return {
    requestId: "r1",
    turnId: "t-failed",
    waitKey: "ci:filipexyz/ravi#1500",
    notices: 1,
    notifiedAt: NOW - 1,
    episodeAt: NOW - 100 * H,
    pendingNotice: null,
    pendingAt: null,
    updatedAt: NOW - 1,
    ...overrides,
  };
}

describe("decideThreadWaitBlocked", () => {
  it("tells the parent about a wait whose latest turn failed and nothing replaced", () => {
    expect(decideThreadWaitBlocked(input())).toEqual({
      kind: "inform",
      waitKey: "ci:filipexyz/ravi#1500",
      turnId: "t-failed",
      notices: 1,
      resume: false,
      blockedSince: NOW - 50 * H,
    });
  });

  it("leaves the failed-turn notice its time: nothing before the first delay", () => {
    const failed = (age: number) => ({ turnId: "t-failed", startedAt: NOW - age - 5_000, completedAt: NOW - age });
    expect(decideThreadWaitBlocked(input({ turn: failed(THREAD_WAIT_BLOCKED_FIRST_MS - 1) })).kind).toBe("none");
    expect(decideThreadWaitBlocked(input({ turn: failed(THREAD_WAIT_BLOCKED_FIRST_MS) })).kind).toBe("inform");
    // First looked at days late (an upgrade): the failure's age is the turn's own end, so it is told at once.
    expect(
      decideThreadWaitBlocked(
        input({
          turn: failed(100 * H),
          health: { state: "attention", reason: "failed", turnId: "t-failed", since: NOW - 1_000 },
        }),
      ).kind,
    ).toBe("inform");
  });

  it("does nothing without a wait, on a closed thread, or for any state that is not a failure", () => {
    expect(decideThreadWaitBlocked(input({ wait: null })).kind).toBe("none");
    expect(decideThreadWaitBlocked(input({ threadOpen: false })).kind).toBe("none");
    expect(decideThreadWaitBlocked(input({ health: null })).kind).toBe("none");
    for (const reason of ["no_signal", "no_reply", "owner_lost", null]) {
      expect(
        decideThreadWaitBlocked(
          input({ health: { state: "attention", reason, turnId: "t-failed", since: NOW - 50 * H } }),
        ).kind,
      ).toBe("none");
    }
    for (const state of ["idle", "running", "interrupted", "closed"]) {
      expect(
        decideThreadWaitBlocked(input({ health: { state, reason: "failed", turnId: "t-failed", since: NOW - 50 * H } }))
          .kind,
      ).toBe("none");
    }
  });

  it("a request the runtime holds for a model credential is not an abandoned turn", () => {
    expect(decideThreadWaitBlocked(input({ retained: true })).kind).toBe("none");
    expect(decideThreadWaitBlocked(input({ retained: false })).kind).toBe("inform");
  });

  it("a newer turn, a turn still running or a queued prompt means the thread is not stopped", () => {
    // The recorded failure is about an older turn than the latest one.
    expect(
      decideThreadWaitBlocked(input({ turn: { turnId: "t-newer", startedAt: NOW - H, completedAt: NOW - H + 10 } }))
        .kind,
    ).toBe("none");
    expect(
      decideThreadWaitBlocked(input({ turn: { turnId: "t-failed", startedAt: NOW - H, completedAt: null } })).kind,
    ).toBe("none");
    expect(decideThreadWaitBlocked(input({ queuedPrompt: true })).kind).toBe("none");
  });

  it("reminds again after the re-inform interval, doubling, and stops after the last reminder", () => {
    // After reminder 1 (told at T): due at T + 12 h; after 2: T + 24 h; after 3: T + 48 h; after 4: never.
    for (const [told, wait] of [
      [1, 1],
      [2, 2],
      [3, 4],
    ] as const) {
      const at = NOW - wait * REINFORM;
      const early = decideThreadWaitBlocked(input({ record: record({ notices: told, notifiedAt: at + 1 }) }));
      const due = decideThreadWaitBlocked(input({ record: record({ notices: told, notifiedAt: at }) }));
      expect(early.kind).toBe("none");
      expect(due).toMatchObject({ kind: "inform", notices: told + 1 });
    }
    expect(
      decideThreadWaitBlocked(
        input({ record: record({ notices: THREAD_WAIT_BLOCKED_MAX_NOTICES, notifiedAt: NOW - 1_000 * H }) }),
      ).kind,
    ).toBe("none");
  });

  it("a reservation nobody confirmed is held while its lease runs, then resumed with the same number at once", () => {
    // The 4th reminder was reserved 48 h after the 3rd and its holder stopped before publishing.
    const reserved = (age: number) =>
      record({ notices: 3, notifiedAt: NOW - 48 * H, pendingNotice: 4, pendingAt: NOW - age });
    expect(decideThreadWaitBlocked(input({ record: reserved(60_000) })).kind).toBe("none");
    expect(
      decideThreadWaitBlocked(input({ record: reserved(THREAD_WAIT_BLOCKED_RESERVATION_LEASE_MS) })),
    ).toMatchObject({
      kind: "inform",
      notices: 4,
      resume: true,
    });
    // Resumed even if the schedule would not make a new reminder due yet: it was due when it was reserved.
    expect(
      decideThreadWaitBlocked(
        input({ record: record({ notices: 0, notifiedAt: null, pendingNotice: 1, pendingAt: NOW - 10 * 60_000 }) }),
      ),
    ).toMatchObject({ kind: "inform", notices: 1, resume: true });
  });

  it("a reservation of another turn or wait is not resumed: that episode starts over", () => {
    const stale = record({ turnId: "t-older", notices: 2, pendingNotice: 3, pendingAt: NOW - H });
    expect(decideThreadWaitBlocked(input({ record: stale }))).toMatchObject({
      kind: "inform",
      notices: 1,
      resume: false,
    });
  });

  it("a new failed turn, or a different wait, is a new episode with its own count", () => {
    const told = record({ notices: THREAD_WAIT_BLOCKED_MAX_NOTICES, notifiedAt: NOW - 1_000 * H });
    expect(decideThreadWaitBlocked(input({ record: told })).kind).toBe("none");
    expect(
      decideThreadWaitBlocked(
        input({
          record: told,
          turn: { turnId: "t-second", startedAt: NOW - 50 * H - 5_000, completedAt: NOW - 50 * H },
          health: { state: "attention", reason: "failed", turnId: "t-second", since: NOW - 50 * H },
        }),
      ),
    ).toMatchObject({ kind: "inform", turnId: "t-second", notices: 1 });
    expect(
      decideThreadWaitBlocked(input({ record: told, wait: { kind: "review", ref: "abc", since: NOW - 10 * H } })),
    ).toMatchObject({ kind: "inform", waitKey: "review:abc", notices: 1 });
  });

  it("the re-inform interval comes from the setting, not a constant", () => {
    const at = NOW - 3 * H;
    expect(
      decideThreadWaitBlocked(input({ reinformMs: 4 * H, record: record({ notices: 1, notifiedAt: at }) })).kind,
    ).toBe("none");
    expect(
      decideThreadWaitBlocked(input({ reinformMs: 3 * H, record: record({ notices: 1, notifiedAt: at }) })).kind,
    ).toBe("inform");
  });
});

describe("describeThreadWaitBlocked", () => {
  it("states the wait, the ages, the count and the next steps from fixed text only", () => {
    const text = describeThreadWaitBlocked({
      wait: { kind: "ci", ref: "filipexyz/ravi#1500", since: NOW - 100 * H },
      now: NOW,
      blockedSince: NOW - 50 * H,
      notices: 2,
      thread: "main-t-1",
    });
    expect(text).toContain("aguardando CI (filipexyz/ravi#1500) há 4 dias");
    expect(text).toContain("o último turno da thread falhou há 2 dias");
    expect(text).toContain("Lembrete 2 de 4");
    expect(text).toContain("esse turno não será retomado sozinho");
    expect(text).toContain("recusa enquanto houver decisão aberta ou follow ativo");
    expect(text).toContain("ravi sessions trace main-t-1 --explain");
    expect(text).toContain('ravi sessions thread-send main-t-1 "<instrução>"');
    expect(text).toContain("close-thread --session main-t-1");
    expect(text).not.toContain("último: depois só");
  });

  it("quotes a thread name that is not a plain word, so a copied command cannot run anything else", () => {
    const text = describeThreadWaitBlocked({
      wait: { kind: "ci", ref: "filipexyz/ravi#1", since: NOW - 10 * H },
      now: NOW,
      blockedSince: NOW - 7 * H,
      notices: 1,
      thread: "t;touch /tmp/x $(id)",
    });
    expect(text).toContain("ravi sessions trace 't;touch /tmp/x $(id)' --explain");
    expect(text).toContain("thread-send 't;touch /tmp/x $(id)' \"<instrução>\"");
    expect(text).toContain("close-thread --session 't;touch /tmp/x $(id)' --return");
    expect(text).not.toContain("trace t;touch");
  });

  it("marks the last reminder", () => {
    const text = describeThreadWaitBlocked({
      wait: { kind: "review", ref: null, since: NOW - 10 * H },
      now: NOW,
      blockedSince: NOW - 7 * H,
      notices: THREAD_WAIT_BLOCKED_MAX_NOTICES,
      thread: "t",
    });
    expect(text).toContain("aguardando revisão há 10 h");
    expect(text).toContain("(último: depois só um turno novo ou outra espera é avisado)");
  });
});
