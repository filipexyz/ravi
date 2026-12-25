import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { YouTubeCommands } from "../../cli/commands/youtube.js";
import { runWithContext } from "../../cli/context.js";
import * as backends from "../../credentials/backends.js";
import { closeCredentialsDb, upsertCredentialConnection } from "../../credentials/store.js";
import { dbCreateAgent, dbUpdateAgent } from "../../router/router-db.js";
import { explainCredentialPolicy } from "../../credentials/broker.js";
import { YOUTUBE_READ_ACTIONS } from "./provider-reads.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { YouTubeClient, YouTubeCredentialRefusal } from "./client.js";

let stateDir: string;
let readSecret: ReturnType<typeof spyOn<typeof backends, "readSecret">>;
let providerFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-youtube-credential-authority-");
  upsertCredentialConnection({
    provider: "youtube",
    connection: "fixture",
    backend: "vault",
    secretRef: "vault:secret/test-only#token",
    status: "active",
  });
  readSecret = spyOn(backends, "readSecret").mockResolvedValue(JSON.stringify({ accessToken: "youtube-fixture-only" }));
  providerFetch = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ items: [{ id: "UC-fixture", snippet: { title: "Fixture" } }] }),
  );
  spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  mock.restore();
  closeCredentialsDb();
  await cleanupIsolatedRaviState(stateDir);
});

