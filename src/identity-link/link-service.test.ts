import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { readCachedActorBinding, writeCachedActorBinding } from "../cloud-auth/actor-bindings.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import { resolveLinkRequester } from "../cloud-auth/link-identity.js";
import { dbGetContext, getDb } from "../router/router-db.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  APPROVE_URL,
  bindingPayload,
  createFakeConsole,
  createFakeMessenger,
  createMemoryCredentials,
  linkDeps,
  requestPayload,
  slackTurnContext,
} from "./fake-console.fixture.js";
import { getLocalLinkRequest, listPendingLocalLinkRequestsForContact } from "./link-requests-db.js";
import { logger } from "../utils/logger.js";
import { requestIdentityLink, unlinkIdentity } from "./link-service.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-identity-link-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function captureError(fn: () => unknown): CloudAuthError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CloudAuthError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

async function captureAsyncError(promise: Promise<unknown>): Promise<CloudAuthError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CloudAuthError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("resolveLinkRequester", () => {
  it("requires a chat turn", () => {
    const error = captureError(() => resolveLinkRequester(null));
    expect(error.code).toBe("CONTACT_REQUIRED");
    expect(error.details).toEqual({ reason: "no_context" });
  });

  it("refuses turns started by an agent or an automation", () => {
    for (const actorPrincipal of ["agent:main", "automation:cron"]) {
      const context = slackTurnContext({ actorPrincipal, actorResolution: "not_applicable" });
      const error = captureError(() => resolveLinkRequester(context));
      expect(error.code).toBe("CONTACT_REQUIRED");
      expect(error.details).toEqual({ reason: "actor_not_human" });
    }
  });

  it("refuses an author that is not a resolved contact", () => {
    const cases = [
      slackTurnContext({ actorPrincipal: "unknown", actorResolution: "missing_contact" }),
      slackTurnContext({ actorResolution: "missing_contact" }),
      // Metadata that names a contact the actor does not match is not trusted.
      slackTurnContext({ actor: { actorType: "contact", contactId: "contact_someone_else", rawSenderId: "U0LUIS" } }),
      createRuntimeContext({ kind: "turn-runtime", metadata: { contactId: "contact_luis" } }),
    ];
    for (const context of cases) {
      const error = captureError(() => resolveLinkRequester(context));
      expect(error.code).toBe("CONTACT_REQUIRED");
      expect(error.details).toEqual({ reason: "missing_contact" });
    }
  });

  it("returns the author of the message and where they asked", () => {
    const requester = resolveLinkRequester(slackTurnContext());
    expect(requester).toMatchObject({
      contactId: "contact_luis",
      actorPrincipal: "contact:contact_luis",
      platformUserId: "U0LUIS",
      displayName: "Luís Filipe",
      origin: {
        channel: "slack",
        accountId: "acme",
        chatId: "C0CHANNEL",
        threadId: "1712345678.000100",
        sourceMessageId: "1712345690.000200",
      },
      platformIdentity: {
        channel: "slack",
        accountId: "acme",
        platformUserId: "U0LUIS",
        platformIdentityId: "pi_luis",
      },
    });
  });
});

