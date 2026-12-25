import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { salasCallerForPagesViewer, type SalasCaller } from "./context";
import { createRoomEntry, type RoomDecision, type RoomScope } from "./room-entry";

const requestId = randomUUID();
const runId = randomUUID();
const link = { requestId };
const execution = { requestId, runId };
function pickup({ admissionId }: { admissionId: string }) {
  return { ...execution, admissionId };
}
const site = { organizationId: randomUUID(), projectId: randomUUID(), siteId: randomUUID() };

function viewer(userId: string = randomUUID()) {
  return salasCallerForPagesViewer({ ...site, requestId: randomUUID(), userId, pagesSessionId: randomUUID() });
}

const owner = viewer();
const member = viewer();
const stranger = viewer();

// Synthetic records, registered independently of the link and the browser input.
function fixture() {
  let time = 1_800_000_000_000;
  const now = () => time;
  const decisions = new Map<string, RoomDecision>();
  const key = (session: string, run: string | null) => JSON.stringify([session, run]);
  function allow(person: SalasCaller, run: string | null, overrides: Partial<RoomDecision> = {}) {
    decisions.set(key(person.pagesSessionId, run), {
      organizationId: site.organizationId,
      projectId: site.projectId,
      pageSiteId: site.siteId,
      pagesSessionId: person.pagesSessionId,
      userId: person.userId,
      requestedByUserId: owner.userId,
      releaseId: "release_A",
      requestId,
      runId: run,
      expiresAt: now() + 60_000,
      ...overrides,
    });
  }
  allow(owner, null);
  allow(owner, runId);
  allow(member, runId);
  const decision = (scope: RoomScope) => decisions.get(key(scope.pagesSessionId, scope.runId)) ?? null;
  const starts: RoomScope[] = [];
  const terminal = Promise.withResolvers<void>();
  const run = {
    roomId: runId,
    requestId,
    closed: terminal.promise,
    async close() {
      terminal.resolve();
    },
  };
  const host = {
    async start(scope: RoomScope) {
      starts.push(scope);
      return run;
    },
  };
  const service = createRoomEntry({ host, now });
  const rooms = {
    enter: (v: SalasCaller | null, input: unknown) => service.enter(v, input, decision),
    take: (v: SalasCaller | null, input: unknown) => service.take(v, input, { left: Promise.resolve(), async renewUntil() {}, disconnect: async () => {} }),
    conduct: (v: SalasCaller | null, input: unknown, fn: (id: string) => unknown) => service.conduct(v, input, decision, fn),
    end: (v: SalasCaller | null, input: unknown) => service.end(v, input, decision),
  };
  return {
    host, rooms, now, starts, run, terminal, allow, decision,
    advance: (ms: number) => { time += ms; },
    revoke: (person: SalasCaller) => decisions.delete(key(person.pagesSessionId, runId)),
  };
}

