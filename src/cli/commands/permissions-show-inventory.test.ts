import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContact } from "../../contacts.js";
import { dbCreateAgent, dbUpsertChat } from "../../router/router-db.js";
import { noopDecorators } from "../../test/noop-decorators.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { ContractError } from "../agent-contract.js";

afterAll(() => mock.restore());
mock.module("../decorators.js", () => noopDecorators);

const { PermissionsCommands } = await import("./permissions.js");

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

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permissions-show-inventory-test-");
    log = spyOn(console, "log").mockImplementation(() => {});
    dbCreateAgent({ id: "show-agent", cwd: "/tmp/show-agent" });
  });
  afterEach(async () => {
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
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "x.ts"), "canWithCapabilities(a)\n");
      const payload = new PermissionsCommands().inventory(true, root, true);
      expect(payload.code?.scannedFiles).toBe(1);
      expect(payload.code?.families.find((f) => f.id === "capability-evaluation")?.lines).toBe(1);

      const empty = mkdtempSync(join(tmpdir(), "ravi-perm-inventory-empty-"));
      try {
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
