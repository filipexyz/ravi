import "reflect-metadata";
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dbListContexts } from "../router/router-db.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { turnConsoleControlOn, type ActivationLink } from "./activation.js";
import { ControlEndedError, ControlSupersededError } from "./console-link.js";
import {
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
  async state() {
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
  expect(outcome).toEqual({ ok: false, reason: "superseded" });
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
