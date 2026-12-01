import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { configStore } from "../config-store.js";
import { nats } from "../nats.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import {
  createRuntimeCredential,
  recordRuntimeCredentialFailure,
  resetRuntimeCredentialHealth,
} from "./credential-store.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";

const crashRecoveryStub = { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator;
const SESSION_KEY = "agent:main:main";
const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0CREDWAIT" };

let stateDir: string | null = null;
let responses: Array<Record<string, unknown>>;
let runtimeEvents: Array<Record<string, unknown>>;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-credential-wait-dispatcher-");
  getOrCreateSession(SESSION_KEY, "main", stateDir, { name: "main" });
  configStore.refresh();
  const config = configStore.getConfig();
  spyOn(configStore, "getConfig").mockReturnValue({
    ...config,
    defaultAgent: "main",
    agents: { main: { id: "main", cwd: stateDir, provider: "claude", model: "sonnet" } },
  });
  responses = [];
  runtimeEvents = [];
  spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
    if (topic.endsWith(".response")) responses.push(data);
  });
});

afterEach(async () => {
  mock.restore();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function exhaustedClaudeCredential(): string {
  createRuntimeCredential({
    id: "rcred_wait_claude",
    label: "claude-oauth-internal-label",
    runtimeProvider: "claude",
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "CLAUDE_CODE_OAUTH_TOKEN",
        secretRef: "env:RAVI_TEST_WAIT_CLAUDE_TOKEN",
        sourceHint: "RAVI_TEST_WAIT_CLAUDE_TOKEN",
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  recordRuntimeCredentialFailure(
    "rcred_wait_claude",
    {
      kind: "quota_exhausted",
      confidence: "high",
      runtimeProvider: "claude",
      resetAt: Date.now() + 3 * 24 * 60 * 60_000,
      source: "sdk-error",
    },
    Date.now() - 2 * 60_000,
  );
  return "rcred_wait_claude";
}

describe("a session whose start finds the credential pool empty", () => {
  it("keeps the message, tells the chat once with the outage, and resumes by itself when a credential is usable (no restart)", async () => {
    const credentialId = exhaustedClaudeCredential();
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });

    await dispatcher.handlePromptImmediate("main", { prompt: "continua", source: SOURCE });

    // The chat learns the kind of outage and that the message waits, not the label.
    expect(responses).toHaveLength(1);
    const notice = String(responses[0]!.response);
    expect(notice).toContain("reached its usage limit");
    expect(notice).toContain("for 2 min");
    expect(notice).toContain("Your message is kept and will run as soon as a credential is available.");
    expect(notice).not.toContain("claude-oauth-internal-label");
    expect(runtimeEvents.find((event) => event.type === "turn.failed")).toMatchObject({ credentialHold: true });

    // The message is held and the session waits for the pool.
    expect(dispatcher.stashedMessages.get("main")?.map((message) => message.message.content)).toEqual([
      expect.stringContaining("continua"),
    ]);
    expect(dispatcher.credentialWaiter.has("main")).toBe(true);

    // Still empty: nothing starts.
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
    expect(start).not.toHaveBeenCalled();

    // A credential becomes usable (operator added one, or the window reset): the
    // waiter's own pool read sees it and the held message starts again.
    resetRuntimeCredentialHealth(credentialId);
    expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
    expect(start).toHaveBeenCalledTimes(1);
    const [sessionName, resumePrompt] = start.mock.calls[0]!;
    expect(sessionName).toBe("main");
    expect(resumePrompt._resumeStashedMessages).toBe(true);
    expect(resumePrompt.prompt).toContain("continua");
    dispatcher.stopPoolReclaimer();
  });
});
