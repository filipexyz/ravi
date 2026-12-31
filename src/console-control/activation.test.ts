import "reflect-metadata";
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dbListContexts } from "../router/router-db.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { turnConsoleControlOn, type ActivationLink } from "./activation.js";
import { ControlEndedError, ControlSupersededError } from "./console-link.js";
import {
  acquireConsoleControlOnLock,
  CONSOLE_CONTROL_KIND,
  consoleControlPath,
  issueConsoleControl,
  liveConsoleControl,
  loginBinding,
  prepareConsoleControl,
  publishConsoleControl,
  readConsoleControl,
  revokeConsoleControl,
  turnConsoleControlOff,
} from "./credential.js";
import { ConsoleGatewayRelay, type ConsoleRelayLink, type RelayCall } from "./relay.js";

// The Console decides the order of control generations; these cover the local side of that protocol (A7 of the design).

const login = (fields: Partial<CloudCredentials> = {}): CloudCredentials => ({
  version: 1,
  consoleUrl: "https://console.example.test",
  installationId: "inst-1",
  accessToken: "t",
  refreshToken: "r",
  accessTokenExpiresAt: null,
  scopes: [],
  organization: { id: "org-1" } as CloudCredentials["organization"],
  user: { id: "user-1" },
  loginId: "login-1",
  createdAt: "2026-12-30T00:00:00.000Z",
  updatedAt: "2026-12-30T00:00:00.000Z",
  ...fields,
});
const binding = loginBinding(login());
const liveContexts = () =>
  dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false }).map((c) => c.contextId);

/** Control roots still serving, as a second connection reads them from the registry file. */
function liveOnDisk(): string[] {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const { getRaviDbPath } = require("../router/router-db.js") as typeof import("../router/router-db.js");
  const db = new Database(getRaviDbPath(), { readonly: true });
  try {
    return db
      .query<{ context_id: string }, [string, number]>(
        "SELECT context_id FROM contexts WHERE kind = ? AND (revoked_at IS NULL OR revoked_at = 0) AND (expires_at IS NULL OR expires_at = 0 OR expires_at > ?)",
      )
      .all(CONSOLE_CONTROL_KIND, Date.now())
      .map((row) => row.context_id);
  } finally {
    db.close();
  }
}

/** A Console that keeps one generation per installation and answers like the real routes. */
class FakeConsole implements ActivationLink {
  generation = 0;
  controlId: string | null = null;
  active = false;
  offs: string[] = [];
  activations = 0;
  failActivate = 0;
  loseAnswer = 0;
  beforeActivate?: () => void;
  beforeState?: () => void;
  async state() {
    this.beforeState?.();
    return this.generation;
  }
  async activate(controlId: string, expected: number) {
    this.activations += 1;
    this.beforeActivate?.();
    if (this.failActivate > 0) {
      this.failActivate -= 1;
      throw Object.assign(new Error("offline"), { status: null, code: null });
    }
    if (this.generation === expected + 1 && this.controlId === controlId && this.active) return expected + 1;
    if (this.generation !== expected) throw new ControlSupersededError();
    this.generation = expected + 1;
    this.controlId = controlId;
    this.active = true;
    if (this.loseAnswer > 0) {
      this.loseAnswer -= 1;
      throw Object.assign(new Error("answer lost"), { status: null, code: null });
    }
    return this.generation;
  }
  async off(controlId: string, generation: number) {
    this.offs.push(`${controlId}@${generation}`);
    if (generation === this.generation && this.controlId === controlId && this.active) {
      this.active = false;
      this.controlId = null;
    }
  }
}

afterEach(() => {
  revokeConsoleControl();
});

