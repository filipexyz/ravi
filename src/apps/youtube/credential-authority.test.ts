import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { YouTubeCommands } from "../../cli/commands/youtube.js";
import { runWithContext } from "../../cli/context.js";
import * as backends from "../../credentials/backends.js";
import { closeCredentialsDb, upsertCredentialConnection } from "../../credentials/store.js";
import { dbCreateAgent, dbUpdateAgent } from "../../router/router-db.js";
import { explainCredentialPolicy } from "../../credentials/broker.js";
import { YOUTUBE_READ_ACTIONS } from "./provider-reads.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { YouTubeClient } from "./client.js";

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

  it("runs every read the client passes in a granted agent turn, and refuses a write with the broker's cause", async () => {
    const inTurn = grantedTurn();
    for (const action of YOUTUBE_READ_ACTIONS) {
      expect(explainCredentialPolicy({ provider: "youtube", connection: "fixture", action }).approval.required).toBe(
        false,
      );
    }
    providerFetch.mockResolvedValue(Response.json({ items: [] }));
    await inTurn(() => new YouTubeClient({ connection: "fixture" }).getVideo("abc"));
    expect(readSecret).toHaveBeenCalledTimes(1);
    const refused = await inTurn(() => new YouTubeClient({ connection: "fixture" }).replyToComment("c1", "hi")).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ code: "approval_required" });
    expect(String((refused as Error).message)).toContain("cannot run from an agent turn");
    expect(String((refused as Error).message)).not.toContain("Configure provider");
    expect(readSecret).toHaveBeenCalledTimes(1);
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
