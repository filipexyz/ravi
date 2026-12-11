import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeSessionStore } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { listWatchConnectors, resolveEventTypes } from "./connectors.js";
import { capabilityBlocker, removeWatch } from "./operations.js";
import { listWatchedRepositories, updateWatchStatus, upsertWatch } from "./watch-db.js";

describe("watch operations", () => {
  it("blocks Console-reported unsupported event types before create", () => {
    const blocker = capabilityBlocker(
      {
        provider: "github",
        supportedEventTypes: ["watch.github.push.branch"],
        unsupportedEventTypes: ["watch.github.release.published"],
      },
      ["release.published"],
    );

    expect(blocker?.code).toBe("WATCH_UNSUPPORTED_EVENT");
    expect(blocker?.message).toContain("release.published");
    expect(blocker?.details).toMatchObject({
      requestedEventTypes: ["release.published"],
      unsupportedEventTypes: ["watch.github.release.published"],
    });
  });

  it("marks GitHub catalog support as current Console subset vs roadmap", () => {
    const github = listWatchConnectors("github")[0];
    expect(github?.defaultEventTypes).toEqual(["push.default_branch"]);
    expect(resolveEventTypes("github", undefined)).toEqual(["push.default_branch"]);

    const push = github?.eventTypes.find((eventType) => eventType.eventType === "push.default_branch");
    const release = github?.eventTypes.find((eventType) => eventType.eventType === "release.published");
    expect(push?.consoleSupport).toBe("supported");
    expect(release?.consoleSupport).toBe("roadmap");

    // O placement local agora tem um poller de verdade (local-runner). A matriz
    // tem que refletir o que a derivação emite, senão volta a mentir — só que ao
    // contrário: dizendo que não funciona algo que funciona.
    const opened = github?.eventTypes.find((eventType) => eventType.eventType === "pull_request.opened");
    const failedRun = github?.eventTypes.find((eventType) => eventType.eventType === "workflow_run.failed");
    const starred = github?.eventTypes.find((eventType) => eventType.eventType === "star.created");
    expect(opened?.localSupport).toBe("supported");
    expect(failedRun?.localSupport).toBe("supported");
    expect(starred?.localSupport).toBe("roadmap");
    expect(push?.localSupport).toBe("roadmap");
  });
});

describe("the repositories a provider ever watched here", () => {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-watched-repositories-");
  });
  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("are every row of that provider, active, disabled or removed, lower case and with no page", async () => {
    const watch = (resourceRef: string, provider = "github") =>
      upsertWatch({ provider, placement: "local", resourceRef, eventTypes: [], eventSubjects: [] });
    const removed = watch("Owner/Removed");
    expect(await removeWatch(removed.id)).toBe(true);
    updateWatchStatus(watch("owner/paused").id, "disabled");
    for (let n = 0; n < 501; n++) watch(`owner/repo-${n}`);
    watch("page/1", "notion");
    const repos = listWatchedRepositories("github");
    expect(repos).toHaveLength(503);
    expect(repos).toEqual(expect.arrayContaining(["owner/removed", "owner/paused", "owner/repo-0", "owner/repo-500"]));
    expect(repos).not.toContain("page/1");
  });
});