describe("YouTube credential authority", () => {
  it("keeps a context-free helper denied unless its host supplies authority", async () => {
    const client = new YouTubeClient({ connection: "fixture" });
    // The broker's refusal reaches the caller with its code, not as "configure the provider".
    await expect(client.channelInfo()).rejects.toMatchObject({ code: "caller_invalid" });
    await expect(client.channelInfo()).rejects.toThrow(
      'YouTube credential refused for connection "fixture" (caller_invalid)',
    );
    expect(readSecret).not.toHaveBeenCalled();
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("forwards explicit host authority through the default broker resolver", async () => {
    const client = new YouTubeClient({ connection: "fixture", authority: { kind: "local-operator" } });
    const result = await client.channelInfo();
    expect(result.channelId).toBe("UC-fixture");
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(new Headers(providerFetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer youtube-fixture-only",
    );
    expect(JSON.stringify(result)).not.toContain("youtube-fixture-only");
  });

  it("lets the direct local CLI factory use the configured connection", async () => {
    const result = await new YouTubeCommands().info("fixture", true);
    expect(result.channel.channelId).toBe("UC-fixture");
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  // In an agent turn that holds both grants: a read the client passes runs without asking anyone; a write
  // fails at once with the broker's cause, and the yt command answers with a typed refusal, not "configure".
  const grantedTurn = () => {
    const agentId = "youtube-granted";
    const capabilities = [
      { permission: "use", objectType: "credential", objectId: "youtube:fixture" },
      { permission: "execute", objectType: "youtube", objectId: "*" },
    ];
    dbCreateAgent({ id: agentId, cwd: stateDir });
    dbUpdateAgent(agentId, {
      defaults: { runtimePermissions: { capabilities: ["use:credential:youtube:fixture", "execute:youtube:*"] } },
    });
    const context = createRuntimeContext({ kind: "turn-runtime", agentId, capabilities });
    return <T>(fn: () => Promise<T>) => runWithContext({ transport: "tool", agentId, context }, fn);
  };

  // Every public method of the client, with arguments. A new method fails the coverage check below until it is
  // listed here, so its broker actions cannot escape the read/write proof.
  const CALLS: Record<string, (client: YouTubeClient) => Promise<unknown>> = {
    channelInfo: (c) => c.channelInfo(),
    listVideos: (c) => c.listVideos(),
    searchVideos: (c) => c.searchVideos("q"),
    getVideo: (c) => c.getVideo("v"),
    getVideoStats: (c) => c.getVideoStats("v"),
    listComments: (c) => c.listComments("v"),
    listUnansweredComments: (c) => c.listUnansweredComments("v"),
    replyToComment: (c) => c.replyToComment("c1", "hi"),
    listPlaylists: (c) => c.listPlaylists(),
    getPlaylistVideos: (c) => c.getPlaylistVideos("p"),
    listSubscriptions: (c) => c.listSubscriptions(),
    listCaptions: (c) => c.listCaptions("v"),
    downloadCaption: (c) => c.downloadCaption("cap"),
    listVideoCategories: (c) => c.listVideoCategories(),
    analyticsOverview: (c) => c.analyticsOverview(),
    analyticsSeries: (c) => c.analyticsSeries(),
    analyticsTopVideos: (c) => c.analyticsTopVideos(),
    analyticsTraffic: (c) => c.analyticsTraffic(),
    analyticsDemographics: (c) => c.analyticsDemographics(),
    analyticsCountries: (c) => c.analyticsCountries(),
    analyticsDevices: (c) => c.analyticsDevices(),
    updateVideo: (c) => c.updateVideo("v", { title: "t" }),
    deleteVideo: (c) => c.deleteVideo("v"),
    createPlaylist: (c) => c.createPlaylist("t"),
    deletePlaylist: (c) => c.deletePlaylist("p"),
    addToPlaylist: (c) => c.addToPlaylist("p", "v"),
    removeFromPlaylist: (c) => c.removeFromPlaylist("pi"),
  };
  // Prototype members that are not entry points: health reads no credential; the rest are request plumbing.
  const NOT_ENTRY_POINTS = new Set([
    "constructor",
    "health",
    "currentChannel",
    "videoDetails",
    "analyticsQuery",
    "dataRequest",
    "dataTextRequest",
    "requestJson",
    "requestText",
    "request",
    "resolveCredential",
  ]);
  const anyResource = () =>
    Response.json({
      items: [
        {
          id: "x",
          snippet: { title: "t", playlistId: "p", resourceId: { videoId: "v" }, topLevelComment: { id: "c" } },
          contentDetails: { relatedPlaylists: { uploads: "UU" }, videoId: "v", duration: "PT1M" },
          statistics: {},
          status: { privacyStatus: "private" },
        },
      ],
      columnHeaders: [],
      rows: [],
    });

  /** What each entry point passes to the broker, in order, with the HTTP verb YouTube receives for it. */
  async function deriveClientActions(respond: (url: URL) => Response = anyResource) {
    let pending = "";
    const sequence = new Map<string, Array<{ action: string; verb: string }>>();
    for (const [name, call] of Object.entries(CALLS)) {
      const steps: Array<{ action: string; verb: string }> = [];
      const client = new YouTubeClient({
        connection: "fixture",
        credentialResolver: async (_connection, action) => {
          pending = action;
          return { accessToken: "derive-only" };
        },
        fetch: (async (url: URL, init?: RequestInit) => {
          steps.push({ action: pending, verb: (init?.method ?? "GET").toUpperCase() });
          return respond(url);
        }) as typeof globalThis.fetch,
      });
      await call(client).catch(() => undefined);
      sequence.set(name, steps);
    }
    return sequence;
  }

  it("derives the reads and the writes from what the client sends, and the read list is exactly its GETs", async () => {
    const entryPoints = Object.getOwnPropertyNames(YouTubeClient.prototype).filter((n) => !NOT_ENTRY_POINTS.has(n));
    expect(entryPoints.sort()).toEqual(Object.keys(CALLS).sort());
    const verbOf = new Map<string, string>();
    for (const steps of (await deriveClientActions()).values()) {
      for (const { action, verb } of steps) {
        const kind = verb === "GET" ? "read" : "write";
        expect(verbOf.get(action) ?? kind).toBe(kind);
        verbOf.set(action, kind);
      }
    }
    const reads = [...verbOf]
      .filter(([, k]) => k === "read")
      .map(([a]) => a)
      .sort();
    const writes = [...verbOf]
      .filter(([, k]) => k === "write")
      .map(([a]) => a)
      .sort();
    expect([...YOUTUBE_READ_ACTIONS].sort()).toEqual(reads);
    expect(writes).toHaveLength(7);
    for (const action of reads) {
      expect(explainCredentialPolicy({ provider: "youtube", connection: "fixture", action }).approval.required).toBe(
        false,
      );
    }
    for (const action of writes) {
      expect(explainCredentialPolicy({ provider: "youtube", connection: "fixture", action }).approval.required).toBe(
        true,
      );
    }
  });

  // The yt command behind each operation calls one client entry point. youtube.health reads the connection's metadata
  // and asks the broker for nothing: it is the declared health operation, with no action list.
  const OPERATION_ENTRY_POINTS: Record<string, keyof typeof CALLS> = {
    "youtube.info": "channelInfo",
    "youtube.videos": "listVideos",
    "youtube.video": "getVideo",
    "youtube.search": "searchVideos",
    "youtube.stats": "getVideoStats",
    "youtube.comments": "listComments",
    "youtube.unanswered": "listUnansweredComments",
    "youtube.reply": "replyToComment",
    "youtube.playlists": "listPlaylists",
    "youtube.playlist": "getPlaylistVideos",
    "youtube.subscriptions": "listSubscriptions",
    "youtube.captions": "listCaptions",
    "youtube.caption-download": "downloadCaption",
    "youtube.video-categories": "listVideoCategories",
    "youtube.analytics-overview": "analyticsOverview",
    "youtube.analytics-series": "analyticsSeries",
    "youtube.analytics-top": "analyticsTopVideos",
    "youtube.analytics-traffic": "analyticsTraffic",
    "youtube.analytics-demographics": "analyticsDemographics",
    "youtube.analytics-countries": "analyticsCountries",
    "youtube.analytics-devices": "analyticsDevices",
    "youtube.video-update": "updateVideo",
    "youtube.video-delete": "deleteVideo",
    "youtube.playlist-create": "createPlaylist",
    "youtube.playlist-delete": "deletePlaylist",
    "youtube.playlist-add": "addToPlaylist",
    "youtube.playlist-remove": "removeFromPlaylist",
  };
  // Answers that take every branch: a search hit and an Analytics row each lead to the video details read.
  const everyBranch = (url: URL) => {
    if (url.pathname.endsWith("/search")) return Response.json({ items: [{ id: { videoId: "v" } }] });
    if (url.pathname.endsWith("/reports")) return Response.json({ columnHeaders: [], rows: [["v", 1, 1, 1, 1, 1]] });
    return anyResource();
  };

  it("declares in the manifest exactly the actions each operation asks the broker for", async () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "ravi.app.json"), "utf8")) as {
      operations: Record<string, { mutating?: boolean }>;
      credentials: { youtube: { connection: unknown; health: string; actions: Record<string, string[]> } };
    };
    const declared = manifest.credentials.youtube;
    expect(declared.connection).toEqual({ flag: "--connection", default: "default" });
    expect(declared.health).toBe("youtube.health");
    expect(Object.keys(declared.actions).sort()).toEqual(Object.keys(OPERATION_ENTRY_POINTS).sort());
    expect(Object.values(OPERATION_ENTRY_POINTS).sort()).toEqual(Object.keys(CALLS).sort());
    // A new operation must be mapped above, which makes its declared actions part of this check.
    expect(
      Object.keys(manifest.operations)
        .filter((id) => !(id in OPERATION_ENTRY_POINTS))
        .sort(),
    ).toEqual(["youtube.check", "youtube.health"]);

    const sent = await deriveClientActions(everyBranch);
    for (const [operationId, entryPoint] of Object.entries(OPERATION_ENTRY_POINTS)) {
      const actions = [...new Set(sent.get(entryPoint)!.map((step) => step.action))].sort();
      expect({ operationId, actions: [...declared.actions[operationId]!].sort() }).toEqual({ operationId, actions });
      // The broker keeps the classification: a read operation asks only for reads, a mutating one also for a write.
      const asksApproval = actions.some(
        (action) => explainCredentialPolicy({ provider: "youtube", connection: "fixture", action }).approval.required,
      );
      const mutating = manifest.operations[operationId]?.mutating === true;
      expect({ operationId, asksApproval }).toEqual({ operationId, asksApproval: mutating });
    }
    const declaredActions = new Set(Object.values(declared.actions).flat());
    expect(YOUTUBE_READ_ACTIONS.filter((action) => !declaredActions.has(action))).toEqual([]);
  });

  it("runs every entry point's reads in a granted agent turn and refuses each write before the secret is read", async () => {
    const inTurn = grantedTurn();
    providerFetch.mockImplementation((async () => anyResource()) as unknown as typeof globalThis.fetch);
    let refusedWrites = 0;
    for (const [name, steps] of await deriveClientActions()) {
      const firstWrite = steps.findIndex((s) => s.verb !== "GET");
      const before = readSecret.mock.calls.length;
      const outcome = await inTurn(() => CALLS[name]!(new YouTubeClient({ connection: "fixture" }))).catch(
        (error: unknown) => error,
      );
      if (firstWrite < 0) {
        // Only reads: none is refused, and each one reached the secret.
        expect(outcome instanceof YouTubeCredentialRefusal ? `${name}: ${outcome.message}` : name).toBe(name);
        expect(readSecret.mock.calls.length - before).toBe(steps.length);
        continue;
      }
      refusedWrites += 1;
      expect(outcome).toBeInstanceOf(YouTubeCredentialRefusal);
      expect(outcome).toMatchObject({ code: "approval_required", approval: "refused_in_turn" });
      expect(String((outcome as Error).message)).toContain(steps[firstWrite]!.action);
      expect(String((outcome as Error).message)).toContain("cannot run from an agent turn");
      // The reads before the write ran; the write never read the secret.
      expect(readSecret.mock.calls.length - before).toBe(firstWrite);
    }
    expect(refusedWrites).toBe(7);
  });

  it("answers a refused write through the yt command with a typed refusal, not the onboarding hint", async () => {
    const inTurn = grantedTurn();
    const answer = await inTurn(() => new YouTubeCommands().reply("c1", "hi", "fixture", true, true)).catch(
      (error: unknown) => error,
    );
    expect(answer).toMatchObject({ code: "YOUTUBE_CREDENTIAL_APPROVAL_REQUIRED", exitCode: 3 });
    expect(String((answer as Error).message)).toContain("cannot run from an agent turn");
    expect(String((answer as Error).message)).not.toContain("OAuth onboarding");
  });

  it("does not let the CLI factory's host intent bypass a denied runtime caller", async () => {
    const agentId = "youtube-restricted";
    dbCreateAgent({ id: agentId, cwd: stateDir });
    const context = createRuntimeContext({ kind: "turn-runtime", agentId, capabilities: [] });
    await expect(
      runWithContext({ transport: "tool", agentId, context }, () => new YouTubeCommands().info("fixture", true)),
    ).rejects.toThrow('YouTube credential refused for connection "fixture" (authorization_denied)');
    expect(readSecret).not.toHaveBeenCalled();
    expect(providerFetch).not.toHaveBeenCalled();
  });
});
