import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { followFingerprint, requireFollowRuntime } from "../pr/follow-health.js";
import { LocalWatchRunner } from "../watch/local-runner.js";
import { inspectLocalWatchState, reconcileLocalWatchState } from "../watch/local-state.js";
import { getWatch, listWatches } from "../watch/watch-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  publishGhPr,
  publishedBodyHead,
  publishedHeadMismatches,
  verifyPublicationFollow,
  type GhPrPublication,
  type GhPublicationRequest,
} from "./gh-pr-publish.js";
import { GithubError } from "../pr/github.js";
import { registerInboundSlackThread, closeSlackThreadLifecycle } from "../channels/slack/thread-lifecycle-store.js";
import { deleteSession, getOrCreateSession } from "../router/sessions.js";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  ensureFollowWatchProducer,
  ensureRepoWatch,
  buildGhFollowTriggerInput,
  type GhWatchFollowDeps,
} from "./gh-watch.js";
import { evaluateFilter } from "../triggers/filter.js";
import { dbCreateTrigger, dbGetTrigger, dbListTriggers, dbUpdateTrigger } from "../triggers/triggers-db.js";
import type { Trigger } from "../triggers/types.js";
import type { WatchRecord } from "../watch/types.js";

const input: GhPrPublication = {
  repo: "o/r",
  head: "fix/publish",
  base: "dev",
  sha: "a".repeat(40),
  title: "Fix follow",
  body: "Reviewed change",
  context: {
    agentId: "main",
    accountId: "slack",
    sessionName: "publishing-thread",
    source: { channel: "slack", accountId: "slack", chatId: "C1", threadId: "1.2" },
  },
};

/** No real waiting: the re-reads are what the tests count. */
const instant = { sleep: async () => {} };
const STALE = "b".repeat(40);

let stateDir: string | null = null;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-gh-pr-publication-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const parentKey = "publishing-parent-key";
const childKey = `${parentKey}:thread:1.2`;
const parentSource = { channel: "slack", accountId: "slack", chatId: "C1" };

function fixture(options: { existing?: boolean; draft?: boolean; staleFollow?: boolean; noLifecycle?: boolean } = {}) {
  getOrCreateSession(parentKey, "main", "/tmp/publication-test", { name: "publishing-parent" });
  getOrCreateSession(childKey, "main", "/tmp/publication-test", { name: input.context.sessionName });
  if (!options.noLifecycle) {
    registerInboundSlackThread({
      parentSessionKey: parentKey,
      parentSessionName: "publishing-parent",
      childSessionKey: childKey,
      childSessionName: input.context.sessionName!,
      accountId: "slack",
      instanceId: "slack-instance",
      platformChatId: "C1",
      threadCanonicalChatId: "thread-chat",
      providerThreadId: "1.2",
    });
  }
  const calls: Array<{ endpoint: string; method: string; body?: Record<string, unknown> }> = [];
  let pr = options.existing ? makePr(options.draft) : undefined;
  const watches: WatchRecord[] = [];
  const triggers: Trigger[] = options.staleFollow
    ? [
        {
          id: "old-follow",
          ...buildGhFollowTriggerInput(input.repo, 9, { sessionName: "old-thread" }),
          topic: "ravi.watch.github.pull_request.*",
          filter: "old-filter",
          enabled: false,
        } as Trigger,
      ]
    : [];
  let refreshes = 0;
  const request: GhPublicationRequest = (endpoint, method, body) => {
    calls.push({ endpoint, method, body });
    if (endpoint.includes("/git/ref/"))
      return { ref: `refs/heads/${input.head}`, object: { type: "commit", sha: input.sha } };
    if (endpoint.includes("/pulls?")) return pr ? [structuredClone(pr)] : [];
    if (endpoint.endsWith("/pulls") && method === "POST") {
      pr = makePr(body?.draft === true);
      return structuredClone(pr);
    }
    if (endpoint === "graphql") {
      pr!.draft = false;
      return { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } };
    }
    if (endpoint.endsWith("/pulls/9")) return structuredClone(pr);
    throw new Error(`Unexpected request: ${method} ${endpoint}`);
  };
  const follow: GhWatchFollowDeps = {
    listWatches: () => ({ items: watches }) as never,
    createWatch: async (value) => {
      const watch = {
        ...value,
        id: `watch-${watches.length}`,
        createdAt: 1,
        status: "active",
        placement: value.placement ?? "console",
        eventTypes: value.eventTypes ?? [],
      } as WatchRecord;
      watches.push(watch);
      return { watch, createdRemote: false };
    },
    listTriggers: () => triggers,
    createTrigger: (value) => {
      const trigger = { ...value, id: "new-follow", enabled: true } as Trigger;
      triggers.push(trigger);
      return trigger;
    },
    updateTrigger: (id, patch) => {
      const trigger = triggers.find((value) => value.id === id);
      if (!trigger) return false;
      Object.assign(trigger, patch);
      return true;
    },
    emitTriggersRefresh: async () => {
      refreshes += 1;
    },
  };
  return {
    calls,
    watches,
    triggers,
    deps: {
      request,
      follow,
      verifyFollow: (value: GhPrPublication, result: import("./gh-watch.js").GhWatchFollowResult, number: number) =>
        verifyPublicationFollow(value, result, number, {
          watch: (id) => watches.find((watch) => watch.id === id) ?? null,
          trigger: (id) => triggers.find((trigger) => trigger.id === id) ?? null,
          runtime: async () => {},
        }),
    },
    refreshes: () => refreshes,
  };
}

