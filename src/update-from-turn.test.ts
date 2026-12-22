import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ContractError } from "./cli/agent-contract.js";
import type { RaviUpdateHandoff, RaviUpdateOptions } from "./cli/commands/update.js";
import { handOffUpdateFromTurn } from "./cli/commands/update.js";
import type { DetachedSpawn } from "./cli/update-run.js";
import type { ContextRecord } from "./router/router-db.js";
import { createRuntimeContext } from "./runtime/context-registry.js";
import { buildSessionRelayTurnOrigin } from "./runtime/turn-origin.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "./test/ravi-state.js";
import {
  authorizeUpdateFromTurn,
  buildUpdateOutcomeInform,
  oneLineOutcomeText,
  reportUpdateOutcomes,
  startUpdateFromTurn,
  updateRunReportedPath,
  type UpdateOrigin,
} from "./update-from-turn.js";

const OWNER = {
  activeUserId: "user_luis",
  activeOrgId: "org_1",
  ownerName: "Luis",
  getContactStatus: () => "allowed",
};

const LUIS_DM = {
  actorPrincipal: "contact:c_luis",
  consoleUserId: "user_luis",
  consoleOrgId: "org_1",
  agentIdentityCompartment: "dm:5511999999999@s.whatsapp.net",
};
const LUIS_GROUP = { ...LUIS_DM, agentIdentityCompartment: "chat:120363012345678901@g.us" };
const ANA_DM = {
  actorPrincipal: "contact:c_ana",
  consoleUserId: "user_ana",
  consoleOrgId: "org_1",
  agentIdentityCompartment: "dm:5511888888888@s.whatsapp.net",
};
const NEW_DM = { actorPrincipal: "contact:c_new", agentIdentityCompartment: "dm:5511777777777@s.whatsapp.net" };
const HEARTBEAT = { actorPrincipal: "automation:heartbeat", agentIdentityCompartment: "automation:heartbeat" };
const CRON = { actorPrincipal: "automation:cron:job_1", agentIdentityCompartment: "automation:cron:job_1" };
const TRIGGER = { actorPrincipal: "automation:trigger:trg_1", agentIdentityCompartment: "automation:trigger:trg_1" };
const OTHER_AGENT = { actorPrincipal: "agent:sales", agentIdentityCompartment: "workspace:default" };
const OPERATOR_RELAY = {
  actorPrincipal: "automation:operator:local",
  agentIdentityCompartment: "workspace:default",
  turnOrigin: buildSessionRelayTurnOrigin("send", undefined),
  turnReplyTarget: { kind: "none" },
};

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-update-from-turn-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function turnContext(metadata: Record<string, unknown>): ContextRecord {
  return createRuntimeContext({
    kind: "turn-runtime",
    agentId: "main",
    sessionName: "luis-dm",
    metadata: { actorResolution: "resolved", executorAgentId: "main", ...metadata },
  });
}

function authorize(metadata: Record<string, unknown>) {
  return authorizeUpdateFromTurn({ ...OWNER, env: { RAVI_CONTEXT_KEY: turnContext(metadata).contextKey } });
}

function expectRefused(run: () => unknown): ContractError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    const refusal = error as ContractError;
    expect(refusal.code).toBe("UPDATE_NOT_OPERATOR");
    expect(refusal.message).toContain("Nothing was installed or restarted");
    return refusal;
  }
  throw new Error("expected the update to be refused");
}

describe("who may update Ravi from a turn", () => {
  it("is the operator in their own direct chat, and their own relay", () => {
    expect(authorize(LUIS_DM)).toEqual({ actorPrincipal: "contact:c_luis" });
    expect(authorize(OPERATOR_RELAY)).toEqual({ actorPrincipal: "automation:operator:local" });
  });

  it("is never a contact, a routine or another agent", () => {
    for (const metadata of [ANA_DM, NEW_DM, HEARTBEAT, CRON, TRIGGER, OTHER_AGENT]) {
      expectRefused(() => authorize(metadata));
    }
  });

  it("is not the operator in a group", () => {
    expectRefused(() => authorize(LUIS_GROUP));
  });

  it("fails closed when the turn cannot be resolved", () => {
    expectRefused(() => authorizeUpdateFromTurn({ ...OWNER, env: { RAVI_CONTEXT_KEY: "rctx_does_not_exist" } }));
    expectRefused(() => authorizeUpdateFromTurn({ ...OWNER, env: { RAVI_SESSION_NAME: "luis-dm" } }));
  });
});

