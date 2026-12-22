import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import { getOrCreateSession, updateProviderSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { resolveRuntimeSessionContinuity } from "./runtime-session-continuity.js";

const PARENT_SESSION_KEY = "agent:test:whatsapp:group:runtime-continuity";
const THREAD_SESSION_KEY = `${PARENT_SESSION_KEY}:thread:child`;
const ALIAS_PARENT_SESSION_KEY = "ravi-hil";
const ALIAS_THREAD_SESSION_KEY = `${ALIAS_PARENT_SESSION_KEY}:thread:1713000000.000100`;

let stateDir: string | null = null;

function cleanupSessions() {
  const db = getDb();
  db.prepare("DELETE FROM sessions WHERE session_key IN (?, ?, ?, ?)").run(
    PARENT_SESSION_KEY,
    THREAD_SESSION_KEY,
    ALIAS_PARENT_SESSION_KEY,
    ALIAS_THREAD_SESSION_KEY,
  );
}

describe("runtime session continuity", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-session-continuity-");
    cleanupSessions();
  });

  afterEach(async () => {
    cleanupSessions();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("does not replace an existing child with its parent when child state cannot resume", () => {
    getOrCreateSession(PARENT_SESSION_KEY, "agent-a", "/tmp/agent-a");
    updateProviderSession(PARENT_SESSION_KEY, "codex", "parent-provider-session");

    const continuity = resolveRuntimeSessionContinuity({
      dbSessionKey: THREAD_SESSION_KEY,
      runtimeProviderId: "codex",
      supportsSessionFork: true,
      supportsSessionResume: true,
      storedProviderSessionId: "stale-child-provider-session",
      canResumeStoredSession: false,
      defaultRuntimeProviderId: "claude",
    });

    expect(continuity).toEqual({});
  });

  it("does not fork a parent when the child has durable history but lost provider state", () => {
    getOrCreateSession(PARENT_SESSION_KEY, "agent-a", "/tmp/agent-a");
    updateProviderSession(PARENT_SESSION_KEY, "codex", "parent-provider-session");
    expect(
      resolveRuntimeSessionContinuity({
        dbSessionKey: THREAD_SESSION_KEY,
        runtimeProviderId: "codex",
        supportsSessionFork: true,
        supportsSessionResume: true,
        canResumeStoredSession: false,
        defaultRuntimeProviderId: "codex",
        hasSessionHistory: true,
      }),
    ).toEqual({});
  });

  it("does not bypass parent credential, skill or cwd compatibility for a new child", () => {
    getOrCreateSession(PARENT_SESSION_KEY, "agent-a", "/tmp/agent-a");
    updateProviderSession(PARENT_SESSION_KEY, "codex", "parent-provider-session");
    expect(
      resolveRuntimeSessionContinuity({
        dbSessionKey: THREAD_SESSION_KEY,
        runtimeProviderId: "codex",
        supportsSessionFork: true,
        supportsSessionResume: true,
        canResumeStoredSession: false,
        defaultRuntimeProviderId: "codex",
        isParentSessionCompatible: () => false,
      }),
    ).toEqual({});
  });

  it("prefers resumable stored state over parent fork", () => {
    getOrCreateSession(PARENT_SESSION_KEY, "agent-a", "/tmp/agent-a");
    updateProviderSession(PARENT_SESSION_KEY, "codex", "parent-provider-session");

    const continuity = resolveRuntimeSessionContinuity({
      dbSessionKey: THREAD_SESSION_KEY,
      runtimeProviderId: "codex",
      supportsSessionFork: true,
      supportsSessionResume: true,
      storedProviderSessionId: "child-provider-session",
      canResumeStoredSession: true,
      defaultRuntimeProviderId: "claude",
    });

    expect(continuity).toEqual({
      resumeProviderSessionId: "child-provider-session",
    });
  });

  it("a child whose turns stored no thread of its own never resumes the parent's thread without forking it", () => {
    // A Codex turn held below the agent in a forked child reports no thread, so the host stores none for the child:
    // the next stream either forks the parent again or starts fresh, never resumes the parent's thread as the child's.
    getOrCreateSession(PARENT_SESSION_KEY, "agent-a", "/tmp/agent-a");
    updateProviderSession(PARENT_SESSION_KEY, "codex", "parent-provider-session");
    for (const hasSessionHistory of [false, true]) {
      const continuity = resolveRuntimeSessionContinuity({
        dbSessionKey: THREAD_SESSION_KEY,
        runtimeProviderId: "codex",
        supportsSessionFork: true,
        supportsSessionResume: true,
        storedProviderSessionId: undefined,
        canResumeStoredSession: false,
        defaultRuntimeProviderId: "codex",
        hasSessionHistory,
      });
      expect(continuity).toEqual(
        hasSessionHistory
          ? {}
          : {
              forkFromProviderSessionId: "parent-provider-session",
              resumeProviderSessionId: "parent-provider-session",
            },
      );
    }
  });

  it("forks from a forced route parent session key", () => {
    getOrCreateSession(ALIAS_PARENT_SESSION_KEY, "ravi-hil", "/tmp/ravi-hil", { name: "ravi-hil" });
    updateProviderSession(ALIAS_PARENT_SESSION_KEY, "codex", "parent-provider-session");

    const continuity = resolveRuntimeSessionContinuity({
      dbSessionKey: ALIAS_THREAD_SESSION_KEY,
      runtimeProviderId: "codex",
      supportsSessionFork: true,
      supportsSessionResume: true,
      storedProviderSessionId: undefined,
      canResumeStoredSession: false,
      defaultRuntimeProviderId: "codex",
    });

    expect(continuity).toEqual({
      forkFromProviderSessionId: "parent-provider-session",
      resumeProviderSessionId: "parent-provider-session",
    });
  });

  it("never forks a trigger's own session into a thread opened from it", () => {
    // What the owner's turns read stays in the own session: a chat thread
    // routed to it gets a session that starts on its own.
    const own = "agent:agent-a:trigger:ab12cd34:own";
    getOrCreateSession(own, "agent-a", "/tmp/agent-a", undefined, { triggerRunner: true });
    updateProviderSession(own, "codex", "own-provider-session");
    const fork = (dbSessionKey: string) =>
      resolveRuntimeSessionContinuity({
        dbSessionKey,
        runtimeProviderId: "codex",
        supportsSessionFork: true,
        supportsSessionResume: true,
        canResumeStoredSession: false,
        defaultRuntimeProviderId: "codex",
      });

    expect(fork(`${own}:thread:1713000000.000100`)).toEqual({});

    // The plain session of a trigger nobody owns forks as any session does.
    const plain = "agent:agent-a:trigger:ab12cd34";
    getOrCreateSession(plain, "agent-a", "/tmp/agent-a", undefined, { triggerRunner: true });
    updateProviderSession(plain, "codex", "plain-provider-session");
    expect(fork(`${plain}:thread:1713000000.000100`)).toEqual({
      forkFromProviderSessionId: "plain-provider-session",
      resumeProviderSessionId: "plain-provider-session",
    });
  });
});