describe("private Page room entry (isolated host)", () => {
  test("two opens share one start and one reservation, each viewer takes only their own seat", async () => {
    const { rooms, starts, now } = fixture();
    const [first, second] = await Promise.all([rooms.enter(owner, link), rooms.enter(owner, link)]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ requestId, runId: null, userId: owner.userId });
    expect(first).toEqual(second);
    expect(first).toEqual({ runId, participantId: expect.any(String), admissionId: expect.any(String), role: "host", expiresAt: now() + 30_000 });
    const guest = await rooms.enter(member, link);
    expect(guest).toEqual({ runId, participantId: expect.any(String), admissionId: expect.any(String), role: "member", expiresAt: now() + 30_000 });
    expect(guest.participantId).not.toEqual(first.participantId);
    await expect(rooms.take(member, pickup(first))).rejects.toThrow("not_found");
    await expect(rooms.take(owner, pickup(guest))).rejects.toThrow("not_found");
    expect(await rooms.take(member, pickup(guest))).toEqual(guest);
    await expect(rooms.take(member, pickup(guest))).rejects.toThrow("not_found");
    expect(await rooms.take(owner, pickup(first))).toEqual(first);
    expect(starts).toHaveLength(1);
  });

  test("a link alone never opens the room or confers management", async () => {
    const { rooms, starts } = fixture();
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    await expect(rooms.enter(stranger, link)).rejects.toThrow("not_found");
    expect(starts).toHaveLength(0);
    await rooms.enter(owner, link);
    const guest = await rooms.enter(member, link);
    await expect(rooms.enter(stranger, link)).rejects.toThrow("not_found");
    const commands: string[] = [];
    const next = (id: string) => commands.push(id);
    await expect(rooms.conduct(member, execution, next)).rejects.toThrow("not_found");
    await expect(rooms.end(member, execution)).rejects.toThrow("not_found");
    await rooms.conduct(owner, execution, next);
    expect(commands).toEqual([runId]);
    await rooms.end(owner, execution);
    await expect(rooms.take(member, pickup(guest))).rejects.toThrow("not_found");
    await expect(rooms.conduct(owner, execution, next)).rejects.toThrow("not_found");
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    expect(starts).toHaveLength(1);
  });
});

describe("server decisions", () => {
  test("a missing host, own-member session or decision cannot start a room", async () => {
    const { host, now, starts, decision, rooms } = fixture();
    await expect(createRoomEntry({ now }).enter(owner, link, decision)).rejects.toThrow("not_found");
    await expect(createRoomEntry({ host, now }).enter(owner, link, () => null)).rejects.toThrow("not_found");
    // The connector supplies a caller only after isOwnMemberPagesSession and all Page checks pass.
    await expect(rooms.enter(null, link)).rejects.toThrow("not_found");
    await expect(rooms.enter({ ...owner, pagesSessionId: "" }, link)).rejects.toThrow("not_found");
    expect(starts).toHaveLength(0);
  });

  test("only pickup accepts an admission ID and it requires the exact reservation", async () => {
    const { rooms, starts } = fixture();
    for (const extra of [{ role: "host" }, { userId: owner.userId }, { siteId: site.siteId }, { runId }, { admissionId: randomUUID() }]) {
      await expect(rooms.enter(owner, { ...link, ...extra })).rejects.toThrow("payload_invalid");
    }
    expect(starts).toHaveLength(0);
    const seat = await rooms.enter(owner, link);
    await expect(rooms.take(owner, execution)).rejects.toThrow("payload_invalid");
    await expect(rooms.take(owner, { ...execution, admissionId: "invalid" })).rejects.toThrow("payload_invalid");
    await expect(rooms.take(owner, pickup({ admissionId: randomUUID() }))).rejects.toThrow("not_found");
    await expect(rooms.end(owner, pickup(seat))).rejects.toThrow("payload_invalid");
    await expect(rooms.take(owner, { ...pickup(seat), participantId: seat.participantId })).rejects.toThrow("payload_invalid");
    await expect(rooms.end(owner, { ...execution, role: "host" })).rejects.toThrow("payload_invalid");
    await expect(rooms.take(owner, { ...pickup(seat), runId: randomUUID() })).rejects.toThrow("not_found");
    expect(await rooms.take({ ...owner, requestId: randomUUID() }, pickup(seat))).toEqual(seat);
  });

  for (const key of ["organizationId", "projectId", "pageSiteId", "userId", "pagesSessionId",
    "requestedByUserId", "requestId", "runId"] as const) {
    test(`a different ${key} in the server decision cannot authorize the guest`, async () => {
      const { rooms, allow } = fixture();
      await rooms.enter(owner, link);
      allow(member, runId, { [key]: randomUUID() });
      await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    });
  }

  test("the server must identify the release and keep it pinned until pickup", async () => {
    const { rooms, allow, advance, now } = fixture();
    await rooms.enter(owner, link);
    allow(member, runId, { releaseId: "" });
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    allow(member, runId);
    const initial = await rooms.enter(member, link);
    allow(member, runId, { releaseId: "release_B" });
    await expect(rooms.take(member, pickup(initial))).rejects.toThrow("not_found");
    const seat = await rooms.enter(member, link);
    advance(100);
    allow(member, runId, { releaseId: "release_B", expiresAt: now() + 500 });
    const limited = await rooms.enter(member, link);
    expect(limited).toEqual({ ...seat, expiresAt: now() + 500 });
    allow(member, runId, { releaseId: "release_B" });
    expect(await rooms.enter(member, link)).toEqual(limited);
    expect(await rooms.take(member, pickup(limited))).toEqual(limited);
    await expect(rooms.take(member, pickup(limited))).rejects.toThrow("not_found");
  });

  test("another signed-in session or person has no claim to an existing reservation", async () => {
    const { rooms, allow } = fixture();
    const original = await rooms.enter(owner, link);
    const differentSession = viewer(owner.userId);
    allow(differentSession, runId);
    await expect(rooms.take(differentSession, pickup(original))).rejects.toThrow("not_found");
    const other = { ...member, pagesSessionId: owner.pagesSessionId };
    allow(other, runId);
    await expect(rooms.take(other, pickup(original))).rejects.toThrow("not_found");
    allow(owner, runId);
    expect(await rooms.take(owner, pickup(original))).toEqual(original);
  });

  test("even an otherwise matching decision is confined to the original Page", async () => {
    const { rooms, allow } = fixture();
    await rooms.enter(owner, link);
    const elsewhere = { ...member, pageSiteId: randomUUID() };
    allow(elsewhere, runId, { pageSiteId: elsewhere.pageSiteId });
    await expect(rooms.enter(elsewhere, link)).rejects.toThrow("not_found");
  });

  test("the reservation never extends its deadline and requires live permission at pickup", async () => {
    const { rooms, now, allow, advance, revoke } = fixture();
    const ownerSeat = await rooms.enter(owner, link);
    allow(member, runId, { expiresAt: now() + 650 });
    const seat = await rooms.enter(member, link);
    expect(seat.expiresAt).toBe(now() + 650);
    advance(649);
    expect(await rooms.enter(member, link)).toEqual(seat);
    advance(1);
    await expect(rooms.take(member, pickup(seat))).rejects.toThrow("not_found");
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    advance(ownerSeat.expiresAt - now());
    await expect(rooms.take(owner, pickup(ownerSeat))).rejects.toThrow("not_found");
    const replacement = await rooms.enter(owner, link);
    revoke(owner);
    await expect(rooms.take(owner, pickup(replacement))).rejects.toThrow("not_found");
    await expect(rooms.end(owner, execution)).rejects.toThrow("not_found");
  });
});