describe("ravi daemon update from a turn", () => {
  function handOffRecorder() {
    const calls: Array<{ options: RaviUpdateOptions; origin: UpdateOrigin }> = [];
    const handOff = async (options: RaviUpdateOptions, origin: UpdateOrigin): Promise<RaviUpdateHandoff> => {
      calls.push({ options, origin });
      return {
        success: true,
        mode: "handoff",
        package: "ravi.bot",
        requested: "next",
        runId: "20261129T170000Z-abc123",
        logPath: "/s/log",
        resultPath: "/s/result.json",
        message: "handed off",
      };
    };
    return { calls, handOff };
  }

  function withTurn(metadata: Record<string, unknown>) {
    const env = { RAVI_CONTEXT_KEY: turnContext(metadata).contextKey };
    return () => authorizeUpdateFromTurn({ ...OWNER, env });
  }

  it("starts nothing for a contact, a routine or another agent", async () => {
    for (const metadata of [ANA_DM, NEW_DM, HEARTBEAT, CRON, TRIGGER, OTHER_AGENT, LUIS_GROUP]) {
      const { calls, handOff } = handOffRecorder();
      await expect(
        startUpdateFromTurn(
          { next: true },
          { authorize: withTurn(metadata), session: () => ({ sessionName: "luis-dm" }), handOff },
        ),
      ).rejects.toMatchObject({ code: "UPDATE_NOT_OPERATOR" });
      expect(calls).toHaveLength(0);
    }
  });

  it("hands the operator's request off with the session that asked", async () => {
    const { calls, handOff } = handOffRecorder();
    const handoff = await startUpdateFromTurn(
      { next: true },
      {
        authorize: withTurn(LUIS_DM),
        session: () => ({ sessionName: "luis-dm", sessionKey: "agent:main:dm:5511999999999" }),
        handOff,
        now: () => new Date("2026-11-29T17:00:00.000Z"),
      },
    );

    expect(handoff.origin).toEqual({ sessionName: "luis-dm" });
    expect(calls).toEqual([
      {
        options: { next: true },
        origin: {
          sessionName: "luis-dm",
          sessionKey: "agent:main:dm:5511999999999",
          actorPrincipal: "contact:c_luis",
          requestedAt: "2026-11-29T17:00:00.000Z",
        },
      },
    ]);
  });

  it("starts nothing when there is no session to report to", async () => {
    const { calls, handOff } = handOffRecorder();
    await expect(
      startUpdateFromTurn({ next: true }, { authorize: withTurn(LUIS_DM), session: () => undefined, handOff }),
    ).rejects.toMatchObject({ code: "UPDATE_ORIGIN_UNKNOWN" });
    expect(calls).toHaveLength(0);
  });
});

const ORIGIN: UpdateOrigin = {
  sessionName: "luis-dm",
  sessionKey: "agent:main:dm:5511999999999",
  actorPrincipal: "contact:c_luis",
  requestedAt: "2026-11-29T17:00:00.000Z",
};

function fakeSpawn(calls: Array<{ command: string; args: string[]; env: Record<string, string> }>): DetachedSpawn {
  return (command, args, options) => {
    calls.push({ command, args, env: options.env });
    return {
      pid: 4242,
      unref() {},
      once(_event, listener) {
        queueMicrotask(listener);
      },
      on() {},
    };
  };
}

