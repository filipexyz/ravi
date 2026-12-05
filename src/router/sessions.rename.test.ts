import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createContact, linkContactIdentity } from "../contacts.js";
import { dbFinishJob, dbListPendingJobIdsForSession, dbRegisterJob } from "../jobs/store.js";
import { dbCreateRoute, dbListRoutesBySessionName } from "./router-db.js";
import {
  getOrCreateSession,
  getSession,
  renameSessionName,
  resolveSession,
  updateSessionDisplayName,
} from "./sessions.js";

let stateDir: string | null = null;

describe("Session canonical rename", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-session-rename-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("keeps display-only changes out of canonical name and route references", () => {
    const session = getOrCreateSession("agent:main:dm:615153", "main", "/tmp/main", {
      name: "main-dm-615153",
    });
    dbCreateRoute({
      pattern: "5511*",
      accountId: "main",
      agent: "main",
      session: "main-dm-615153",
    });

    updateSessionDisplayName(session.sessionKey, "Luis DM");

    const after = getSession(session.sessionKey);
    expect(after?.name).toBe("main-dm-615153");
    expect(after?.displayName).toBe("Luis DM");
    expect(dbListRoutesBySessionName("main-dm-615153")).toHaveLength(1);
    expect(dbListRoutesBySessionName("Luis DM")).toHaveLength(0);
  });

  it("refuses a name that equals another session's key or is key-shaped", () => {
    const owner = getOrCreateSession("agent:main:dm:5511900000001", "main", "/tmp/main", { name: "owner-dm" });
    const renamer = getOrCreateSession("agent:crm:main", "crm", "/tmp/crm", { name: "crm" });

    expect(() => renameSessionName(renamer.sessionKey, owner.sessionKey)).toThrow("collides with a session key");
    expect(() => renameSessionName(renamer.sessionKey, "agent:main:cron:job-1")).toThrow("reserved for session keys");
    expect(resolveSession(owner.sessionKey)?.sessionKey).toBe(owner.sessionKey);
    expect(getSession(renamer.sessionKey)?.name).toBe("crm");
  });

  it("renames sessions.name and cascades active route session references", () => {
    const session = getOrCreateSession("agent:main:dm:615153", "main", "/tmp/main", {
      name: "main-dm-615153",
      displayName: "Luis DM",
    });
    dbCreateRoute({
      pattern: "615153",
      accountId: "main",
      agent: "main",
      session: "main-dm-615153",
    });

    const result = renameSessionName(session.sessionKey, "main-dm-luis");

    expect(result.changed).toBe(true);
    expect(result.oldName).toBe("main-dm-615153");
    expect(result.newName).toBe("main-dm-luis");
    expect(result.routeReferencesUpdated).toBe(1);
    expect(result.routePatternsUpdated).toEqual(["main:615153"]);
    expect(result.routePatternsSkipped).toEqual([]);
    expect(result.after.sessionKey).toBe("agent:main:dm:615153");
    expect(getSession(session.sessionKey)?.name).toBe("main-dm-luis");
    expect(getSession(session.sessionKey)?.displayName).toBe("Luis DM");
    expect(dbListRoutesBySessionName("main-dm-615153")).toHaveLength(0);
    expect(dbListRoutesBySessionName("main-dm-luis")).toHaveLength(1);
  });

  it("does not drag along routes whose session is another key (29/11 luis-dm)", () => {
    const shared = getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "luis-dm" });
    dbCreateRoute({
      pattern: "5511947879044",
      accountId: "main",
      agent: "main",
      dmScope: "per-peer",
      session: "luis-dm",
    });
    dbCreateRoute({
      pattern: "lid:178035101794451",
      accountId: "main",
      agent: "main",
      dmScope: "per-peer",
      session: "luis-dm",
    });

    const result = renameSessionName(shared.sessionKey, "main");

    expect(result.routeReferencesUpdated).toBe(0);
    expect(result.routePatternsUpdated).toEqual([]);
    expect(result.routePatternsSkipped).toEqual(["main:5511947879044", "main:lid:178035101794451"]);
    expect(dbListRoutesBySessionName("luis-dm")).toHaveLength(2);
    expect(dbListRoutesBySessionName("main")).toHaveLength(0);
  });

  it("moves the phone route and its lid: sibling together when they target the renamed per-peer session", () => {
    const contact = createContact({ phone: "5511947879044", name: "Luis" });
    linkContactIdentity(contact.id, { channel: "whatsapp", platformUserId: "lid:178035101794451", instanceId: "" });
    const dm = getOrCreateSession("agent:main:dm:5511947879044", "main", "/tmp/main", { name: "luis-dm" });
    for (const pattern of ["5511947879044", "lid:178035101794451"]) {
      dbCreateRoute({ pattern, accountId: "main", agent: "main", dmScope: "per-peer", session: "luis-dm" });
    }

    const result = renameSessionName(dm.sessionKey, "luis-dm-2");

    expect(result.routePatternsUpdated).toEqual(["main:5511947879044", "main:lid:178035101794451"]);
    expect(result.routePatternsSkipped).toEqual([]);
    expect(dbListRoutesBySessionName("luis-dm")).toHaveLength(0);
    expect(dbListRoutesBySessionName("luis-dm-2")).toHaveLength(2);
  });

  it("follows a dmScope main route that does resolve to the renamed main session", () => {
    const shared = getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "luis-dm" });
    dbCreateRoute({ pattern: "5511947879044", accountId: "main", agent: "main", dmScope: "main", session: "luis-dm" });

    const result = renameSessionName(shared.sessionKey, "main");

    expect(result.routePatternsUpdated).toEqual(["main:5511947879044"]);
    expect(dbListRoutesBySessionName("main")).toHaveLength(1);
  });

  it("rejects name collisions without changing either session", () => {
    const source = getOrCreateSession("agent:main:dm:615153", "main", "/tmp/main", {
      name: "main-dm-615153",
    });
    const other = getOrCreateSession("agent:main:main", "main", "/tmp/main", {
      name: "main",
    });

    expect(() => renameSessionName(source.sessionKey, "main")).toThrow("Session name already exists: main");
    expect(getSession(source.sessionKey)?.name).toBe("main-dm-615153");
    expect(getSession(other.sessionKey)?.name).toBe("main");
  });

  it("does not rewrite session_key during canonical rename", () => {
    const session = getOrCreateSession("agent:main:dm:615153", "main", "/tmp/main", {
      name: "main-dm-615153",
    });

    const result = renameSessionName(session.sessionKey, "main-dm-luis");

    expect(result.after.sessionKey).toBe(session.sessionKey);
    expect(getSession("agent:main:dm:615153")?.name).toBe("main-dm-luis");
  });

  it("moves the session's pending and running jobs with the name, and leaves finished jobs and other sessions' jobs alone", () => {
    const session = getOrCreateSession("agent:main:dm:700001", "main", "/tmp/main", { name: "job-owner" });
    getOrCreateSession("agent:main:dm:700002", "main", "/tmp/main", { name: "other-owner" });
    const register = (id: string, sessionName: string, finished = false) =>
      dbRegisterJob({
        id,
        sessionName,
        command: "sleep 1",
        logPath: `/tmp/${id}.log`,
        pid: 1,
        ...(finished ? { exit: { status: "succeeded" as const, exitCode: 0, signal: null } } : {}),
      });
    register("job_live", "job-owner");
    register("job_done", "job-owner", true);
    register("job_other", "other-owner");

    renameSessionName(session.sessionKey, "job-owner-renamed");

    expect(dbListPendingJobIdsForSession("job-owner-renamed")).toEqual(["job_live"]);
    expect(dbListPendingJobIdsForSession("job-owner")).toEqual([]);
    expect(dbListPendingJobIdsForSession("other-owner")).toEqual(["job_other"]);
    // The job that ended after the rename is no longer pending under the new name.
    dbFinishJob("job_live", { status: "succeeded", exitCode: 0, signal: null });
    expect(dbListPendingJobIdsForSession("job-owner-renamed")).toEqual([]);
  });
});