describe("host lifetime", () => {
  test("an opening decision alone cannot admit the owner or leave a new run unattended", async () => {
    const { rooms, revoke, terminal, starts } = fixture();
    revoke(owner);
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    await terminal.promise;
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    expect(starts).toHaveLength(1);
  });

  test("the owner loses permission during startup", async () => {
    const { rooms, host, run, revoke, terminal } = fixture();
    const ready = Promise.withResolvers<typeof run>();
    host.start = () => ready.promise;
    const opening = rooms.enter(owner, link);
    await Promise.resolve();
    await Promise.resolve();
    revoke(owner);
    ready.resolve(run);
    await expect(opening).rejects.toThrow("not_found");
    await terminal.promise;
  });

  test("an expired pickup cannot take the next reservation on the same release", async () => {
    const { rooms, now, advance } = fixture();
    const first = await rooms.enter(owner, link);
    advance(first.expiresAt - now());
    const replacement = await rooms.enter(owner, link);
    expect(replacement.admissionId).not.toEqual(first.admissionId);
    await expect(rooms.take(owner, pickup(first))).rejects.toThrow("not_found");
    expect(await rooms.take(owner, pickup(replacement))).toEqual(replacement);
  });

  test("an independent shutdown invalidates every pending seat", async () => {
    const { rooms, terminal, starts } = fixture();
    const seat = await rooms.enter(owner, link);
    await rooms.enter(member, link);
    terminal.resolve();
    await terminal.promise;
    await expect(rooms.take(owner, pickup(seat))).rejects.toThrow("not_found");
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    expect(starts).toHaveLength(1);
  });

  test("closing prevents entry immediately and waits for terminal evidence", async () => {
    const { rooms, run, terminal } = fixture();
    await rooms.enter(owner, link);
    run.close = async () => {};
    let ended = false;
    const closing = rooms.end(owner, execution).then(() => { ended = true; });
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    expect(ended).toBe(false);
    terminal.resolve();
    await closing;
    expect(ended).toBe(true);
  });

  test("an uncertain stop never reopens the execution", async () => {
    const { rooms, run, starts } = fixture();
    await rooms.enter(owner, link);
    run.close = async () => { throw new Error("stop failed"); };
    await expect(rooms.end(owner, execution)).rejects.toThrow("close_unconfirmed");
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    expect(starts).toHaveLength(1);
  });
});

