import { describe, expect, it } from "bun:test";
import { CredentialBrokerError } from "../../credentials/errors.js";
import type { LinkDmRoute } from "../../identity-link/link-dm.js";
import type { ChannelConfig } from "../../router/router-db.js";
import { SLACK_LINK_OPEN_ACTION_ID } from "./link-open.js";
import { createSlackLinkAdapter } from "./link-request.js";

describe("Slack link adapter, asked in a shared channel", () => {
  const channels = {
    acme: {
      name: "acme",
      provider: "slack",
      enabled: true,
      credentialConnection: "acme-credentials",
      createdAt: 1,
      updatedAt: 1,
    } as ChannelConfig,
  };
  const secret = { secret: JSON.stringify({ appToken: "xapp-test", botToken: "xoxb-test" }) };
  /** Records the broker action asked before each call; `deny` refuses that action like the broker does. */
  function transport(fetchImpl: typeof fetch, deny: string[] = [], log: string[] = []) {
    return {
      channels,
      resolveSecret: async (input: { action: string }) => {
        log.push(`authorize:${input.action}`);
        if (deny.includes(input.action)) {
          throw new CredentialBrokerError("authorization_denied", "Credential provider authorization denied.");
        }
        return secret;
      },
      fetchImpl,
      apiBaseUrl: "https://slack.test/api/",
    };
  }
  const route: LinkDmRoute = {
    channel: "slack",
    accountId: "acme",
    recipient: "U0PESSOA1",
    origin: { chatId: "C0REUNIAO", threadId: "1783999999.000099" },
  };
  const request = {
    approveUrl: "https://console.example/link/ravi_lr_secret",
    displayName: "Pessoa Exemplo",
    expiresInMinutes: 10,
  };

  function fakeSlack(answer: (method: string, body: URLSearchParams) => Record<string, unknown>, log: string[] = []) {
    const requests: Array<{ method: string; body: URLSearchParams }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      const body = new URLSearchParams(String(init?.body));
      requests.push({ method, body });
      log.push(`post:${method}`);
      return Response.json(answer(method, body));
    }) as typeof fetch;
    return { requests, fetchImpl };
  }

  it("shows the card in the channel to the person who asked only, with the URL only in the button", async () => {
    const slack = fakeSlack(() => ({ ok: true, message_ts: "1784000000.000200" }));
    const landed = await createSlackLinkAdapter(transport(slack.fetchImpl)).sendLinkRequest(route, request);

    expect(slack.requests.map((entry) => entry.method)).toEqual(["chat.postEphemeral"]);
    const body = slack.requests[0]!.body;
    expect(body.get("channel")).toBe("C0REUNIAO");
    expect(body.get("thread_ts")).toBe("1783999999.000099");
    // Only the person who asked sees it: someone else in the channel never receives the button.
    expect(body.get("user")).toBe("U0PESSOA1");
    expect(body.get("text")).not.toContain("ravi_lr_secret");
    expect(body.get("blocks")).toContain('"url":"https://console.example/link/ravi_lr_secret"');
    expect(body.get("blocks")).toContain(`"action_id":"${SLACK_LINK_OPEN_ACTION_ID}"`);
    // Later private notes go to the person's DM, never to the shared channel.
    expect(landed).toEqual({ status: "delivered", chatId: "U0PESSOA1" });
  });

  it("falls back to the person's DM when Slack refuses the ephemeral message", async () => {
    const log: string[] = [];
    const slack = fakeSlack(
      (method) =>
        method === "chat.postEphemeral"
          ? { ok: false, error: "user_not_in_channel" }
          : { ok: true, channel: "D0PESSOA1", ts: "1784000000.000300" },
      log,
    );
    const landed = await createSlackLinkAdapter(transport(slack.fetchImpl, [], log)).sendLinkRequest(route, request);

    expect(slack.requests.map((entry) => entry.method)).toEqual(["chat.postEphemeral", "chat.postMessage"]);
    expect(slack.requests[1]!.body.get("channel")).toBe("U0PESSOA1");
    // The DM is authorized as a DM (chat.postMessage) before it is posted, not on the ephemeral's grant.
    expect(log).toEqual([
      "authorize:chat.postEphemeral",
      "post:chat.postEphemeral",
      "authorize:chat.postMessage",
      "post:chat.postMessage",
    ]);
    expect(landed).toEqual({ status: "delivered", chatId: "D0PESSOA1" });
  });

  it("still sends the DM when the broker refuses the ephemeral and allows the DM", async () => {
    const log: string[] = [];
    const slack = fakeSlack(() => ({ ok: true, channel: "D0PESSOA1", ts: "1784000000.000300" }), log);
    const landed = await createSlackLinkAdapter(
      transport(slack.fetchImpl, ["chat.postEphemeral"], log),
    ).sendLinkRequest(route, request);

    expect(log).toEqual(["authorize:chat.postEphemeral", "authorize:chat.postMessage", "post:chat.postMessage"]);
    expect(slack.requests[0]!.body.get("channel")).toBe("U0PESSOA1");
    expect(landed).toEqual({ status: "delivered", chatId: "D0PESSOA1" });
  });

  it("does not post the DM when the broker refuses it, and says why each path failed", async () => {
    const log: string[] = [];
    const slack = fakeSlack(() => ({ ok: false, error: "user_not_in_channel" }), log);
    const result = await createSlackLinkAdapter(transport(slack.fetchImpl, ["chat.postMessage"], log)).sendLinkRequest(
      route,
      request,
    );

    expect(log).toEqual(["authorize:chat.postEphemeral", "post:chat.postEphemeral", "authorize:chat.postMessage"]);
    expect(result).toMatchObject({
      status: "refused",
      reasons: { ephemeral: "slack:user_not_in_channel", dm: "broker:authorization_denied" },
    });
  });

  it("refuses with both Slack causes when neither path takes the card, and never posts to the channel", async () => {
    const slack = fakeSlack((method) =>
      method === "chat.postEphemeral"
        ? { ok: false, error: "channel_not_found" }
        : { ok: false, error: "cannot_dm_bot" },
    );
    const result = await createSlackLinkAdapter(transport(slack.fetchImpl)).sendLinkRequest(route, request);

    expect(result.status).toBe("refused");
    const reasons = result.status === "delivered" ? null : result.reasons;
    expect(reasons).toEqual({ ephemeral: "slack:channel_not_found", dm: "slack:cannot_dm_bot" });
    // The causes are codes only: no URL or message text reaches the log.
    expect(JSON.stringify(reasons)).not.toContain("ravi_lr_secret");
    // No public post in the shared channel: chat.postMessage only ever targeted the person's DM.
    expect(
      slack.requests.filter((entry) => entry.method === "chat.postMessage").map((entry) => entry.body.get("channel")),
    ).toEqual(["U0PESSOA1"]);
  });

  it("answers a private message with the text link in that DM, as before", async () => {
    const slack = fakeSlack(() => ({ ok: true, channel: "D0PESSOA1", ts: "1784000000.000400" }));
    const dmRoute: LinkDmRoute = { ...route, origin: { chatId: "D0PESSOA1" } };
    const landed = await createSlackLinkAdapter(transport(slack.fetchImpl)).sendLinkRequest(dmRoute, request);

    expect(slack.requests.map((entry) => entry.method)).toEqual(["chat.postMessage"]);
    expect(slack.requests[0]!.body.get("channel")).toBe("U0PESSOA1");
    expect(slack.requests[0]!.body.get("unfurl_links")).toBe("false");
    expect(slack.requests[0]!.body.get("blocks") ?? slack.requests[0]!.body.get("text")).toContain(
      "Abrir e aprovar o vínculo",
    );
    expect(landed).toEqual({ status: "delivered", chatId: "D0PESSOA1" });
  });
});

describe("Slack link adapter, answering a private message", () => {
  it("sends the text link to the person even when they asked in a shared chat", async () => {
    const requests: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      requests.push(String(url).split("/").pop() ?? "");
      return Response.json({ ok: true, channel: "D0PESSOA1", ts: "1784000000.000500" });
    }) as typeof fetch;
    const adapter = createSlackLinkAdapter({
      channels: {
        acme: {
          name: "acme",
          provider: "slack",
          enabled: true,
          credentialConnection: "acme-credentials",
          createdAt: 1,
          updatedAt: 1,
        } as ChannelConfig,
      },
      resolveSecret: async () => ({ secret: JSON.stringify({ appToken: "xapp-test", botToken: "xoxb-test" }) }),
      fetchImpl,
      apiBaseUrl: "https://slack.test/api/",
    });
    const result = await adapter.sendLinkRequest(
      { channel: "slack", accountId: "acme", recipient: "U0PESSOA1", origin: { chatId: "C0REUNIAO" } },
      { approveUrl: "https://console.example/link/t", displayName: null, expiresInMinutes: 10, answeringDm: true },
    );
    expect(requests).toEqual(["chat.postMessage"]);
    expect(result).toEqual({ status: "delivered", chatId: "D0PESSOA1" });
  });
});
