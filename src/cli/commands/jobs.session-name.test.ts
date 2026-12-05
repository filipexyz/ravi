import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeSessionStore, getOrCreateSession, renameSessionName } from "../../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext } from "../context.js";
import { resolveSessionName } from "./jobs.js";

let stateDir: string | null = null;

describe("the session name a job is written under", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-jobs-session-name-");
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const key = "agent:main:dm:910001";

  it("follows a rename of the session since the turn's context was issued", () => {
    getOrCreateSession(key, "main", "/tmp/main", { name: "before-rename" });
    renameSessionName(key, "after-rename");
    runWithContext({ sessionKey: key, sessionName: "before-rename" }, () => {
      // The context still carries the old name: the job goes under the current one.
      expect(resolveSessionName()).toBe("after-rename");
      // The stale name passed explicitly for the same session is the current one too.
      expect(resolveSessionName("before-rename")).toBe("after-rename");
    });
  });

  it("keeps an explicit name that is not the context's own, and falls back to the context without a session", () => {
    getOrCreateSession(key, "main", "/tmp/main", { name: "owner" });
    runWithContext({ sessionKey: key, sessionName: "owner" }, () => {
      expect(resolveSessionName("another-session")).toBe("another-session");
      expect(resolveSessionName()).toBe("owner");
    });
    // The session store has no such session: what the context says stands.
    runWithContext({ sessionKey: "agent:main:gone", sessionName: "gone-name" }, () => {
      expect(resolveSessionName()).toBe("gone-name");
    });
    expect(resolveSessionName("explicit-only")).toBe("explicit-only");
  });
});
