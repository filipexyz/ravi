import { describe, expect, it } from "bun:test";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeUserMessage } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { holdStartForRuntimeCredential } from "./session-launcher.js";

const SELECTION = { runtimeProvider: "claude" as const, model: "sonnet", agentId: "main" };
const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0TEST" };

function arm(record: Array<{ sessionName: string; userPrompt: boolean }>, notify = true) {
  return (input: { sessionName: string; userPrompt: boolean }) => {
    record.push({ sessionName: input.sessionName, userPrompt: input.userPrompt });
    return notify;
  };
}

function queued(prompt: RuntimeLaunchPrompt): RuntimeUserMessage {
  return createQueuedRuntimeUserMessage(prompt);
}

function contents(stash: Map<string, RuntimeUserMessage[]>, sessionName = "s1"): unknown[] {
  return (stash.get(sessionName) ?? []).map((message) => message.message.content);
}

describe("holdStartForRuntimeCredential", () => {
  it("keeps a new message whose start found the pool empty and arms the wait", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const prompt = { prompt: "continua", source: SOURCE };
    const hold = holdStartForRuntimeCredential(
      { sessionName: "s1", prompt, stashedMessages, holdForRuntimeCredential: arm(armed) },
      [queued(prompt)],
      SELECTION,
    );
    expect(hold).toEqual({ held: true, notify: true });
    expect(contents(stashedMessages)).toEqual(["continua"]);
    expect(armed).toEqual([{ sessionName: "s1", userPrompt: true }]);
  });

  it("keeps every message that arrived while the start was running, in order, after the ones already held", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>([
      ["s1", [queued({ prompt: "older", source: SOURCE })]],
    ]);
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const first = { prompt: "first", source: SOURCE };
    const hold = holdStartForRuntimeCredential(
      { sessionName: "s1", prompt: first, stashedMessages, holdForRuntimeCredential: arm(armed) },
      [queued(first), queued({ prompt: "second", source: SOURCE }), queued({ prompt: "third", source: SOURCE })],
      SELECTION,
    );
    expect(hold.held).toBe(true);
    expect(contents(stashedMessages)).toEqual(["older", "first", "second", "third"]);
  });

  it("does not hold a rebuilt start's messages twice, and only says so again when someone sent something new", () => {
    const original = queued({ prompt: "first", source: SOURCE });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>([["s1", [original]]]);
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const rebuilt = { prompt: "rebuilt", source: SOURCE, _resumeStashedMessages: true };
    const quiet = holdStartForRuntimeCredential(
      { sessionName: "s1", prompt: rebuilt, stashedMessages, holdForRuntimeCredential: arm(armed, false) },
      [],
      SELECTION,
    );
    expect(quiet).toEqual({ held: true, notify: false });
    expect(stashedMessages.get("s1")).toHaveLength(1);

    holdStartForRuntimeCredential(
      { sessionName: "s1", prompt: rebuilt, stashedMessages, holdForRuntimeCredential: arm(armed) },
      [original, queued({ prompt: "arrived during start", source: SOURCE })],
      SELECTION,
    );
    expect(contents(stashedMessages)).toEqual(["first", "arrived during start"]);
    expect(armed).toEqual([
      { sessionName: "s1", userPrompt: false },
      { sessionName: "s1", userPrompt: true },
    ]);
  });

  it("never holds an automation turn for a later replay", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const armed: Array<{ sessionName: string; userPrompt: boolean }> = [];
    const prompt = { prompt: "cron run", source: SOURCE, _cron: true };
    const hold = holdStartForRuntimeCredential(
      { sessionName: "s1", prompt, stashedMessages, holdForRuntimeCredential: arm(armed) },
      [queued(prompt)],
      SELECTION,
    );
    expect(hold).toEqual({ held: false, notify: true });
    expect(stashedMessages.has("s1")).toBe(false);
    expect(armed).toEqual([]);
  });

  it("does nothing without a waiter (CLI and probe paths)", () => {
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const prompt = { prompt: "hi", source: SOURCE };
    const hold = holdStartForRuntimeCredential(
      { sessionName: "s1", prompt, stashedMessages },
      [queued(prompt)],
      SELECTION,
    );
    expect(hold).toEqual({ held: false, notify: true });
    expect(stashedMessages.has("s1")).toBe(false);
  });
});
