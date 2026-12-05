import { describe, expect, it } from "bun:test";
import {
  buildCurrentRuntimeLine,
  buildRuntimeOperationalContextContent,
  buildRuntimeOperationalContextStableContent,
} from "./runtime-operational-context.js";

describe("buildRuntimeOperationalContextContent", () => {
  it("keeps the operational context markdown compact and secret-safe", () => {
    const text = buildRuntimeOperationalContextContent({
      agentId: "dev",
      sessionName: "task-work",
      cwd: "/repo",
      runtimeContext: {
        contextId: "ctx_public",
        kind: "agent-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:main",
        sessionName: "task-work",
        source: { channel: "whatsapp", accountId: "main", chatId: "chat_123" },
        capabilities: [
          { permission: "use", objectType: "tool", objectId: "Bash" },
          { permission: "execute", objectType: "group", objectId: "tasks" },
        ],
      },
    });

    expect(text).toContain("agent: `dev`");
    expect(text).toContain("session: `task-work`");
    expect(text).toContain("context: `ctx_public` (agent-runtime)");
    expect(text).toContain("tool capabilities: 1");
    expect(text).toContain("command-group capabilities: 1");
    expect(text).toContain("ravi self permissions --json");
    expect(text).not.toContain("rctx_");
    expect(text).not.toContain("contextKey");
  });

  it("keeps one session's values out of the stable content and puts them on the per-turn line", () => {
    const base = { agentId: "dev", cwd: "/repo" };
    const caps = [{ permission: "use", objectType: "tool", objectId: "Bash" }];
    const one = {
      ...base,
      sessionName: "dev-t-1",
      ctx: { channelId: "slack", channelName: "Slack", isGroup: false },
      runtimeContext: {
        contextId: "ctx_one",
        kind: "turn-runtime",
        agentId: "dev",
        sessionKey: "k1",
        sessionName: "dev-t-1",
        source: null,
        capabilities: caps,
      },
    } as any;
    const two = {
      ...base,
      sessionName: "dev-t-2",
      ctx: { channelId: "whatsapp", channelName: "WhatsApp", isGroup: true, groupId: "g2" },
      runtimeContext: { ...one.runtimeContext, contextId: "ctx_two", sessionKey: "k2", sessionName: "dev-t-2" },
    } as any;

    // Byte for byte the same for two sessions of the same agent with the same capabilities.
    expect(buildRuntimeOperationalContextStableContent(one)).toBe(buildRuntimeOperationalContextStableContent(two));
    const stable = buildRuntimeOperationalContextStableContent(one);
    expect(stable).not.toContain("dev-t-1");
    expect(stable).not.toContain("ctx_one");
    expect(stable).not.toContain("Slack");
    expect(stable).toContain("agent: `dev`");
    expect(stable).toContain("`[runtime]` line");
    expect(stable).toContain("tool capabilities: 1");

    expect(buildCurrentRuntimeLine(one)).toBe(
      "[runtime] session: `dev-t-1` · source: `Slack` · context: `ctx_one` (turn-runtime)",
    );
    expect(buildCurrentRuntimeLine(two)).toContain("session: `dev-t-2`");
    expect(buildCurrentRuntimeLine(two)).toContain("`WhatsApp | groupId=g2`");
    // `ravi --help` keeps the whole block.
    expect(buildRuntimeOperationalContextContent(one)).toContain("- session: `dev-t-1`");
  });
});
