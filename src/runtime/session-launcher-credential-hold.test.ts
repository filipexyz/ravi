import { describe, expect, it } from "bun:test";
import type { RuntimeUserMessage } from "./host-session.js";
import { holdStartForRuntimeCredential } from "./session-launcher.js";

const SELECTION = { runtimeProvider: "claude" as const, model: "sonnet", agentId: "main" };
const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0TEST" };

function arm(record: Array<{ sessionName: string; userPrompt: boolean }>, notify = true) {
  return (input: { sessionName: string; userPrompt: boolean }) => {
    record.push({ sessionName: input.sessionName, userPrompt: input.userPrompt });
    return notify;
  };
}

describe("holdStartForRuntimeCredential", () => {
  it("keeps a new message whose start found the pool empty and arms the wait", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const hold = holdStartForRuntimeCredential(
      {
        sessionName: "s1",
        prompt: { prompt: "continua", source: SOURCE },
        stashedMessages,
        holdForRuntimeCredential: arm(armed),
      },
      SELECTION,
    );
    expect(hold).toEqual({ held: true, notify: true });
    expect(stashedMessages.get("s1")?.map((message) => message.message.content)).toEqual(["continua"]);
    expect(armed).toEqual([{ sessionName: "s1", userPrompt: true }]);
  });

  it("does not stash a start rebuilt from held messages again, and passes the waiter's notice decision", () => {
    const held = holdStartForRuntimeCredential(
      {
        sessionName: "s1",
        prompt: { prompt: "first", source: SOURCE },
        stashedMessages: new Map(),
        holdForRuntimeCredential: () => true,
      },
      SELECTION,
    );
    expect(held.held).toBe(true);

    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    holdStartForRuntimeCredential(
      {
        sessionName: "s1",
        prompt: { prompt: "first", source: SOURCE },
        stashedMessages,
        holdForRuntimeCredential: () => true,
      },
      SELECTION,
    );
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const hold = holdStartForRuntimeCredential(
      {
        sessionName: "s1",
        prompt: { prompt: "rebuilt", source: SOURCE, _resumeStashedMessages: true },
        stashedMessages,
        holdForRuntimeCredential: arm(armed, false),
      },
      SELECTION,
    );
    expect(hold).toEqual({ held: true, notify: false });
    expect(stashedMessages.get("s1")).toHaveLength(1);
    expect(armed).toEqual([{ sessionName: "s1", userPrompt: false }]);
  });

  it("never holds an automation turn for a later replay", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const hold = holdStartForRuntimeCredential(
      {
        sessionName: "s1",
        prompt: { prompt: "cron run", source: SOURCE, _cron: true },
        stashedMessages,
        holdForRuntimeCredential: arm(armed),
      },
      SELECTION,
    );
    expect(hold).toEqual({ held: false, notify: true });
    expect(stashedMessages.has("s1")).toBe(false);
    expect(armed).toEqual([]);
  });

  it("does nothing without a waiter (CLI and probe paths)", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const hold = holdStartForRuntimeCredential(
      { sessionName: "s1", prompt: { prompt: "hi", source: SOURCE }, stashedMessages },
      SELECTION,
    );
    expect(hold).toEqual({ held: false, notify: true });
    expect(stashedMessages.has("s1")).toBe(false);
  });
});