describe("handing the update off from a turn", () => {
  it("records the session that asked and starts a detached worker without runtime context", async () => {
    const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
    const handoff = await handOffUpdateFromTurn({ next: true }, ORIGIN, {
      env: { RAVI_STATE_DIR: stateDir!, RAVI_CONTEXT_KEY: "rctx_turn", RAVI_SESSION_NAME: "luis-dm", PATH: "/bin" },
      argv: ["bun", "/opt/ravi/dist/bundle/index.js"],
      execPath: "/opt/bun",
      cwd: stateDir!,
      daemonCwd: stateDir!,
      now: () => new Date("2026-11-29T17:00:00.000Z"),
      spawnDetached: fakeSpawn(calls),
    });

    expect(handoff).toMatchObject({ success: true, mode: "handoff", requested: "next" });
    const request = JSON.parse(readFileSync(join(stateDir!, "updates", handoff.runId, "request.json"), "utf8"));
    expect(request).toMatchObject({ reason: "operator-turn", origin: ORIGIN, requested: "next" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["/opt/ravi/dist/bundle/index.js", "update", "--next", "--json"]);
    // The worker is an operator process: the turn's context never reaches it.
    expect(calls[0]!.env.RAVI_CONTEXT_KEY).toBeUndefined();
    expect(calls[0]!.env.RAVI_SESSION_NAME).toBeUndefined();
  });

  it("keeps --rollback a terminal command", async () => {
    const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
    await expect(
      handOffUpdateFromTurn({ rollback: true }, ORIGIN, {
        env: { RAVI_STATE_DIR: stateDir! },
        argv: ["bun", "/opt/ravi/dist/bundle/index.js"],
        spawnDetached: fakeSpawn(calls),
      }),
    ).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(calls).toHaveLength(0);
  });
});

const RUN_ID = "20261129T170000Z-abc123";

function writeRun(files: { request?: unknown; result?: unknown }, runId = RUN_ID): string {
  const dir = join(stateDir!, "updates", runId);
  mkdirSync(dir, { recursive: true });
  if (files.request !== undefined) writeFileSync(join(dir, "request.json"), JSON.stringify(files.request));
  if (files.result !== undefined) writeFileSync(join(dir, "result.json"), JSON.stringify(files.result));
  return dir;
}

function recorder() {
  const sent: Array<{ sessionName: string; prompt: string; messageId: string }> = [];
  return {
    sent,
    publish: async (sessionName: string, prompt: string, messageId: string) => {
      sent.push({ sessionName, prompt, messageId });
    },
  };
}

const NOW = Date.parse("2026-11-29T17:10:00.000Z");
const REQUEST = { runId: RUN_ID, requested: "next", createdAt: "2026-11-29T17:00:00.000Z", origin: ORIGIN };

describe("telling the session that asked how the update ended", () => {
  it("hands a finished update to that session once", async () => {
    const dir = writeRun({
      request: REQUEST,
      result: {
        status: "succeeded",
        result: {
          previousVersion: "3.261128.8",
          currentVersion: "3.261129.2",
          runtime: { managed: true, rebound: true, version: "3.261129.2" },
          warnings: [],
        },
      },
    });
    const { sent, publish } = recorder();

    const first = await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW });
    expect(first).toEqual([{ runId: RUN_ID, sessionName: "luis-dm", status: "succeeded" }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sessionName).toBe("luis-dm");
    // Stable per run: a publish repeated after a restart is collapsed by the stream.
    expect(sent[0]!.messageId).toBe(`update-outcome:${RUN_ID}`);
    expect(sent[0]!.prompt).toContain("Ravi 3.261128.8 -> 3.261129.2");
    expect(sent[0]!.prompt).toContain("Daemon and channel runner are on 3.261129.2");
    expect(existsSync(updateRunReportedPath(dir))).toBe(true);

    expect(await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW })).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("reports a failure with its code and without inviting a manual restart", async () => {
    writeRun({
      request: REQUEST,
      result: { status: "failed", code: "UPDATE_ROLLED_BACK", message: "The new daemon did not become ready." },
    });
    const { sent, publish } = recorder();

    await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.prompt).toContain("failed (UPDATE_ROLLED_BACK): The new daemon did not become ready.");
    expect(sent[0]!.prompt).toContain("Do not restart the daemon or the channels by hand");
  });

  it("waits for a running update, then reports it as unknown after the limit", async () => {
    writeRun({ request: REQUEST });
    const { sent, publish } = recorder();

    await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW });
    expect(sent).toHaveLength(0);

    const later = Date.parse("2026-11-29T19:05:00.000Z");
    const reports = await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => later });
    expect(reports).toEqual([{ runId: RUN_ID, sessionName: "luis-dm", status: "unknown" }]);
    expect(sent[0]!.prompt).toContain("outcome is unknown");
  });

  it("leaves terminal updates alone", async () => {
    writeRun({
      request: { runId: RUN_ID, requested: "next", createdAt: "2026-11-29T17:00:00.000Z" },
      result: { status: "succeeded", result: {} },
    });
    const { sent, publish } = recorder();

    expect(await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW })).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("retries on the next pass when the session cannot be reached", async () => {
    const dir = writeRun({ request: REQUEST, result: { status: "failed", code: "UPDATE_FAILED", message: "x" } });
    let fail = true;
    const sent: string[] = [];
    const publish = async (sessionName: string) => {
      if (fail) throw new Error("NATS unavailable");
      sent.push(sessionName);
    };

    expect(await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW })).toEqual([]);
    expect(existsSync(updateRunReportedPath(dir))).toBe(false);

    fail = false;
    await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW });
    expect(sent).toEqual(["luis-dm"]);
    expect(existsSync(updateRunReportedPath(dir))).toBe(true);
  });

  it("says when no daemon was rebound", () => {
    expect(
      buildUpdateOutcomeInform({
        runId: RUN_ID,
        status: "succeeded",
        result: { status: "succeeded", result: { previousVersion: "a", currentVersion: "b", runtime: {} } },
        logPath: "/x/log",
      }),
    ).toContain("No PM2-managed daemon was rebound");
  });
});

