/**
 * A message that arrives in a thread opened with `create-thread --agent` is committed as the child's agent, not
 * the route's: without it, `getOrCreateSession` (which follows the agent it is given) would hand the child back to
 * the parent's agent and drop its provider session.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { commitMatchedRoute } from "./resolver.js";
import { getOrCreateSession, getSession, updateSdkSessionId } from "./sessions.js";
import { dbCreateAgent, getDb } from "./router-db.js";
import type { AgentConfig, MatchedRoute } from "./types.js";
import { runThreadMutation } from "../threads/schema-fence.js";

const main: AgentConfig = { id: "main", cwd: "/tmp/main", dmScope: "main" };
const parentKey = "agent:main:main";

/** The route's match for a message in a thread: the route's agent, the thread's session key. */
function matched(sessionKey: string): MatchedRoute {
  return { agentId: "main", agent: main, dmScope: "main", sessionKey };
}

function recordThreadRequest(childSessionKey: string, childAgentId: string | null): void {
  runThreadMutation(
    getDb(),
    `INSERT INTO slack_thread_lifecycle (request_id, source, status, parent_session_key, parent_session_name,
       account_id, instance_id, platform_chat_id, initial_prompt, child_session_key, child_agent_id, created_at, updated_at)
     VALUES (?, 'action', 'open', ?, 'main', 'ravi-slack', 'ravi-slack', 'D1', 'review', ?, ?, ?, ?)`,
    `req-${childSessionKey}`,
    parentKey,
    childSessionKey,
    childAgentId,
    Date.now(),
    Date.now(),
  );
}

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-resolver-thread-agent-");
  dbCreateAgent({ id: "reviewer", cwd: "/tmp/reviewer" });
  getOrCreateSession(parentKey, "main", "/tmp/main", { name: "main" });
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("commitMatchedRoute for a thread opened with --agent", () => {
  it("keeps the child's agent, directory and provider session when a message arrives in the thread", () => {
    const childKey = `${parentKey}:thread:1713000000.000300`;
    getOrCreateSession(childKey, "reviewer", "/tmp/reviewer", { name: "main-t-review" });
    updateSdkSessionId(childKey, "sdk-review-1");
    recordThreadRequest(childKey, "reviewer");

    const resolved = commitMatchedRoute(matched(childKey), { phone: "U1", threadId: "1713000000.000300" });

    expect(resolved.sessionKey).toBe(childKey);
    expect(resolved.agent.id).toBe("reviewer");
    expect(getSession(childKey)).toMatchObject({
      agentId: "reviewer",
      agentCwd: "/tmp/reviewer",
      sdkSessionId: "sdk-review-1",
    });
  });

  it("follows the route as before for a thread of the parent's own agent", () => {
    const childKey = `${parentKey}:thread:1713000000.000400`;
    getOrCreateSession(childKey, "main", "/tmp/main", { name: "main-t-own" });
    recordThreadRequest(childKey, null);

    const resolved = commitMatchedRoute(matched(childKey), { phone: "U1", threadId: "1713000000.000400" });

    expect(resolved.agent.id).toBe("main");
    expect(getSession(childKey)).toMatchObject({ agentId: "main", agentCwd: "/tmp/main" });
  });

  it("refuses with the cause when the chosen agent was removed, instead of moving the child to the route's agent", () => {
    const childKey = `${parentKey}:thread:1713000000.000500`;
    getOrCreateSession(childKey, "reviewer", "/tmp/reviewer", { name: "main-t-gone" });
    recordThreadRequest(childKey, "ghost");

    expect(() => commitMatchedRoute(matched(childKey), { phone: "U1", threadId: "1713000000.000500" })).toThrow(
      "The agent this thread runs as no longer exists: ghost",
    );
    expect(getSession(childKey)?.agentId).toBe("reviewer");
  });

  it("refuses a removed chosen agent even when the route's snapshot still names it", () => {
    const childKey = `${parentKey}:thread:1713000000.000600`;
    getOrCreateSession(childKey, "reviewer", "/tmp/reviewer", { name: "main-t-same" });
    recordThreadRequest(childKey, "reviewer");
    getDb().prepare("DELETE FROM agents WHERE id = ?").run("reviewer");
    // The route still matches with its cached `reviewer` config: the commit must not accept the thread as it.
    const routeAsReviewer: MatchedRoute = {
      agentId: "reviewer",
      agent: { id: "reviewer", cwd: "/tmp/reviewer", dmScope: "main" },
      dmScope: "main",
      sessionKey: childKey,
    };
    expect(() => commitMatchedRoute(routeAsReviewer, { phone: "U1", threadId: "1713000000.000600" })).toThrow(
      "The agent this thread runs as no longer exists: reviewer",
    );
  });
});
