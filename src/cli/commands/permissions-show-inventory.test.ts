import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContact } from "../../contacts.js";
import { runApprovedBreakGlassGrant } from "../../permissions/break-glass.js";
import { dbCreateAgent, dbUpsertChat } from "../../router/router-db.js";
import { noopDecorators } from "../../test/noop-decorators.js";
import {
  RAVI_RUNTIME_CONTEXT_ENV_KEYS,
  cleanupIsolatedRaviState,
  createIsolatedRaviState,
} from "../../test/ravi-state.js";
import { ContractError } from "../agent-contract.js";
import { getLocalPermissionSource } from "../../permissions/source/local-default.js";
import { TURN_PERMISSION_DECISION_EVENT } from "../../permissions/source/turn-decision-trace.js";
import { recordSessionEvent } from "../../session-trace/session-trace-db.js";
import { runWithContext } from "../context.js";

afterAll(() => mock.restore());
mock.module("../decorators.js", () => noopDecorators);

const { PermissionsCommands, printPermissionDiff } = await import("./permissions.js");

function contractError(fn: () => unknown): ContractError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ContractError) return error;
    throw error;
  }
  throw new Error("Expected a ContractError");
}

describe("ravi permissions show and inventory", () => {
  let stateDir: string | null = null;
  let log: ReturnType<typeof spyOn>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    // The operator terminal has no runtime context: a test must not inherit the one of whoever runs it.
    for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    stateDir = await createIsolatedRaviState("ravi-permissions-show-inventory-test-");
    log = spyOn(console, "log").mockImplementation(() => {});
    dbCreateAgent({ id: "show-agent", cwd: "/tmp/show-agent" });
  });
  afterEach(async () => {
    for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    log.mockRestore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function chat(platformChatId: string) {
    return dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId,
      chatType: "group",
      title: "Finance",
    });
  }

  it("show answers in one sentence and in JSON, for a person in a known chat with a known agent", () => {
    const finance = chat("120363400000003001@g.us");
    const ana = createContact({ phone: "5511900003001", name: "Ana", status: "allowed" });
    const payload = new PermissionsCommands().show(ana.id, finance.id, "show-agent", true);

    expect(payload.source).toBe("local");
    expect(payload.contactId).toBe(ana.id);
    expect(payload.chatId).toBe(finance.id);
    expect(payload.agentId).toBe("show-agent");
    expect(payload.sentence.startsWith("Ana in Finance")).toBe(true);
    expect(payload.sentence).toContain("with agent show-agent");
    expect(payload.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(log).toHaveBeenCalled();
  });

  it("show refuses, with a code and a next step, a missing chat, agent, unknown agent, contact or chat", () => {
    const finance = chat("120363400000003002@g.us");
    const ana = createContact({ phone: "5511900003002", name: "Ana", status: "allowed" });
    const commands = new PermissionsCommands();

    expect(contractError(() => commands.show(ana.id, undefined, "show-agent", true)).message).toContain("--chat");
    expect(contractError(() => commands.show(ana.id, finance.id, undefined, true)).code).toBe("AGENT_REQUIRED");
    expect(contractError(() => commands.show(ana.id, finance.id, "no-such-agent", true)).code).toBe("AGENT_NOT_FOUND");
    expect(contractError(() => commands.show("nobody-here", finance.id, "show-agent", true)).code).toBe(
      "CONTACT_NOT_FOUND",
    );
    expect(contractError(() => commands.show(ana.id, "chat_does_not_exist", "show-agent", true)).code).toBe(
      "CHAT_NOT_FOUND",
    );
  });

  it("show takes the contact id only: a phone or an identity ref does not confirm that a person exists", () => {
    const finance = chat("120363400000003010@g.us");
    const ana = createContact({ phone: "5511900003010", name: "Ana", status: "allowed" });
    const commands = new PermissionsCommands();
    expect(commands.show(ana.id, finance.id, "show-agent", true).contactId).toBe(ana.id);
    expect(contractError(() => commands.show("5511900003010", finance.id, "show-agent", true)).code).toBe(
      "CONTACT_NOT_FOUND",
    );
  });

  it("show says break-glass is HELD for the real installation owner", () => {
    const finance = chat("120363400000003011@g.us");
    const owner = runApprovedBreakGlassGrant("test: owner fixture", () =>
      createContact({ phone: "5511900003011", name: "Owner", status: "allowed", tags: ["permission-owner"] }),
    );
    const payload = new PermissionsCommands().show(owner.id, finance.id, "show-agent", true);
    expect(payload.breakGlass).toBe("held");
    expect(payload.sentence).toContain("break-glass: HELD");
  });

  it("inventory --code is for the operator terminal: an agent turn is refused with a code and a next step", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-perm-inventory-agent-"));
    try {
      mkdirSync(join(root, "src", "permissions", "source"), { recursive: true });
      const error = contractError(() =>
        runWithContext({ agentId: "show-agent" }, () => new PermissionsCommands().inventory(true, root, true)),
      );
      expect(error.code).toBe("CODE_INVENTORY_OPERATOR_ONLY");
      // The data counts stay open to whoever may read permissions.
      expect(
        runWithContext({ agentId: "show-agent" }, () => new PermissionsCommands().inventory(false, undefined, true))
          .code,
      ).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("diff --replay compares what recent person turns ran with against what the source decides now", () => {
    const finance = chat("120363400000003020@g.us");
    const ana = createContact({ phone: "5511900003020", name: "Ana", status: "allowed" });
    const commands = new PermissionsCommands();

    const empty = commands.diff(true, undefined, true);
    expect(empty).toMatchObject({
      days: 30,
      compared: 0,
      same: 0,
      truncated: false,
      recordingStartedAt: null,
      coveredDays: 0,
      windowCovered: false,
      missingDecision: [],
    });

    const hash = getLocalPermissionSource().decide({
      kind: "person-turn",
      agentId: "show-agent",
      contactId: ana.id,
      chatId: finance.id,
    }).hash;
    const record = (recordedHash: string, turnId: string) =>
      recordSessionEvent({
        sessionKey: "agent:show-agent:replay",
        sessionName: "replay",
        agentId: "show-agent",
        turnId,
        eventType: TURN_PERMISSION_DECISION_EVENT,
        eventGroup: "runtime",
        status: "ok",
        contactId: ana.id,
        canonicalChatId: finance.id,
        payloadJson: { hash: recordedHash, turnOrigin: "human" },
      });
    record(hash, "t1");
    expect(commands.diff(true, "7", true)).toMatchObject({ days: 7, compared: 1, same: 1, different: [] });

    record("0".repeat(64), "t2");
    const changed = commands.diff(true, undefined, true);
    expect(changed.different).toHaveLength(1);
    expect(changed.different[0]).toMatchObject({ contactId: ana.id, chatId: finance.id, currentHash: hash });
  });

  it('diff --replay prints "zero difference" only when the recording covers the window and nothing was cut', () => {
    const base = {
      days: 30,
      sinceMs: 0,
      compared: 3,
      same: 3,
      different: [],
      unavailable: [],
      missingDecision: [],
      recordingStartedAt: 1,
      excludedTaskSelf: 0,
      readyToMove: true,
      coveredDays: 30,
      windowCovered: true,
      truncated: false,
    };
    const printed = (report: typeof base) => {
      const lines: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
      });
      try {
        printPermissionDiff(report as never);
      } finally {
        spy.mockRestore();
      }
      return lines.join("\n");
    };
    expect(printed(base)).toContain("zero difference");
    const short = printed({ ...base, coveredDays: 2, windowCovered: false, readyToMove: false });
    expect(short).toContain("too short");
    expect(short).not.toContain("zero difference");
    const unreadable = printed({
      ...base,
      readyToMove: false,
      missingDecision: [
        {
          agentId: "a",
          contactId: "c",
          chatId: "x",
          turnId: "t1",
          startedAt: 1,
          reason: "request_unreadable",
        },
      ],
    } as never);
    expect(unreadable).toContain("origin is unknown");
    expect(unreadable).not.toContain("zero difference");
    // Task turns left out are said, with how many, and do not stop a clean report.
    const left = printed({ ...base, excludedTaskSelf: 3 });
    expect(left).toContain("3 turn(s) with a task barrier left out");
    expect(left).toContain("zero difference");
    // A window where nothing was compared is not "zero difference": it says so and is not ready.
    const nothing = printed({ ...base, compared: 0, same: 0, excludedTaskSelf: 3, readyToMove: false });
    expect(nothing).toContain("nothing compared (3 turn(s) left out by a task barrier)");
    expect(nothing).toContain("NOT met");
    expect(nothing).not.toContain("zero difference");
    const cut = printed({ ...base, truncated: true, readyToMove: false });
    expect(cut).toContain("truncated");
    expect(cut).not.toContain("zero difference");
  });

  it("diff refuses a call without --replay and a window outside 1 to 90 days, with a code and a next step", () => {
    const commands = new PermissionsCommands();
    expect(contractError(() => commands.diff(false, undefined, true)).code).toBe("USAGE_ERROR");
    for (const days of ["0", "91", "abc", "1.5"]) {
      expect(contractError(() => commands.diff(true, days, true)).code).toBe("USAGE_ERROR");
    }
  });

  it("inventory without --code returns the data counts and no code section", () => {
    createContact({ phone: "5511900003003", name: "Ana", status: "allowed" });
    const payload = new PermissionsCommands().inventory(false, undefined, true);
    expect(payload.code).toBeNull();
    expect(payload.data.contacts.byStatus.find((row) => row.status === "allowed")?.count).toBe(1);
    expect(payload.data.owners.withOwnerTag).toBe(0);
  });

  it("inventory --code scans the given source tree, and refuses a directory that has no src/", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-perm-inventory-cmd-"));
    try {
      mkdirSync(join(root, "src", "permissions", "source"), { recursive: true });
      writeFileSync(join(root, "src", "x.ts"), "canWithCapabilities(a)\n");
      const payload = new PermissionsCommands().inventory(true, root, true);
      expect(payload.code?.scannedFiles).toBe(1);
      expect(payload.code?.families.find((f) => f.id === "capability-evaluation")?.lines).toBe(1);

      const empty = mkdtempSync(join(tmpdir(), "ravi-perm-inventory-empty-"));
      try {
        mkdirSync(join(empty, "src"), { recursive: true });
        const error = contractError(() => new PermissionsCommands().inventory(true, empty, true));
        expect(error.code).toBe("SOURCE_TREE_REQUIRED");
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