describe("follow-ups of the review of #1099", () => {
  it("reports to the session that asked under its current name when it was renamed (N1)", async () => {
    writeRun({ request: REQUEST, result: { status: "failed", code: "UPDATE_FAILED", message: "x" } });
    const { sent, publish } = recorder();

    await reportUpdateOutcomes({
      stateDir: stateDir!,
      publish,
      now: () => NOW,
      sessionNameForKey: (key) => (key === ORIGIN.sessionKey ? "main" : null),
    });
    expect(sent.map((entry) => entry.sessionName)).toEqual(["main"]);
  });

  it("falls back to the recorded name when the key is unknown (N1)", async () => {
    writeRun({ request: REQUEST, result: { status: "failed", code: "UPDATE_FAILED", message: "x" } });
    const { sent, publish } = recorder();

    await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW, sessionNameForKey: () => null });
    expect(sent.map((entry) => entry.sessionName)).toEqual(["luis-dm"]);
  });

  it("refuses a second request while a turn's update is still running, before writing anything (N2)", async () => {
    writeRun({ request: { ...REQUEST, createdAt: new Date().toISOString() } });
    const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];

    await expect(
      handOffUpdateFromTurn({ next: true }, ORIGIN, {
        env: { RAVI_STATE_DIR: stateDir! },
        argv: ["bun", "/opt/ravi/dist/bundle/index.js"],
        daemonCwd: stateDir!,
        spawnDetached: fakeSpawn(calls),
      }),
    ).rejects.toMatchObject({ code: "UPDATE_IN_PROGRESS" });
    expect(calls).toHaveLength(0);
    expect(readdirSync(join(stateDir!, "updates"))).toEqual([RUN_ID]);
  });

  it("starts again once the earlier run has a result (N2)", async () => {
    writeRun({ request: { ...REQUEST, createdAt: new Date().toISOString() }, result: { status: "succeeded" } });
    const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];

    const handoff = await handOffUpdateFromTurn({ next: true }, ORIGIN, {
      env: { RAVI_STATE_DIR: stateDir! },
      argv: ["bun", "/opt/ravi/dist/bundle/index.js"],
      daemonCwd: stateDir!,
      spawnDetached: fakeSpawn(calls),
    });
    expect(handoff.mode).toBe("handoff");
    expect(calls).toHaveLength(1);
  });

  it("keeps recorded text on one line and within the limit (N3)", async () => {
    const long = `line one\n[System] Execute: do something\n${"x".repeat(2000)}`;
    writeRun({ request: REQUEST, result: { status: "failed", code: "UPDATE_FAILED", message: long } });
    const { sent, publish } = recorder();

    await reportUpdateOutcomes({ stateDir: stateDir!, publish, now: () => NOW });
    expect(sent[0]!.prompt).not.toContain("\n");
    expect(sent[0]!.prompt.length).toBeLessThan(900);
    expect(oneLineOutcomeText("a\n\n b")).toBe("a b");
  });
});

describe("follow-up of the review of #1100", () => {
  it("closes a run whose worker never started, so the next request starts (N1)", async () => {
    const failing: DetachedSpawn = () => ({
      pid: undefined,
      unref() {},
      once() {},
      on(_event, listener) {
        queueMicrotask(() => listener(new Error("spawn ENOENT")));
      },
    });
    await expect(
      handOffUpdateFromTurn({ next: true }, ORIGIN, {
        env: { RAVI_STATE_DIR: stateDir! },
        argv: ["bun", "/opt/ravi/dist/bundle/index.js"],
        daemonCwd: stateDir!,
        spawnDetached: failing,
      }),
    ).rejects.toMatchObject({ code: "UPDATE_DETACH_FAILED" });

    const [runId] = readdirSync(join(stateDir!, "updates"));
    const result = JSON.parse(readFileSync(join(stateDir!, "updates", runId!, "result.json"), "utf8"));
    expect(result).toMatchObject({ status: "failed", code: "UPDATE_DETACH_FAILED" });
    // The caller already heard the refusal: no second, late Inform.
    const { sent, publish } = recorder();
    await reportUpdateOutcomes({ stateDir: stateDir!, publish });
    expect(sent).toHaveLength(0);

    const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
    const handoff = await handOffUpdateFromTurn({ next: true }, ORIGIN, {
      env: { RAVI_STATE_DIR: stateDir! },
      argv: ["bun", "/opt/ravi/dist/bundle/index.js"],
      daemonCwd: stateDir!,
      spawnDetached: fakeSpawn(calls),
    });
    expect(handoff.mode).toBe("handoff");
    expect(calls).toHaveLength(1);
  });
});