test("on publishes the generation the Console activated; before that the prepared control is not live", async () => {
  const console = new FakeConsole();
  console.generation = 7;
  let seenWhileWaiting: unknown = "unset";
  console.beforeActivate = () => {
    seenWhileWaiting = readConsoleControl();
  };
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome.ok).toBe(true);
  // While the Console was being asked, the file was prepared but nothing was live.
  expect(seenWhileWaiting).toBeNull();
  const control = readConsoleControl();
  expect(control?.generation).toBe(8);
  expect(console.controlId).toBe(control!.contextId);
  expect(JSON.parse(readFileSync(consoleControlPath(), "utf8")).version).toBe(2);
});

test("a superseded activation leaves nothing live: no file, no root", async () => {
  const console = new FakeConsole();
  console.beforeActivate = () => {
    // Another `on` elsewhere won between the read and this activation.
    console.generation = 1;
    console.controlId = "ctx_other";
    console.active = true;
    console.beforeActivate = undefined;
  };
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome).toEqual({ ok: false, reason: "superseded", cleanupError: null });
  expect(existsSync(consoleControlPath())).toBe(false);
  expect(liveContexts()).toEqual([]);
  // Nothing was sent to end the winner.
  expect(console.offs).toEqual([]);
});

test("a lost answer is repeated once with the same request and the Console returns the same generation", async () => {
  const console = new FakeConsole();
  console.loseAnswer = 1;
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome.ok).toBe(true);
  expect(console.activations).toBe(2);
  expect(readConsoleControl()?.generation).toBe(1);
});

test("a Console that cannot be reached leaves nothing live, and the generation it may have activated is ended", async () => {
  const console = new FakeConsole();
  console.loseAnswer = 1;
  console.failActivate = 0;
  // Committed, then both answers lost.
  console.activate = (async (controlId: string, expected: number) => {
    console.activations += 1;
    if (console.generation === expected) {
      console.generation = expected + 1;
      console.controlId = controlId;
      console.active = true;
    }
    throw Object.assign(new Error("answer lost"), { status: null, code: null });
  }) as FakeConsole["activate"];
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome).toMatchObject({ ok: false, reason: "unreachable" });
  expect(existsSync(consoleControlPath())).toBe(false);
  expect(liveContexts()).toEqual([]);
  expect(console.active).toBe(false);
  expect(console.offs).toHaveLength(1);
});

test("off while on waits for the Console: on is not published and ends its own activation on the Console", async () => {
  const console = new FakeConsole();
  console.beforeActivate = () => {
    turnConsoleControlOff();
  };
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome).toMatchObject({ ok: false, reason: "replaced-locally", consoleNotified: true });
  expect(readConsoleControl()).toBeNull();
  expect(liveContexts()).toEqual([]);
  expect(console.active).toBe(false);
  expect(console.offs).toEqual([`${console.offs[0]!.split("@")[0]}@1`]);
});

test("off captures under its lock the generation it ended; a control published after it is never named", () => {
  const a = issueConsoleControl("terminal:test", binding, process.env, 3);
  const off = turnConsoleControlOff();
  expect(off.ended).toEqual({ contextId: a.contextId, generation: 3, binding });
  const b = issueConsoleControl("terminal:test", binding, process.env, 4);
  // The notice sent for the first off names a, never b.
  expect(off.ended?.contextId).not.toBe(b.contextId);
  expect(readConsoleControl()?.generation).toBe(4);
});

test("a prepared control is revoked by off, and its publish then refuses", () => {
  const prepared = prepareConsoleControl("terminal:test", binding);
  expect(turnConsoleControlOff().ended).toBeNull();
  expect(publishConsoleControl(prepared, 1)).toBeNull();
  expect(liveContexts()).toEqual([]);
});

test("a version 1 control file is inactive: the relay never asks the Console with it", async () => {
  const { writeFileSync } = await import("node:fs");
  const a = issueConsoleControl("terminal:test", binding, process.env, 2);
  const file = JSON.parse(readFileSync(consoleControlPath(), "utf8"));
  writeFileSync(consoleControlPath(), JSON.stringify({ ...file, version: 1, generation: undefined }));
  expect(readConsoleControl()).toBeNull();
  // `off` still revokes the root by kind, without reading the file.
  expect(revokeConsoleControl()).toEqual([a.contextId]);
});