describe("requestIdentityLink", () => {
  it("sends the approval link only to the author, privately, and keeps it out of the result", async () => {
    const fake = createFakeConsole();
    fake.on((call) =>
      call.method === "POST" && call.path === "/api/cli/link/requests"
        ? {
            status: 201,
            body: { version: 1, status: "pending", request: requestPayload("pending"), approveUrl: APPROVE_URL },
          }
        : undefined,
    );
    const credentials = createMemoryCredentials();
    const { messenger, sent, linkRequests } = createFakeMessenger({ email: "luis@example.com", dmChatId: "D0LUIS" });

    const result = await requestIdentityLink(slackTurnContext(), linkDeps(fake, credentials, messenger));

    expect(result).toEqual({ success: true, status: "dm_sent", linked: false, expiresAt: "2026-10-09T12:10:00.000Z" });
    expect(JSON.stringify(result)).not.toContain("ravi_lr_secret_token");
    expect(fake.calls.find((call) => call.path === "/api/cli/link/requests")?.body).toEqual({
      contactId: "contact_luis",
      platformIdentities: {
        channel: "slack",
        accountId: "acme",
        platformUserId: "U0LUIS",
        platformIdentityId: "pi_luis",
      },
      requester: { displayName: "Luís Filipe" },
      expectedEmail: "luis@example.com",
    });

    // The core asks for one thing, channel-free: this link, to the author, privately.
    expect(linkRequests).toHaveLength(1);
    expect(linkRequests[0]?.route).toMatchObject({
      channel: "slack",
      recipient: "U0LUIS",
      origin: { chatId: "C0CHANNEL", threadId: "1712345678.000100" },
    });
    expect(linkRequests[0]?.request).toEqual({
      approveUrl: APPROVE_URL,
      displayName: "Luís Filipe",
      expiresInMinutes: 10,
    });

    // The (fake) adapter delivered it; the private chat it answered is what gets recorded.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toEqual({ channel: "slack", accountId: "acme", chatId: "U0LUIS" });
    expect(sent[0]?.privateLink).toBe(true);

    const local = getLocalLinkRequest("lr_1");
    expect(local).toMatchObject({
      status: "pending",
      contactId: "contact_luis",
      installationId: "ins_console",
      // Later private notes go where the adapter delivered privately, never to the shared chat.
      dm: { channel: "slack", accountId: "acme", chatId: "D0LUIS" },
      origin: { chatId: "C0CHANNEL", threadId: "1712345678.000100" },
    });
    expect(JSON.stringify(local)).not.toContain("ravi_lr_secret_token");
  });

  it("sends the link to the DM, as before, when the author asked in a DM", async () => {
    const fake = createFakeConsole();
    fake.on((call) =>
      call.method === "POST" && call.path === "/api/cli/link/requests"
        ? {
            status: 201,
            body: { version: 1, status: "pending", request: requestPayload("pending"), approveUrl: APPROVE_URL },
          }
        : undefined,
    );
    const { messenger, sent, linkRequests } = createFakeMessenger({ dmChatId: "D0LUIS" });
    const base = slackTurnContext();
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      source: { channel: "slack", accountId: "acme", chatId: "D0LUIS" },
      metadata: {
        ...base.metadata,
        actor: {
          ...(base.metadata as { actor: Record<string, unknown> }).actor,
          chatId: "D0LUIS",
          threadId: undefined,
        },
      },
    });

    await requestIdentityLink(context, linkDeps(fake, createMemoryCredentials(), messenger));

    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toEqual({ channel: "slack", accountId: "acme", chatId: "U0LUIS" });
    expect(linkRequests[0]?.route.origin).toEqual({ chatId: "D0LUIS" });
    expect(sent[0]?.text).toContain(APPROVE_URL);
  });

  it("reports an existing link without sending anything or creating a request", async () => {
    const fake = createFakeConsole();
    fake.on((call) =>
      call.method === "POST" && call.path === "/api/cli/link/requests"
        ? { body: { version: 1, status: "already_linked", binding: bindingPayload() } }
        : undefined,
    );
    const { messenger, sent } = createFakeMessenger();
    const context = slackTurnContext();

    const result = await requestIdentityLink(context, linkDeps(fake, createMemoryCredentials(), messenger));

    expect(result).toEqual({ success: true, status: "already_linked", linked: true });
    expect(sent).toHaveLength(0);
    expect(listPendingLocalLinkRequestsForContact("contact_luis")).toHaveLength(0);
    expect(readCachedActorBinding("contact_luis")?.consoleUserId).toBe("user_luis");
    expect(dbGetContext(context.contextId)?.metadata).toMatchObject({
      consoleUserId: "user_luis",
      consoleOrgId: "org_acme",
    });
  });

  it("keeps the turn's session name and source when it binds or clears the link mid-turn", async () => {
    const fake = createFakeConsole();
    fake.on((call) => {
      if (call.method === "POST" && call.path === "/api/cli/link/requests") {
        return { body: { version: 1, status: "already_linked", binding: bindingPayload() } };
      }
      if (call.method === "POST" && call.path === "/api/cli/link/unlink") {
        return { body: { binding: bindingPayload() } };
      }
      return undefined;
    });
    const { messenger } = createFakeMessenger();
    const deps = linkDeps(fake, createMemoryCredentials(), messenger);
    const source = { channel: "slack", accountId: "acme", chatId: "D0LUIS" };
    const base = slackTurnContext();
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionName: "main-dm-luis",
      source,
      metadata: base.metadata,
    });

    await requestIdentityLink(context, deps);
    const linked = dbGetContext(context.contextId);
    expect(linked?.sessionName).toBe("main-dm-luis");
    expect(linked?.source).toEqual(source);
    expect(linked?.metadata).toMatchObject({ consoleUserId: "user_luis", consoleOrgId: "org_acme" });

    await unlinkIdentity(context, deps);
    const unlinked = dbGetContext(context.contextId);
    expect(unlinked?.sessionName).toBe("main-dm-luis");
    expect(unlinked?.source).toEqual(source);
    expect(unlinked?.metadata?.consoleUserId).toBeUndefined();
  });

  it("cancels the Console request and fails clearly when the private message cannot be sent", async () => {
    const fake = createFakeConsole();
    fake.on((call) => {
      if (call.method === "POST" && call.path === "/api/cli/link/requests") {
        return {
          status: 201,
          body: { version: 1, status: "pending", request: requestPayload("pending"), approveUrl: APPROVE_URL },
        };
      }
      if (call.method === "DELETE" && call.path === "/api/cli/link/requests/lr_1") {
        return { body: { version: 1, request: requestPayload("cancelled"), binding: null } };
      }
      return undefined;
    });
    const { messenger } = createFakeMessenger({ fail: true });

    const error = await captureAsyncError(
      requestIdentityLink(slackTurnContext(), linkDeps(fake, createMemoryCredentials(), messenger)),
    );

    expect(error.code).toBe("LINK_DM_FAILED");
    expect(error.message).not.toContain("ravi_lr_secret_token");
    expect(error.message).not.toContain("U0LUIS");
    expect(fake.linkCalls()).toEqual(["POST /api/cli/link/requests", "DELETE /api/cli/link/requests/lr_1"]);
    expect(getLocalLinkRequest("lr_1")).toBeNull();
  });

  it("logs each private path's cause when the channel refused them all, then cancels", async () => {
    const fake = createFakeConsole();
    fake.on((call) => {
      if (call.method === "POST" && call.path === "/api/cli/link/requests") {
        return {
          status: 201,
          body: { version: 1, status: "pending", request: requestPayload("pending"), approveUrl: APPROVE_URL },
        };
      }
      if (call.method === "DELETE" && call.path === "/api/cli/link/requests/lr_1") {
        return { body: { version: 1, request: requestPayload("cancelled"), binding: null } };
      }
      return undefined;
    });
    const reasons = { ephemeral: "broker:authorization_denied", dm: "slack:cannot_dm_bot" };
    const { messenger } = createFakeMessenger({
      linkResult: { status: "refused", reasons, cause: new Error("refused on every private path") },
    });
    const warn = spyOn(Object.getPrototypeOf(logger) as { warn: (message: string, data?: unknown) => void }, "warn");
    try {
      const error = await captureAsyncError(
        requestIdentityLink(slackTurnContext(), linkDeps(fake, createMemoryCredentials(), messenger)),
      );

      expect(error.code).toBe("LINK_DM_FAILED");
      expect(warn).toHaveBeenCalledWith(
        "Link request DM failed",
        expect.objectContaining({ status: "refused", reasons }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("ravi_lr_secret_token");
      expect(fake.linkCalls()).toEqual(["POST /api/cli/link/requests", "DELETE /api/cli/link/requests/lr_1"]);
      expect(getLocalLinkRequest("lr_1")).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it("cancels the Console request when the local record cannot be written", async () => {
    const fake = createFakeConsole();
    fake.on((call) => {
      if (call.method === "POST" && call.path === "/api/cli/link/requests") {
        return {
          status: 201,
          body: { version: 1, status: "pending", request: requestPayload("pending"), approveUrl: APPROVE_URL },
        };
      }
      if (call.method === "DELETE" && call.path === "/api/cli/link/requests/lr_1") {
        return { body: { version: 1, request: requestPayload("cancelled"), binding: null } };
      }
      return undefined;
    });
    const { messenger } = createFakeMessenger({ dmChatId: "D0LUIS" });
    const send = messenger.send.bind(messenger);
    messenger.send = async (...args) => {
      const delivered = await send(...args);
      // The local table goes away after the DM, so recording the request fails.
      getDb().exec("DROP TABLE cloud_link_requests");
      return delivered;
    };

    await expect(
      requestIdentityLink(slackTurnContext(), linkDeps(fake, createMemoryCredentials(), messenger)),
    ).rejects.toThrow("cloud_link_requests");

    expect(fake.linkCalls()).toEqual(["POST /api/cli/link/requests", "DELETE /api/cli/link/requests/lr_1"]);
  });

  it("replaces the previous pending request when asked again", async () => {
    const fake = createFakeConsole();
    let next = 1;
    fake.on((call) =>
      call.method === "POST" && call.path === "/api/cli/link/requests"
        ? {
            status: 201,
            body: {
              version: 1,
              status: "pending",
              request: requestPayload("pending", { id: `lr_${next++}` }),
              approveUrl: APPROVE_URL,
            },
          }
        : undefined,
    );
    const { messenger, sent } = createFakeMessenger({ dmChatId: "D0LUIS" });
    const deps = linkDeps(fake, createMemoryCredentials(), messenger);

    await requestIdentityLink(slackTurnContext(), deps);
    await requestIdentityLink(slackTurnContext(), deps);

    expect(sent).toHaveLength(2);
    expect(getLocalLinkRequest("lr_1")?.status).toBe("cancelled");
    expect(listPendingLocalLinkRequestsForContact("contact_luis").map((request) => request.id)).toEqual(["lr_2"]);
  });

  it("does nothing for an author that is not a resolved contact", async () => {
    const fake = createFakeConsole();
    const { messenger, sent } = createFakeMessenger();
    const error = await captureAsyncError(
      requestIdentityLink(
        slackTurnContext({ actorPrincipal: "unknown", actorResolution: "missing_contact" }),
        linkDeps(fake, createMemoryCredentials(), messenger),
      ),
    );
    expect(error.code).toBe("CONTACT_REQUIRED");
    expect(fake.calls).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("refuses channels it cannot reach privately before calling the Console", async () => {
    const fake = createFakeConsole();
    const { messenger } = createFakeMessenger();
    const error = await captureAsyncError(
      requestIdentityLink(
        slackTurnContext(),
        linkDeps(fake, createMemoryCredentials(), messenger, {
          resolveAccount: (accountId) => ({ kind: "omni", accountId: accountId ?? "", instanceId: "omni-1" }),
        }),
      ),
    );
    expect(error.code).toBe("LINK_DM_UNSUPPORTED");
    expect(fake.calls).toHaveLength(0);
  });

  it("asks for ravi login when the daemon host has no Console session", async () => {
    const fake = createFakeConsole();
    const credentials = createMemoryCredentials();
    credentials.deleteCredentials();
    const { messenger } = createFakeMessenger();
    const error = await captureAsyncError(
      requestIdentityLink(slackTurnContext(), linkDeps(fake, credentials, messenger)),
    );
    expect(error.code).toBe("AUTH_REQUIRED");
  });

  it("adopts the Console's installation id for a session stored with a local one", async () => {
    const fake = createFakeConsole();
    fake.on((call) =>
      call.method === "POST" && call.path === "/api/cli/link/requests"
        ? { body: { version: 1, status: "already_linked", binding: bindingPayload() } }
        : undefined,
    );
    const credentials = createMemoryCredentials("ins_local_random");
    const { messenger } = createFakeMessenger();

    await requestIdentityLink(slackTurnContext(), linkDeps(fake, credentials, messenger));

    expect(credentials.current?.installationId).toBe("ins_console");
  });
});

describe("unlinkIdentity", () => {
  it("cancels pending requests, removes the Console link and clears the cache", async () => {
    const fake = createFakeConsole();
    fake.on((call) => {
      if (call.method === "POST" && call.path === "/api/cli/link/requests") {
        return {
          status: 201,
          body: { version: 1, status: "pending", request: requestPayload("pending"), approveUrl: APPROVE_URL },
        };
      }
      if (call.method === "DELETE" && call.path === "/api/cli/link/requests/lr_1") {
        return { body: { version: 1, request: requestPayload("cancelled"), binding: null } };
      }
      if (call.method === "POST" && call.path === "/api/cli/link/unlink") {
        return { body: { binding: bindingPayload() } };
      }
      return undefined;
    });
    const { messenger } = createFakeMessenger({ dmChatId: "D0LUIS" });
    const deps = linkDeps(fake, createMemoryCredentials(), messenger);
    await requestIdentityLink(slackTurnContext(), deps);
    writeCachedActorBinding({ ...bindingPayload(), platformIdentity: null });

    const result = await unlinkIdentity(slackTurnContext(), deps);

    expect(result).toEqual({ success: true, status: "unlinked", linked: false });
    expect(fake.calls.find((call) => call.path === "/api/cli/link/unlink")?.body).toEqual({
      contactId: "contact_luis",
    });
    expect(fake.linkCalls()).toContain("DELETE /api/cli/link/requests/lr_1");
    expect(getLocalLinkRequest("lr_1")?.status).toBe("cancelled");
    expect(readCachedActorBinding("contact_luis")).toBeNull();
  });

  it("reports not_linked when there was nothing to remove", async () => {
    const fake = createFakeConsole();
    fake.on((call) =>
      call.method === "POST" && call.path === "/api/cli/link/unlink" ? { body: { binding: null } } : undefined,
    );
    const { messenger } = createFakeMessenger();
    const result = await unlinkIdentity(slackTurnContext(), linkDeps(fake, createMemoryCredentials(), messenger));
    expect(result).toEqual({ success: true, status: "not_linked", linked: false });
  });
});

describe("identity core stays channel-free", () => {
  it("no identity-link source imports a Slack module or names a channel's private-delivery mechanics", async () => {
    const dir = new URL("./", import.meta.url);
    const sources = (await readdir(dir)).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.includes(".fixture."),
    );
    expect(sources).toContain("link-service.ts");
    expect(sources).toContain("link-dm.ts");
    for (const name of sources) {
      const source = await readFile(new URL(name, dir), "utf8");
      expect({ name, slackImport: /(?:from|import)\s*\(?\s*"[^"]*channels\/slack\//.test(source) }).toEqual({
        name,
        slackImport: false,
      });
      expect({
        name,
        mechanics:
          source.match(/ephemeral|postMessage|block ?kit|blocks|privateTo|startsWith\("D"\)|\]\(\$\{/i)?.[0] ?? null,
      }).toEqual({ name, mechanics: null });
    }
  });
});