describe("integration boundaries", () => {
  test("only a new authorization for the exact run can admit a second session", async () => {
    const { rooms, allow } = fixture();
    await rooms.enter(owner, link);
    await expect(rooms.enter(viewer(owner.userId), link)).rejects.toThrow("not_found");
    const memberSeat = await rooms.enter(member, link);
    const second = viewer(member.userId);
    await expect(rooms.enter(second, link)).rejects.toThrow("not_found");
    allow(second, runId);
    await expect(rooms.take(second, pickup(memberSeat))).rejects.toThrow("not_found");
    expect(await rooms.take(member, pickup(memberSeat))).toEqual(memberSeat);
    expect((await rooms.enter(second, link)).role).toBe("member");
  });

  test("the connector can withhold the caller for every operation, including pickup", async () => {
    const { rooms } = fixture();
    const seat = await rooms.enter(owner, link);
    await expect(rooms.take(null, pickup(seat))).rejects.toThrow("not_found");
    await expect(rooms.conduct(null, execution, () => true)).rejects.toThrow("not_found");
    await expect(rooms.end(null, execution)).rejects.toThrow("not_found");
    expect((await rooms.take(owner, pickup(seat))).role).toBe("host");
  });

  test("a repeated join does not generate multiple participant identities in one session", async () => {
    const { rooms } = fixture();
    const seat = await rooms.enter(owner, link);
    expect(await rooms.take(owner, pickup(seat))).toEqual(seat);
    const again = await rooms.enter(owner, link);
    expect(again.participantId).toBe(seat.participantId);
    expect(again.admissionId).not.toBe(seat.admissionId);
    await expect(rooms.take(owner, pickup(seat))).rejects.toThrow("not_found");
    expect(await rooms.take(owner, pickup(again))).toEqual(again);
  });

  test("a short owner start order expires even if the run permission lasts longer", async () => {
    const { rooms, host, run, now, advance, allow, terminal } = fixture();
    allow(owner, null, { expiresAt: now() + 65 });
    host.start = async () => {
      advance(65);
      return run;
    };
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    await terminal.promise;
  });

  test("a failed launch cannot issue entry or start a second runner", async () => {
    const { rooms, host } = fixture();
    let starts = 0;
    host.start = async () => {
      starts++;
      throw new Error("private host failure");
    };
    const results = await Promise.allSettled([rooms.enter(owner, link), rooms.enter(owner, link)]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    expect(starts).toBe(1);
  });

  test("a different request returned by the host never receives a participant", async () => {
    const { host, run, rooms } = fixture();
    let stopped = false;
    host.start = async () => ({ ...run, requestId: randomUUID(), close: async () => { stopped = true; } });
    await expect(rooms.enter(owner, link)).rejects.toThrow("not_found");
    await expect(rooms.enter(member, link)).rejects.toThrow("not_found");
    expect(stopped).toBe(false);
  });
});