test("a 410 stops only the generation observed: it ends here, nothing is told, and a newer local control stays", async () => {
  const a = issueConsoleControl("terminal:test", binding, process.env, 5);
  const asked: number[] = [];
  let newer: string | null = null;
  const link: ConsoleRelayLink = {
    next: async (_signal, _controlId, generation) => {
      asked.push(generation);
      throw new ControlEndedError();
    },
    answer: async () => {
      throw new Error("no answer may be sent");
    },
  };
  const relay = new ConsoleGatewayRelay(
    link,
    async () => new Response("{}"),
    () => undefined,
    () => liveConsoleControl(() => login()),
  );
  expect(await relay.step(new AbortController().signal)).toBe("cut");
  expect(asked).toEqual([5]);
  expect(readConsoleControl()).toBeNull();
  expect(liveContexts()).not.toContain(a.contextId);
  // The same 410 arriving after a newer control was published leaves the newer one alone.
  const b = issueConsoleControl("terminal:test", binding, process.env, 6);
  newer = b.contextId;
  const late = new ConsoleGatewayRelay(
    link,
    async () => new Response("{}"),
    () => undefined,
    () => ({ ...b, contextId: a.contextId, generation: 5 }),
  );
  expect(await late.step(new AbortController().signal)).toBe("cut");
  expect(readConsoleControl()?.contextId).toBe(newer);
});

test("a call of another generation is stale and never runs", async () => {
  const { staleRelayCall } = await import("./relay.js");
  const a = issueConsoleControl("terminal:test", binding, process.env, 9);
  const call: RelayCall = {
    id: "c1",
    controlId: a.contextId,
    generation: 8,
    createdAt: Date.now(),
    method: "POST",
    path: "/api/v1/sessions/list",
  };
  expect(staleRelayCall(call, a)?.status).toBe(409);
  expect(staleRelayCall({ ...call, generation: 9 }, a)).toBeNull();
});

test("B8 an off that lands while the Console answers the generation cancels this on before any activation", async () => {
  const console = new FakeConsole();
  console.generation = 7;
  // The owner's off lands after `on` prepared and while the Console is reading the generation.
  console.beforeState = () => {
    turnConsoleControlOff();
  };
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome).toEqual({ ok: false, reason: "replaced-locally", consoleNotified: null, cleanupError: null });
  // No compare-and-set was ever sent: the generation the Console holds is untouched.
  expect(console.activations).toBe(0);
  expect(console.generation).toBe(7);
  expect(readConsoleControl()).toBeNull();
  expect(liveContexts()).toEqual([]);
});

test("B8 a cancelled on never replaces a control published after the cancellation", async () => {
  const console = new FakeConsole();
  console.generation = 7;
  let newer: string | null = null;
  // Off lands, then a newer control is published on this host (as another `on` would leave it), all before A asks.
  console.beforeState = () => {
    console.beforeState = undefined;
    turnConsoleControlOff();
    newer = issueConsoleControl("terminal:other", binding, process.env, 8).contextId;
    console.generation = 8;
    console.controlId = newer;
    console.active = true;
  };
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome).toMatchObject({ ok: false, reason: "replaced-locally" });
  expect(console.activations).toBe(0);
  // The newer control is still the one on file and on the Console, and nothing ended it.
  expect(newer).not.toBeNull();
  expect(readConsoleControl()?.contextId).toBe(newer as unknown as string);
  expect(console).toMatchObject({ generation: 8, controlId: newer, active: true });
  expect(console.offs).toEqual([]);
});

test("B8 one on at a time: a second on while the first waits for the Console is refused, off stays free", async () => {
  const console = new FakeConsole();
  let second: unknown = "not run";
  let offRan = false;
  console.beforeState = () => {
    console.beforeState = undefined;
    try {
      acquireConsoleControlOnLock(process.env, 100).release();
      second = "acquired";
    } catch (error) {
      second = (error as Error).message;
    }
    turnConsoleControlOff();
    offRan = true;
  };
  await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(second).toContain("Another `ravi console control on` is running");
  expect(offRan).toBe(true);
  // Released after the run: the next on can take it.
  acquireConsoleControlOnLock().release();
});