function makePr(draft = false) {
  return {
    number: 9,
    node_id: "PR_9",
    html_url: "https://github.com/o/r/pull/9",
    state: "open",
    draft,
    head: { ref: input.head, sha: input.sha, repo: { full_name: input.repo } },
    base: { ref: input.base, repo: { full_name: input.repo } },
  };
}

function persistedFixture() {
  const f = fixture({ noLifecycle: true });
  const source = { ...parentSource, instanceId: "slack-instance", canonicalChatId: "canonical-root" };
  const publication = {
    ...input,
    context: { ...input.context, sessionName: "publishing-parent", source },
  };
  let runtimeProbes = 0;
  f.deps.follow.listTriggers = dbListTriggers;
  f.deps.follow.createTrigger = dbCreateTrigger;
  f.deps.follow.updateTrigger = dbUpdateTrigger;
  f.deps.verifyFollow = (value, result, number) =>
    verifyPublicationFollow(value, result, number, {
      watch: (id) => f.watches.find((watch) => watch.id === id) ?? null,
      trigger: dbGetTrigger,
      runtime: async () => {
        runtimeProbes += 1;
      },
    });
  return { ...f, publication, runtimeProbes: () => runtimeProbes };
}

describe("Git Data API publication boundary", () => {
  for (const diagnosed of [false, true]) {
    it(`refuses a paused CI producer and recovers the same follow (diagnosed=${diagnosed})`, async () => {
      const f = fixture({ existing: true });
      const root = stateDir!;
      const producer = await ensureRepoWatch(input.repo, { localOnly: true });
      const watch = getWatch(producer.ciWatchId!)!;
      const nested = join(root, "watch-local", "watch-local");
      mkdirSync(nested, { recursive: true });
      const path = join(nested, watch.id + ".json");
      const raw = JSON.stringify({ version: 1, pullRequests: {}, workflowRuns: {} });
      writeFileSync(path, raw);
      let reads = 0;
      let confirmed = 0;
      const events: string[] = [];
      const runner = new LocalWatchRunner({
        source: {
          readSnapshot: async () => {
            reads++;
            return {
              version: 1,
              pullRequests: {},
              workflowRuns: { "7": { id: 7, name: "ci", status: "completed", conclusion: "success" } },
            };
          },
          readDeparted: async () => ({}),
        },
        publish: async (subject) => {
          events.push(subject);
        },
      });
      const publish = () =>
        publishGhPr(input, {
          request: f.deps.request,
          follow: { emitTriggersRefresh: async () => {} },
          verifyFollow: (value, result, number) =>
            verifyPublicationFollow(value, result, number, {
              runtime: (trigger) =>
                requireFollowRuntime(
                  trigger,
                  async (id) => ({
                    running: true,
                    producerRunning: runner.isRunning(),
                    fingerprint: followFingerprint(dbGetTrigger(id!)!),
                  }),
                  0,
                ),
            }),
          afterFollow: () => {
            confirmed++;
          },
        });
      const blocked = async (code: string) => {
        await expect(publish()).rejects.toMatchObject({
          code: "PR_PUBLICATION_INCOMPLETE",
          message: expect.stringContaining("dist/bundle/watch-local-state.md"),
        });
        expect((await ensureFollowWatchProducer(input.repo)).ciWatchId).toBeNull();
        expect(listWatches({}).items).toMatchObject([{ id: watch.id, createdAt: watch.createdAt, status: "active" }]);
        expect(getWatch(watch.id)?.lastErrorCode).toBe(diagnosed ? code : null);
      };
      await runner.start();
      try {
        if (diagnosed) expect((await runner.tick()).errors).toBe(1);
        await blocked("WATCH_STATE_UNBOUND");
        const triggerId = dbListTriggers()[0]!.id;
        const plan = inspectLocalWatchState(watch, root);
        expect(plan.status).toBe("unbound");
        expect(reads).toBe(0);
        expect(confirmed).toBe(0);
        await runner.stop();
        reconcileLocalWatchState(watch, root, plan.sources, "nested");
        await runner.start();
        if (diagnosed) await blocked("WATCH_STATE_UNBOUND");
        expect((await runner.tick()).errors).toBe(0);
        expect(events).toEqual([
          "ravi.watch.github.workflow_run.succeeded",
          "ravi.watch.github.workflow_run.completed",
        ]);
        expect(await publish()).toMatchObject({
          ready: true,
          follow: { ciWatchId: watch.id, ciWatchReused: true, triggerId },
        });
        expect(confirmed).toBe(1);
        expect(readFileSync(path, "utf8")).toBe(raw);
        writeFileSync(path, raw + "\n");
        if (diagnosed) expect((await runner.tick()).errors).toBe(1);
        await blocked("WATCH_STATE_SOURCES_CHANGED");
        expect(confirmed).toBe(1);
        expect(reads).toBe(1);
        expect(dbListTriggers().map((t) => t.id)).toEqual([triggerId]);
        expect(f.calls.every((call) => call.method === "GET")).toBe(true);
      } finally {
        await runner.stop();
      }
    });
  }

  it("publishes and reconciles a channel context with instanceId/canonicalChatId through persisted trigger destinations", async () => {
    const f = persistedFixture();
    const first = await publishGhPr(f.publication, f.deps);
    const triggerId = first.follow.triggerId!;
    expect(first.ready).toBe(true);
    expect(dbGetTrigger(triggerId)?.replySource).toEqual(parentSource);
    const stored = getDb().query("SELECT reply_source FROM triggers WHERE id = ?").get(triggerId) as {
      reply_source: string;
    };
    expect(JSON.parse(stored.reply_source)).toEqual(parentSource);

    dbUpdateTrigger(triggerId, { replySource: { ...parentSource, chatId: "stale-chat" } });
    const reconciled = await publishGhPr(f.publication, f.deps);
    expect(reconciled).toMatchObject({
      ready: true,
      reused: true,
      number: first.number,
      follow: { triggerId, triggerReused: true, triggerRepaired: true },
    });
    expect(dbGetTrigger(triggerId)?.replySource).toEqual(parentSource);
    expect(dbListTriggers()).toHaveLength(1);
    expect(f.watches).toHaveLength(1);
    expect(f.calls.filter((call) => call.endpoint === "repos/o/r/pulls" && call.method === "POST")).toHaveLength(1);
    expect(f.runtimeProbes()).toBe(2);
  });

  it.each([
    { field: "channel", value: "whatsapp" },
    { field: "accountId", value: "another-account" },
    { field: "chatId", value: "another-chat" },
    { field: "threadId", value: "another-thread" },
    { field: "channel", value: "" },
    { field: "accountId", value: "" },
    { field: "chatId", value: "" },
  ])("rejects a persisted destination mismatch ($field=$value) before probing runtime", async ({ field, value }) => {
    const f = persistedFixture();
    const result = await publishGhPr(f.publication, f.deps);
    dbUpdateTrigger(result.follow.triggerId!, { replySource: { ...parentSource, [field]: value } });
    await expect(f.deps.verifyFollow(f.publication, result.follow, 9)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
    expect(f.runtimeProbes()).toBe(1);
  });

  it.each([
    { repo: "other/r", number: 9 },
    { repo: "o/r", number: 10 },
  ])("rejects a persisted filter for $repo#$number before probing runtime", async ({ repo, number }) => {
    const f = persistedFixture();
    const result = await publishGhPr(f.publication, f.deps);
    dbUpdateTrigger(result.follow.triggerId!, { filter: buildGhFollowTriggerInput(repo, number).filter });
    await expect(f.deps.verifyFollow(f.publication, result.follow, 9)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
    expect(f.runtimeProbes()).toBe(1);
  });

  it.each([
    { description: "missing source", source: undefined },
    { description: "empty required field", source: { ...parentSource, chatId: "" } },
  ])("rejects $description even when both destination projections would be absent", async ({ source }) => {
    const f = persistedFixture();
    const result = await publishGhPr(f.publication, f.deps);
    dbUpdateTrigger(result.follow.triggerId!, { replySource: { ...parentSource, chatId: "" } });
    const invalid = {
      ...f.publication,
      context: { ...f.publication.context, source },
    };
    await expect(f.deps.verifyFollow(invalid, result.follow, 9)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
    expect(f.runtimeProbes()).toBe(1);
  });

  it.each([
    { field: "status", value: "paused" },
    { field: "placement", value: "console" },
    { field: "provider", value: "other" },
    { field: "resourceRef", value: "other/r" },
    { field: "eventTypes", value: [] },
  ])("rejects an invalid CI watch $field before probing runtime", async ({ field, value }) => {
    const f = persistedFixture();
    const result = await publishGhPr(f.publication, f.deps);
    Object.assign(f.watches[0]!, { [field]: value });
    await expect(f.deps.verifyFollow(f.publication, result.follow, 9)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
    expect(f.runtimeProbes()).toBe(1);
  });

  it("rejects a disabled persisted trigger before probing runtime", async () => {
    const f = persistedFixture();
    const result = await publishGhPr(f.publication, f.deps);
    dbUpdateTrigger(result.follow.triggerId!, { enabled: false });
    await expect(f.deps.verifyFollow(f.publication, result.follow, 9)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
    expect(f.runtimeProbes()).toBe(1);
  });

  it("publishes ready and registers CI in the same registry without observing a gh shell command", async () => {
    const f = fixture();
    const result = await publishGhPr(input, f.deps);
    expect(result).toMatchObject({ ready: true, reused: false, sha: input.sha });
    expect(f.calls.find((call) => call.method === "POST")?.body?.draft).toBe(false);
    expect(f.triggers).toHaveLength(1);
    expect(f.watches).toHaveLength(1);
    expect(f.watches[0]!.placement).toBe("local");
    expect(f.triggers[0]).toMatchObject({
      name: "gh-follow:o/r#9",
      // The open thread that published owns the follow, in that thread; its close hands it to the parent.
      replySession: "publishing-thread",
      agentId: "main",
      replySource: { ...parentSource, threadId: "1.2" },
      topic: "ravi.watch.github.>",
      enabled: true,
    });
    expect(
      f.watches.some((watch) => watch.placement === "local" && watch.eventTypes.includes("workflow_run.completed")),
    ).toBe(true);
    expect(evaluateFilter(f.triggers[0]!.filter, { payload: { repository: "o/r", number: 9 } })).toBe(true);
    expect(evaluateFilter(f.triggers[0]!.filter, { payload: { repository: "other/r", number: 9 } })).toBe(false);
    expect(evaluateFilter(f.triggers[0]!.filter, { payload: { repository: "o/r", number: 10 } })).toBe(false);
    expect(f.refreshes()).toBe(1);
  });

  it("reconciles an existing orphan draft, and retry keeps exactly one PR and one follow", async () => {
    const f = fixture({ existing: true, draft: true });
    await publishGhPr(input, f.deps);
    await publishGhPr(input, f.deps);
    expect(f.calls.filter((call) => call.endpoint === "repos/o/r/pulls")).toHaveLength(0);
    expect(f.calls.filter((call) => call.endpoint === "graphql")).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
    expect(f.watches.filter((watch) => watch.placement === "local")).toHaveLength(1);
  });

  it("repairs a stale existing follow in place and restores its missing event producer", async () => {
    const f = fixture({ existing: true, staleFollow: true });
    const result = await publishGhPr(input, f.deps);
    expect(result.follow).toMatchObject({ triggerId: "old-follow", triggerReused: true, triggerRepaired: true });
    expect(f.triggers).toHaveLength(1);
    expect(f.triggers[0]).toMatchObject({
      enabled: true,
      replySession: "publishing-thread",
      replySource: { ...parentSource, threadId: "1.2" },
      topic: "ravi.watch.github.>",
    });
    expect(f.watches.some((watch) => watch.placement === "local")).toBe(true);
  });

  it.each([
    { cooldownMs: 30_000, debounceMs: 0 },
    { cooldownMs: 0, debounceMs: 2_000 },
  ])("refuses publication verification with stale persisted delivery policy %j", async (stalePolicy) => {
    const f = fixture();
    const result = await publishGhPr(input, f.deps);
    Object.assign(f.triggers[0]!, stalePolicy);
    await expect(f.deps.verifyFollow(input, result.follow, 9)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
  });

  it("accepts omitted debounce as disabled in the persisted follow", async () => {
    const f = fixture();
    const result = await publishGhPr(input, f.deps);
    delete f.triggers[0]!.debounceMs;
    await expect(f.deps.verifyFollow(input, result.follow, 9)).resolves.toBeUndefined();
  });

  it("reports follow failure and recovers the already created PR on rerun", async () => {
    const f = fixture();
    const create = f.deps.follow.createTrigger!;
    f.deps.follow.createTrigger = () => {
      throw new Error("DB unavailable");
    };
    await expect(publishGhPr(input, f.deps)).rejects.toThrow("DB unavailable");
    f.deps.follow.createTrigger = create;
    expect((await publishGhPr(input, f.deps)).reused).toBe(true);
    expect(f.calls.filter((call) => call.endpoint === "repos/o/r/pulls")).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
  });

  it("retries runner refresh after a failure even if the durable trigger already matches", async () => {
    const f = fixture();
    f.deps.follow.emitTriggersRefresh = async () => {
      throw new Error("NATS unavailable");
    };
    await expect(publishGhPr(input, f.deps)).rejects.toThrow("NATS unavailable");
    let refreshed = false;
    f.deps.follow.emitTriggersRefresh = async () => {
      refreshed = true;
    };
    await publishGhPr(input, f.deps);
    expect(refreshed).toBe(true);
    expect(f.triggers).toHaveLength(1);
  });

  it("does not claim success with a missing CI producer or failed trigger repair", async () => {
    const f = fixture({ existing: true, staleFollow: true });
    f.deps.follow.updateTrigger = () => false;
    await expect(publishGhPr(input, f.deps)).rejects.toThrow("reconcile gh follow");
    const missingWatch = fixture();
    missingWatch.deps.follow.createWatch = async () => {
      throw new Error("offline");
    };
    await expect(publishGhPr(input, missingWatch.deps)).rejects.toThrow("CI follow is incomplete");
  });

  it("names what the follow verification found wrong instead of a bare 'incomplete'", async () => {
    const f = fixture();
    const published = await publishGhPr(input, f.deps);
    const verify = () => f.deps.verifyFollow(input, published.follow, published.number);
    await expect(verify()).resolves.toBeUndefined();

    f.triggers[0]!.enabled = false;
    await expect(verify()).rejects.toThrow(/CI follow is incomplete \(trigger disabled\)/);
    f.triggers[0]!.enabled = true;

    const watch = f.watches.find((value) => value.id === published.follow.ciWatchId)!;
    watch.lastErrorCode = "WATCH_STATE_IO";
    await expect(verify()).rejects.toThrow("dist/bundle/watch-local-state.md");
    watch.lastErrorCode = null;
    const status = watch.status;
    watch.status = "disabled";
    await expect(verify()).rejects.toThrow(/CI follow is incomplete \(watch\.status=disabled\)/);
    watch.status = status;

    const cooldown = f.triggers[0]!.cooldownMs;
    f.triggers[0]!.cooldownMs = (cooldown ?? 0) + 1;
    await expect(verify()).rejects.toThrow(/\(trigger\.cooldownMs\)/);
  });

  it("names each field of the returned PR that differs from the verified publication", () => {
    expect(publishedHeadMismatches(makePr() as never, input)).toEqual([]);
    const drifted = { ...makePr(), state: "closed", head: { ...makePr().head, sha: "c".repeat(40) } };
    expect(publishedHeadMismatches(drifted as never, input)).toEqual(["state=closed", "head.sha"]);
    const rebased = { ...makePr(), base: { ref: "main", repo: { full_name: input.repo } } };
    expect(publishedHeadMismatches(rebased as never, input)).toEqual(["base.ref"]);
  });

  it("fails before mutation without an owner or on remote SHA mismatch", async () => {
    const f = fixture();
    await expect(publishGhPr({ ...input, context: {} }, f.deps)).rejects.toThrow("publishing Ravi agent and session");
    expect(f.calls).toHaveLength(0);
    await expect(publishGhPr({ ...input, sha: "b".repeat(40) }, f.deps)).rejects.toThrow("Remote branch");
    expect(f.calls.every((call) => call.method === "GET")).toBe(true);
  });

  it.each(["missing", "unknown", "ambiguous", "parent-missing"])(
    "refuses %s lineage before creating a PR, promoting a draft or registering a follow",
    async (lineage) => {
      const f = fixture({ noLifecycle: lineage === "missing" || lineage === "unknown" });
      if (lineage === "unknown") deleteSession(childKey);
      if (lineage === "parent-missing") deleteSession(parentKey);
      if (lineage === "ambiguous") {
        registerInboundSlackThread({
          parentSessionKey: parentKey,
          parentSessionName: "publishing-parent",
          childSessionKey: childKey,
          childSessionName: input.context.sessionName!,
          accountId: "slack",
          instanceId: "slack-instance",
          platformChatId: "C1",
          threadCanonicalChatId: "other-thread-chat",
          providerThreadId: "3.4",
        });
      }
      await expect(publishGhPr(input, f.deps)).rejects.toThrow("Cannot register PR follow");
      expect(f.calls).toHaveLength(0);
      expect(f.watches).toHaveLength(0);
      expect(f.triggers).toHaveLength(0);
    },
  );

  it("publishes from a durable root session without requiring a thread lifecycle", async () => {
    const f = fixture({ noLifecycle: true });
    const rootInput = {
      ...input,
      context: { ...input.context, sessionName: "publishing-parent", source: parentSource },
    };
    expect((await publishGhPr(rootInput, f.deps)).ready).toBe(true);
    expect(f.triggers[0]).toMatchObject({ replySession: "publishing-parent", replySource: parentSource });
  });

  it("revalidates original lineage after the child closes and is pruned during GitHub I/O", async () => {
    const f = fixture();
    const request = f.deps.request;
    f.deps.request = (endpoint, method, body) => {
      const result = request(endpoint, method, body);
      if (endpoint.endsWith("/pulls") && method === "POST") {
        closeSlackThreadLifecycle({ childSessionKey: childKey });
        deleteSession(childKey);
      }
      return result;
    };
    expect((await publishGhPr(input, f.deps)).ready).toBe(true);
    expect(f.triggers[0]).toMatchObject({ replySession: "publishing-parent", replySource: parentSource });
  });

  it.each(["before-follow", "verification"])(
    "refuses lineage lost at %s instead of reporting success",
    async (phase) => {
      const f = fixture();
      const request = f.deps.request;
      f.deps.request = (endpoint, method, body) => {
        const result = request(endpoint, method, body);
        if (
          (phase === "before-follow" && endpoint.endsWith("/pulls") && method === "POST") ||
          (phase === "verification" && endpoint.endsWith("/pulls/9"))
        ) {
          runThreadMutation(getDb(), "DELETE FROM slack_thread_lifecycle WHERE child_session_key=?", childKey);
        }
        return result;
      };
      await expect(publishGhPr(input, f.deps)).rejects.toMatchObject({ code: "PUBLICATION_SESSION_REQUIRED" });
      if (phase === "before-follow") expect(f.triggers).toHaveLength(0);
      else expect(f.triggers[0]!.replySession).toBe("publishing-thread");
    },
  );

  it("refuses another repository or a moved PR head without registering or promoting it", async () => {
    for (const mismatch of ["repo", "sha"] as const) {
      const pr = makePr(true);
      const f = fixture();
      if (mismatch === "sha") pr.head.sha = "b".repeat(40);
      else pr.head.repo.full_name = "other/r";
      const request = f.deps.request;
      f.deps.request = (endpoint, method, body) =>
        endpoint.includes("/pulls?") ? [pr] : endpoint.endsWith("/pulls/9") ? pr : request(endpoint, method, body);
      await expect(publishGhPr(input, { ...f.deps, convergence: instant })).rejects.toMatchObject({
        code: mismatch === "repo" ? "PR_CONFLICT" : "PR_PUBLICATION_INCOMPLETE",
      });
      expect(f.triggers).toHaveLength(0);
    }
  });

  it("reports ready mutation errors and a head moving during publication", async () => {
    for (const failure of ["graphql", "head"] as const) {
      const f = fixture({ existing: true, draft: true });
      const request = f.deps.request;
      f.deps.request = (endpoint, method, body) => {
        if (endpoint === "graphql" && failure === "graphql") return { errors: [{ message: "denied" }] };
        if (endpoint.endsWith("/pulls/9") && failure === "head")
          return { ...makePr(), head: { ...makePr().head, sha: "b".repeat(40) } };
        return request(endpoint, method, body);
      };
      await expect(publishGhPr(input, { ...f.deps, convergence: instant })).rejects.toThrow(
        failure === "graphql" ? "Could not mark" : "still trails the published branch",
      );
    }
  });
});

describe("PR head.sha trailing the published ref (22/12, #1503)", () => {
  type Pr = ReturnType<typeof makePr>;
  /**
   * A GitHub whose pull request lags: the list read (and so the first read) shows `listHead`; each later read
   * of the PR takes the next script entry (the last one repeats); the ref is read from `refs` the same way.
   */
  function lagging(
    f: ReturnType<typeof fixture>,
    script: {
      list?: (pr: Pr) => Pr;
      reads?: Array<(pr: Pr) => Pr>;
      /** One entry per ref read: a SHA, `null` for a removed branch, or the raw GitHub answer. */
      refs?: Array<string | null | Record<string, unknown>>;
    },
  ) {
    const sleeps: number[] = [];
    const counts = { prReads: 0, refReads: 0 };
    const inner = f.deps.request;
    const request: GhPublicationRequest = (endpoint, method, body) => {
      if (endpoint.includes("/git/ref/") && script.refs) {
        f.calls.push({ endpoint, method, body });
        const entry = script.refs[Math.min(counts.refReads++, script.refs.length - 1)];
        if (entry === null) throw new GithubError(404);
        if (typeof entry === "string")
          return { ref: `refs/heads/${input.head}`, object: { type: "commit", sha: entry } };
        return entry;
      }
      const value = inner(endpoint, method, body) as Pr | Pr[];
      if (endpoint.includes("/pulls?") && script.list) return (value as Pr[]).map(script.list);
      if (endpoint.endsWith("/pulls/9") && script.reads) {
        const mutate = script.reads[Math.min(counts.prReads++, script.reads.length - 1)]!;
        return mutate(value as Pr);
      }
      return value;
    };
    const deps = {
      ...f.deps,
      request,
      convergence: { sleep: async (ms: number) => void sleeps.push(ms) },
    };
    return { deps, sleeps, counts };
  }
  const lag = (pr: Pr): Pr => ({ ...pr, head: { ...pr.head, sha: STALE } });
  const current = (pr: Pr): Pr => pr;
  const writes = (f: ReturnType<typeof fixture>) => f.calls.filter((call) => call.method !== "GET");

  it("waits for head.sha when it is the only difference, then completes with one follow and no write", async () => {
    const f = fixture({ existing: true });
    const l = lagging(f, { list: lag, reads: [lag, lag, current] });
    const result = await publishGhPr(input, l.deps);
    expect(result).toMatchObject({ ready: true, number: 9, reused: true });
    // Two re-reads trailed, the third was right; the verify read shares the script's last (current) entry.
    expect(l.sleeps).toEqual([250, 500, 1000]);
    expect(f.watches).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
    expect(writes(f)).toEqual([]);
  });

  it("waits again in the final verification read", async () => {
    const f = fixture({ existing: true });
    // The list read is right; the verify read (the first read of pulls/9) trails once.
    const l = lagging(f, { reads: [lag, current] });
    expect(await publishGhPr(input, l.deps)).toMatchObject({ ready: true });
    expect(l.sleeps).toEqual([250]);
    expect(f.triggers).toHaveLength(1);
  });

  it("exhausts the bounded re-reads as a retryable incomplete publication, before any follow", async () => {
    const f = fixture({ existing: true });
    const l = lagging(f, { list: lag, reads: [lag] });
    const failure = await publishGhPr(input, l.deps).catch((error) => error);
    expect(failure).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { retryable: true },
    });
    expect(failure.message).toContain("still trails the published branch after 4 re-reads");
    expect(l.sleeps).toEqual([250, 500, 1000, 2000]);
    expect(l.counts.prReads).toBe(4);
    expect(f.watches).toHaveLength(0);
    expect(f.triggers).toHaveLength(0);
    expect(writes(f)).toEqual([]);
  });

  it("a rerun after exhaustion reconciles the follow once, and a third run changes nothing", async () => {
    const f = fixture({ existing: true });
    await expect(publishGhPr(input, lagging(f, { list: lag, reads: [lag] }).deps)).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
    });
    const healed = lagging(f, { list: current, reads: [current] });
    const first = await publishGhPr(input, healed.deps);
    const second = await publishGhPr(input, healed.deps);
    expect(second.follow).toMatchObject({ watchId: first.follow.watchId, triggerId: first.follow.triggerId });
    expect(f.watches).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
    expect(writes(f)).toEqual([]);
  });

  it("refuses without another PR read when the ref moves while waiting", async () => {
    const f = fixture({ existing: true });
    // First ref read (before the PR) is right; the one before the first re-read has moved.
    const l = lagging(f, { list: lag, reads: [current], refs: [input.sha, STALE] });
    await expect(publishGhPr(input, l.deps)).rejects.toMatchObject({ code: "REMOTE_REF_CHANGED" });
    expect(l.counts.prReads).toBe(0);
    expect(f.watches).toHaveLength(0);
    expect(writes(f)).toEqual([]);
  });

  it("revalidates the ref after the PR converged and refuses a ref that moved in between", async () => {
    const f = fixture({ existing: true });
    // Reads: publish check, before re-read (right), after the PR converged (moved).
    const l = lagging(f, { list: lag, reads: [current], refs: [input.sha, input.sha, STALE] });
    await expect(publishGhPr(input, l.deps)).rejects.toMatchObject({ code: "REMOTE_REF_CHANGED" });
    expect(l.counts.prReads).toBe(1);
    expect(f.watches).toHaveLength(0);
  });

  it("refuses a pull request that changed identity while it settled", async () => {
    for (const change of [{ node_id: "PR_other" }, { number: 10 }]) {
      const f = fixture({ existing: true });
      const l = lagging(f, { list: lag, reads: [(pr) => ({ ...pr, ...change })] });
      const failure = await publishGhPr(input, l.deps).catch((error) => error);
      expect(failure).toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE" });
      expect(failure.message).toContain("changed identity");
      expect(f.watches).toHaveLength(0);
    }
  });

  it("names a difference other than head.sha that appears on a re-read and stops reading", async () => {
    const f = fixture({ existing: true });
    const l = lagging(f, { list: lag, reads: [lag, (pr) => ({ ...lag(pr), state: "closed" })] });
    const failure = await publishGhPr(input, l.deps).catch((error) => error);
    expect(failure).toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE" });
    expect(failure.message).toContain("state=closed");
    expect(failure.message).toContain("head.sha");
    expect(l.counts.prReads).toBe(2);
    expect(f.watches).toHaveLength(0);
  });

  it("revalidates the publishing context before every re-read: a thread lost during the wait stops it", async () => {
    const f = fixture({ existing: true });
    let lost = false;
    const l = lagging(f, {
      list: (pr) => {
        // The PR exists and trails; the publisher's thread is gone before the first re-read.
        if (!lost) {
          lost = true;
          runThreadMutation(getDb(), "DELETE FROM slack_thread_lifecycle WHERE child_session_key=?", childKey);
        }
        return lag(pr);
      },
      reads: [current],
    });
    await expect(publishGhPr(input, l.deps)).rejects.toMatchObject({ code: "PUBLICATION_SESSION_REQUIRED" });
    // Stopped by the guard inside the wait: not one re-read of the PR was made, and no follow exists.
    expect(l.counts.prReads).toBe(0);
    expect(f.triggers).toHaveLength(0);
  });

  it("never promotes a PR a person put back to draft while the wait ran", async () => {
    for (const lagsToo of [false, true]) {
      const f = fixture({ existing: true });
      const draftAgain = (pr: Pr): Pr => ({ ...(lagsToo ? lag(pr) : pr), draft: true });
      const l = lagging(f, { list: lag, reads: [draftAgain] });
      const failure = await publishGhPr(input, l.deps).catch((error) => error);
      expect(failure).toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE" });
      expect(failure.message).toContain("put back to draft");
      expect(f.calls.filter((call) => call.endpoint === "graphql")).toEqual([]);
      expect(f.watches).toHaveLength(0);
    }
  });

  it("promotes a draft that was already a draft exactly once, however long the head trailed", async () => {
    const f = fixture({ existing: true, draft: true });
    const first = lagging(f, { list: lag, reads: [lag, current] });
    expect(await publishGhPr(input, first.deps)).toMatchObject({ ready: true });
    expect(f.calls.filter((call) => call.endpoint === "graphql")).toHaveLength(1);
    const again = lagging(f, { list: current, reads: [current] });
    await publishGhPr(input, again.deps);
    expect(f.calls.filter((call) => call.endpoint === "graphql")).toHaveLength(1);
  });

  it("never retries a PR put back to draft after the follow: first final read or re-read, right or trailing head", async () => {
    const draft = (pr: Pr): Pr => ({ ...pr, draft: true });
    const cases: Array<[string, Array<(pr: Pr) => Pr>]> = [
      ["first read, right head", [draft]],
      ["first read, trailing head", [(pr) => draft(lag(pr))]],
      ["re-read, right head", [lag, draft]],
      ["re-read, trailing head", [lag, (pr) => draft(lag(pr))]],
    ];
    for (const [name, reads] of cases) {
      const f = fixture({ existing: true });
      const l = lagging(f, { reads });
      const failure = await publishGhPr(input, l.deps).catch((error) => error);
      expect(failure, name).toMatchObject({
        code: "PR_PUBLICATION_INCOMPLETE",
        details: {
          retryable: false,
          partial: { draftRefused: true },
          suggestedAction: expect.stringContaining("Ask the person"),
        },
      });
      expect(JSON.stringify(failure.details), name).not.toContain("rerun the same");
      expect(failure.message, name).toContain("put back to draft");
      // The follow was confirmed before the final verification, and nothing was promoted.
      expect(f.watches, name).toHaveLength(1);
      expect(
        f.calls.filter((call) => call.endpoint === "graphql"),
        name,
      ).toEqual([]);
    }
  });

  it("refuses a PR first seen ready at an intermediate read of the wait and a draft again later, in either order of head", async () => {
    for (const lastTrails of [false, true]) {
      const f = fixture({ existing: true, draft: true });
      // The list shows a draft with a trailing head; a person marks it ready (first re-read, still trailing) and
      // puts it back to draft (second re-read, with the right head or still trailing).
      const l = lagging(f, {
        list: lag,
        reads: [(pr) => ({ ...lag(pr), draft: false }), (pr) => ({ ...(lastTrails ? lag(pr) : pr), draft: true })],
      });
      const failure = await publishGhPr(input, l.deps).catch((error) => error);
      expect(failure).toMatchObject({
        code: "PR_PUBLICATION_INCOMPLETE",
        details: { retryable: false, partial: { draftRefused: true } },
      });
      expect(f.calls.filter((call) => call.endpoint === "graphql")).toEqual([]);
      expect(f.watches).toHaveLength(0);
      expect(f.triggers).toHaveLength(0);
    }
  });

  it("does not promote a draft that a person made ready by another route", async () => {
    const f = fixture({ existing: true, draft: true });
    const l = lagging(f, { list: lag, reads: [(pr) => ({ ...pr, draft: false })] });
    expect(await publishGhPr(input, l.deps)).toMatchObject({ ready: true });
    expect(f.calls.filter((call) => call.endpoint === "graphql")).toEqual([]);
  });

  it("refuses a draft when the plan had already seen the PR ready", async () => {
    const f = fixture({ existing: true });
    const l = lagging(f, { list: (pr) => ({ ...pr, draft: true }) });
    const failure = await publishGhPr(input, { ...l.deps, knownReady: true }).catch((error) => error);
    expect(failure).toMatchObject({ details: { retryable: false, partial: { draftRefused: true } } });
    expect(f.calls.filter((call) => call.endpoint === "graphql")).toEqual([]);
    expect(f.watches).toHaveLength(0);
  });

  it("keeps a draft this publication promoted a retryable incomplete result when the promotion is not visible yet", async () => {
    const f = fixture({ existing: true, draft: true });
    // The promotion was written; the final read still shows the draft (GitHub answers late).
    const l = lagging(f, { reads: [(pr) => ({ ...pr, draft: true })] });
    const failure = await publishGhPr(input, l.deps).catch((error) => error);
    expect(failure).toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE", details: { retryable: true } });
    expect(failure.message).toContain("still draft");
    expect(f.calls.filter((call) => call.endpoint === "graphql")).toHaveLength(1);
  });

  it("says the branch moved when it changes during the last read, not that the head trails", async () => {
    const moved = "d".repeat(40);
    for (const phase of ["pr", "verify"] as const) {
      const f = fixture({ existing: true });
      // The initial read, one read before each of the 4 re-reads, then the check before giving up.
      const refs = [input.sha, input.sha, input.sha, input.sha, input.sha, moved];
      const l = lagging(f, phase === "pr" ? { list: lag, reads: [lag], refs } : { reads: [lag], refs });
      await expect(publishGhPr(input, l.deps)).rejects.toMatchObject({ code: "REMOTE_REF_CHANGED" });
      // The verify phase also made its own first read of the PR before it had to wait.
      expect(l.counts.prReads).toBe(phase === "pr" ? 4 : 5);
    }
  });

  it("treats a removed branch, another ref name and a non-commit object as not the published ref", async () => {
    const cases: Array<[string, Array<string | null | Record<string, unknown>>, string]> = [
      ["removed", [input.sha, null], "REMOTE_REF_CHANGED"],
      [
        "another name",
        [input.sha, { ref: "refs/heads/other", object: { type: "commit", sha: input.sha } }],
        "REMOTE_REF_CHANGED",
      ],
      [
        "not a commit",
        [input.sha, { ref: `refs/heads/${input.head}`, object: { type: "tag", sha: input.sha } }],
        "GITHUB_RESPONSE_INVALID",
      ],
    ];
    for (const [, refs, code] of cases) {
      const f = fixture({ existing: true });
      const l = lagging(f, { list: lag, reads: [current], refs });
      await expect(publishGhPr(input, l.deps)).rejects.toMatchObject({ code });
      expect(l.counts.prReads).toBe(0);
      expect(f.watches).toHaveLength(0);
    }
  });

  it("anchors the final read to the PR the follow was registered for", async () => {
    for (const trails of [false, true]) {
      const f = fixture({ existing: true });
      const other = (pr: Pr): Pr => ({ ...(trails ? lag(pr) : pr), node_id: "PR_other" });
      const l = lagging(f, { reads: [other] });
      const failure = await publishGhPr(input, l.deps).catch((error) => error);
      expect(failure).toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE" });
      expect(failure.message).toContain("changed identity");
      expect(l.sleeps).toEqual([]);
      expect(l.counts.prReads).toBe(1);
    }
  });

  it("does not wait when head.sha is not the only difference", async () => {
    const f = fixture({ existing: true });
    const l = lagging(f, { list: (pr) => ({ ...lag(pr), html_url: "https://github.com/o/r/pull/99" }) });
    await expect(publishGhPr(input, l.deps)).rejects.toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE" });
    expect(l.sleeps).toEqual([]);
    expect(l.counts.prReads).toBe(0);
  });

  it("never writes to the PR: a description edited by a person while waiting is left as it is", async () => {
    const f = fixture({ existing: true });
    const edited = (pr: Pr) => ({ ...pr, body: "edited by a person", title: "edited title" });
    const l = lagging(f, { list: lag, reads: [lag, edited] });
    const result = await publishGhPr(input, l.deps);
    expect(result).toMatchObject({ ready: true, bodyHead: "unmarked" });
    expect(writes(f)).toEqual([]);
  });

  describe("reused description contract", () => {
    const marker = (sha: string) =>
      `Reviewed.\n\nPublication: Git Data API via ravi pr publish; head ${sha}. No git push or pre-push hook was run by this command. Validation is described above and in CI.\n`;
    const pushMarker = (sha: string) =>
      `Reviewed.\n\nPublication: ravi pr publish; head ${sha}. Pushed by this command with git push; the repository's pre-push hook ran. Validation is described above and in CI.\n`;
    it("reads the current marker and an older Git Data API marker alike", () => {
      expect(publishedBodyHead(pushMarker(input.sha), input.sha)).toBe("current");
      expect(publishedBodyHead(pushMarker(STALE), input.sha)).toBe("stale");
      expect(publishedBodyHead(`${marker(STALE)}\n${pushMarker(input.sha)}`, input.sha)).toBe("current");
      expect(publishedBodyHead(`${pushMarker(input.sha)}\n${marker(STALE)}`, input.sha)).toBe("stale");
    });
    it("classifies the description against the published head, never rewriting it", () => {
      expect(publishedBodyHead(marker(input.sha), input.sha)).toBe("current");
      expect(publishedBodyHead(marker(STALE), input.sha)).toBe("stale");
      // The last publication line is the one that counts.
      expect(publishedBodyHead(marker(STALE) + marker(input.sha), input.sha)).toBe("current");
      expect(publishedBodyHead(marker(input.sha) + marker(STALE), input.sha)).toBe("stale");
      expect(publishedBodyHead("written by a person", input.sha)).toBe("unmarked");
      expect(publishedBodyHead(null, input.sha)).toBe("unmarked");
      expect(publishedBodyHead(undefined, input.sha)).toBe("unmarked");
    });
    for (const [name, body, expected] of [
      ["current", marker(input.sha), "current"],
      ["stale", marker(STALE), "stale"],
      ["unmarked", "human text", "unmarked"],
    ] as const)
      it(`reports ${name} on a reused PR without a write`, async () => {
        const f = fixture({ existing: true });
        const l = lagging(f, { reads: [(pr) => ({ ...pr, body })] });
        expect(await publishGhPr(input, l.deps)).toMatchObject({ reused: true, bodyHead: expected });
        expect(writes(f)).toEqual([]);
      });
  });
});
