import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "./router-db.js";
import {
  clearProviderSession,
  clearProviderSessionForConfigChange,
  clearProviderSessionIfRuntimeConfigOwned,
  restoreSessionRuntimeConfigIfOwned,
  getOrCreateSession,
  getSession,
  rematerializeSessionRuntimeProviderQuietly,
  updateProviderSession,
  updateRuntimeProviderState,
  updateSessionEffortOverride,
  updateSessionModelOverride,
  updateSessionRuntimeProviderOverride,
  updateSessionThinkingLevel,
} from "./sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";

const TEST_SESSION_KEYS = ["test:runtime-provider:a", "test:runtime-provider:b", "test:runtime-provider:c"];
let stateDir: string | null = null;

function cleanupSessions() {
  const db = getDb();
  for (const key of TEST_SESSION_KEYS) {
    db.prepare("DELETE FROM sessions WHERE session_key = ?").run(key);
  }
}

describe("Session provider state", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-session-provider-state-");
    cleanupSessions();
  });

  afterEach(async () => {
    cleanupSessions();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("restoring a pin across providers is configuration too: the provider-session clears keep updated_at", () => {
    // Review N1 of #1106: `sessions set-provider <s> <p> --model <m>` (the restore recipe that
    // `agents set` prints) dropped the stored provider session with a bump to updated_at.
    const key = TEST_SESSION_KEYS[2]!;
    getOrCreateSession(key, "agent-a", "/tmp/agent-a");
    updateProviderSession(key, "codex", "resp_restore", { runtimeSessionParams: { sessionId: "resp_restore" } });
    const pin = () => getDb().prepare("UPDATE sessions SET updated_at = 1000 WHERE session_key = ?").run(key);
    pin();

    clearProviderSessionForConfigChange(key);
    expect(getSession(key)?.updatedAt).toBe(1000);
    expect(getSession(key)?.providerSessionId).toBeUndefined();

    updateProviderSession(key, "codex", "resp_owned", { runtimeSessionParams: { sessionId: "resp_owned" } });
    pin();
    const revision = getSession(key)?.runtimeProviderConfigRevision ?? 0;
    const empty = { runtimeProviderOverride: null, modelOverride: null, effortOverride: null, thinkingLevel: null };
    expect(clearProviderSessionIfRuntimeConfigOwned(key, revision, empty)).toBe(true);
    expect(getSession(key)?.updatedAt).toBe(1000);

    expect(
      restoreSessionRuntimeConfigIfOwned(key, revision, empty, { ...empty, runtimeProviderOverride: "claude" }),
    ).toBe(true);
    expect(getSession(key)?.updatedAt).toBe(1000);
    expect(getSession(key)?.runtimeProviderOverride).toBe("claude");
  });

  it("changing runtime overrides is configuration, not activity: updated_at stays", () => {
    // 30/11: restoring the provider/model of 50 open threads moved all of them to the top of
    // "recent sessions" and made them look reopened. updated_at also picks a chat's latest session.
    const key = TEST_SESSION_KEYS[0]!;
    getOrCreateSession(key, "agent-a", "/tmp/agent-a");
    getDb().prepare("UPDATE sessions SET updated_at = 1000 WHERE session_key = ?").run(key);
    updateProviderSession(key, "codex", "resp_quiet", { runtimeSessionParams: { sessionId: "resp_quiet" } });
    getDb().prepare("UPDATE sessions SET updated_at = 1000 WHERE session_key = ?").run(key);

    updateSessionRuntimeProviderOverride(key, "claude");
    updateSessionModelOverride(key, "opus");
    updateSessionEffortOverride(key, "high");
    updateSessionThinkingLevel(key, "verbose");
    rematerializeSessionRuntimeProviderQuietly(key, "claude", { clearStoredSession: true });

    const session = getSession(key);
    expect(session?.updatedAt).toBe(1000);
    expect(session?.runtimeProviderOverride).toBe("claude");
    expect(session?.modelOverride).toBe("opus");
    expect(session?.runtimeProvider).toBe("claude");
    expect(session?.providerSessionId).toBeUndefined();
  });

  it("rematerializes quietly without dropping the stored provider session when not asked to", () => {
    const key = TEST_SESSION_KEYS[1]!;
    getOrCreateSession(key, "agent-a", "/tmp/agent-a");
    updateProviderSession(key, "codex", "resp_keep", { runtimeSessionParams: { sessionId: "resp_keep" } });
    const revision = getSession(key)?.runtimeProviderConfigRevision ?? 0;

    rematerializeSessionRuntimeProviderQuietly(key, "codex", { clearStoredSession: false });

    const session = getSession(key);
    expect(session?.providerSessionId).toBe("resp_keep");
    expect(session?.runtimeProviderConfigRevision).toBe(revision + 1);
  });

  it("persists runtime provider alongside provider session id", () => {
    getOrCreateSession(TEST_SESSION_KEYS[0]!, "agent-a", "/tmp/agent-a");
    updateProviderSession(TEST_SESSION_KEYS[0]!, "codex", "resp_123", {
      runtimeSessionParams: { sessionId: "resp_123", cwd: "/tmp/agent-a" },
      runtimeSessionDisplayId: "resp_123",
    });

    const session = getSession(TEST_SESSION_KEYS[0]!);
    expect(session?.runtimeProvider).toBe("codex");
    expect(session?.runtimeSessionParams).toEqual({ sessionId: "resp_123", cwd: "/tmp/agent-a" });
    expect(session?.runtimeSessionDisplayId).toBe("resp_123");
    expect(session?.providerSessionId).toBe("resp_123");
  });

  it("persists runtime provider even before a provider session id exists", () => {
    getOrCreateSession(TEST_SESSION_KEYS[0]!, "agent-a", "/tmp/agent-a");
    updateRuntimeProviderState(TEST_SESSION_KEYS[0]!, "codex");

    const session = getSession(TEST_SESSION_KEYS[0]!);
    expect(session?.runtimeProvider).toBe("codex");
    expect(session?.providerSessionId).toBeUndefined();
  });

  it("does not clear an existing provider session id when only refreshing runtime provider metadata", () => {
    getOrCreateSession(TEST_SESSION_KEYS[0]!, "agent-a", "/tmp/agent-a");
    updateProviderSession(TEST_SESSION_KEYS[0]!, "codex", "resp_existing", {
      runtimeSessionParams: { sessionId: "resp_existing" },
      runtimeSessionDisplayId: "resp_existing",
    });

    updateRuntimeProviderState(TEST_SESSION_KEYS[0]!, "codex");

    const session = getSession(TEST_SESSION_KEYS[0]!);
    expect(session?.runtimeProvider).toBe("codex");
    expect(session?.runtimeSessionParams).toEqual({ sessionId: "resp_existing" });
    expect(session?.runtimeSessionDisplayId).toBe("resp_existing");
    expect(session?.providerSessionId).toBe("resp_existing");
  });

  it("clears provider session state explicitly", () => {
    getOrCreateSession(TEST_SESSION_KEYS[1]!, "agent-b", "/tmp/agent-b");
    updateProviderSession(TEST_SESSION_KEYS[1]!, "claude", "claude-session-1");

    clearProviderSession(TEST_SESSION_KEYS[1]!);

    const session = getSession(TEST_SESSION_KEYS[1]!);
    expect(session?.runtimeProvider).toBeUndefined();
    expect(session?.providerSessionId).toBeUndefined();
  });

  it("drops stale provider session state when the owning agent changes", () => {
    getOrCreateSession(TEST_SESSION_KEYS[2]!, "agent-a", "/tmp/agent-a");
    updateProviderSession(TEST_SESSION_KEYS[2]!, "claude", "claude-session-2");

    const moved = getOrCreateSession(TEST_SESSION_KEYS[2]!, "agent-b", "/tmp/agent-b");

    expect(moved.runtimeProvider).toBeUndefined();
    expect(moved.providerSessionId).toBeUndefined();
  });
});
