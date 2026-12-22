import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createContact } from "../../contacts.js";
import { PermissionSourceError } from "../../permissions/source/types.js";
import { dbCreateAgent, dbUpsertChat } from "../../router/router-db.js";
import { noopDecorators } from "../../test/noop-decorators.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { ContractError } from "../agent-contract.js";

afterAll(() => mock.restore());
mock.module("../decorators.js", () => noopDecorators);

let behaviour: "fail" | "empty" = "fail";
mock.module("../../permissions/source/local-default.js", () => ({
  getLocalPermissionSource: () => ({
    kind: "local",
    decide() {
      if (behaviour === "fail") {
        throw new PermissionSourceError(
          "AUTHORITY_UNAVAILABLE",
          "The local permission read failed (database is locked).",
          {
            cause: new Error("database is locked"),
          },
        );
      }
      throw new Error("not used");
    },
    status: () => ({ kind: "local", reads: 0, failures: 0, lastReadAt: null, lastFailure: null }),
  }),
  resetLocalPermissionSourceForTests: () => {},
}));

const { PermissionsCommands } = await import("./permissions.js");

describe("ravi permissions show when the source cannot read", () => {
  let stateDir: string | null = null;
  let log: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permissions-show-unavailable-test-");
    log = spyOn(console, "log").mockImplementation(() => {});
    dbCreateAgent({ id: "show-agent", cwd: "/tmp/show-agent" });
  });
  afterEach(async () => {
    log.mockRestore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("fails with AUTHORITY_UNAVAILABLE and the cause, never with an empty answer", () => {
    behaviour = "fail";
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363400000004001@g.us",
      chatType: "group",
      title: "Finance",
    });
    const ana = createContact({ phone: "5511900004001", name: "Ana", status: "allowed" });
    let caught: unknown;
    try {
      new PermissionsCommands().show(ana.id, chat.id, "show-agent", true);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContractError);
    expect((caught as ContractError).code).toBe("AUTHORITY_UNAVAILABLE");
    expect((caught as ContractError).message).toContain("database is locked");
  });
});