test("B9 a publish that fails after the Console activated revokes the root, cleans up and ends that generation", async () => {
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const console = new FakeConsole();
  console.generation = 3;
  const blocker = `${consoleControlPath()}.${process.pid}.tmp`;
  // The Console commits the activation; then the local write of the publish step fails.
  console.beforeActivate = () => {
    mkdirSync(blocker, { recursive: true });
    writeFileSync(`${blocker}/x`, "x");
  };
  try {
    const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
    expect(outcome).toMatchObject({ ok: false, reason: "local-error", consoleNotified: true });
    expect((outcome as { cause: unknown }).cause).toBeInstanceOf(Error);
    // The key stops serving (as a second connection reads the registry), and nothing is left that reads as control.
    expect(liveContexts()).toEqual([]);
    expect(liveOnDisk()).toEqual([]);
    expect(existsSync(consoleControlPath())).toBe(false);
    expect(readConsoleControl()).toBeNull();
    // The exact generation activated is ended on the Console.
    expect(console.offs).toEqual([`${console.offs[0]!.split("@")[0]}@4`]);
    expect(console.active).toBe(false);
  } finally {
    rmSync(blocker, { recursive: true, force: true });
  }
});

test("B9 the root is revoked even when the prepared file no longer reads as this attempt's", async () => {
  const { writeFileSync } = await import("node:fs");
  const console = new FakeConsole();
  // After the Console activated, the prepared file is unreadable: publishing finds no attempt to publish, and the cleanup
  // cannot match the file. The root it issued still stops serving and the generation is still ended.
  console.beforeActivate = () => writeFileSync(consoleControlPath(), "not json\n");
  const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  expect(outcome).toMatchObject({ ok: false, reason: "replaced-locally", consoleNotified: true });
  expect(liveContexts()).toEqual([]);
  expect(liveOnDisk()).toEqual([]);
  expect(readConsoleControl()).toBeNull();
  expect(console.active).toBe(false);
});

test("a check before activating that cannot be read ends the prepared control and activates nothing", async () => {
  const credential = await import("./credential.js");
  const console = new FakeConsole();
  const busy = spyOn(credential, "preparedConsoleControlStands").mockImplementation(() => {
    throw new Error("Console control is being changed by another command; try again");
  });
  try {
    const outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
    expect(outcome).toMatchObject({ ok: false, reason: "local-error", consoleNotified: null, cleanupError: null });
    expect((outcome as { cause: unknown }).cause).toBeInstanceOf(Error);
  } finally {
    busy.mockRestore();
  }
  expect(console.activations).toBe(0);
  expect(liveContexts()).toEqual([]);
  expect(liveOnDisk()).toEqual([]);
  expect(existsSync(consoleControlPath())).toBe(false);
});

test("a prepared credential that could not be revoked is reported, so the operator can run off", async () => {
  const credential = await import("./credential.js");
  const console = new FakeConsole();
  console.beforeActivate = () => {
    throw new ControlSupersededError();
  };
  const failing = spyOn(credential, "abandonConsoleControl").mockImplementation(() => {
    throw new Error("registry write failed");
  });
  let outcome: Awaited<ReturnType<typeof turnConsoleControlOn>>;
  try {
    outcome = await turnConsoleControlOn({ issuedBy: "terminal:test", binding, link: console });
  } finally {
    failing.mockRestore();
  }
  expect(outcome).toMatchObject({ ok: false, reason: "superseded" });
  expect((outcome as { cleanupError: unknown }).cleanupError).toBeInstanceOf(Error);
  // What the failed cleanup left is what `off` revokes.
  expect(liveContexts().length).toBe(1);
  turnConsoleControlOff();
  expect(liveContexts()).toEqual([]);
});
