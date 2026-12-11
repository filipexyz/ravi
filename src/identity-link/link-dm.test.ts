import { describe, expect, it } from "bun:test";
import type { OutboundAccountResolution } from "../channels/account-resolution.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import type { LinkRequester } from "../cloud-auth/link-identity.js";
import { slackNative } from "./fake-console.fixture.js";
import { SLACK_LINK_OPEN_ACTION_ID } from "../channels/slack/link-open.js";
import { CredentialBrokerError } from "../credentials/errors.js";
import type { ChannelConfig } from "../router/router-db.js";
import {
  createChannelLinkMessenger,
  LinkDeliveryError,
  type LinkDmRoute,
  linkRequestDmText,
  resolveLinkDmRoute,
} from "./link-dm.js";

const omni = (accountId: string | undefined): OutboundAccountResolution => ({
  kind: "omni",
  accountId: accountId ?? "",
  instanceId: "omni-1",
});

function requester(origin: LinkRequester["origin"], platformUserId: string | null): LinkRequester {
  return {
    contactId: "contact_luis",
    actorPrincipal: "contact:contact_luis",
    platformUserId,
    platformIdentityId: null,
    displayName: "Luís",
    origin,
    platformIdentity: null,
  };
}

function unsupported(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof CloudAuthError ? error.code : undefined;
  }
  return undefined;
}

describe("resolveLinkDmRoute", () => {
  it("reaches the Slack author privately: in place for them alone, never the channel publicly", () => {
    const route = resolveLinkDmRoute(
      requester({ channel: "slack", accountId: "acme", chatId: "C0CHANNEL", threadId: "1.2" }, "U0LUIS"),
      slackNative,
    );
    expect(route).toEqual({
      channel: "slack",
      accountId: "acme",
      recipient: "U0LUIS",
      slackUserId: "U0LUIS",
      askedIn: { chatId: "C0CHANNEL", threadId: "1.2" },
    });
  });

  it("refuses Slack without the native adapter or without a person as sender", () => {
    const origin = { channel: "slack", accountId: "acme", chatId: "C0CHANNEL" };
    expect(unsupported(() => resolveLinkDmRoute(requester(origin, "U0LUIS"), omni))).toBe("LINK_DM_UNSUPPORTED");
    expect(unsupported(() => resolveLinkDmRoute(requester(origin, "B0BOT"), slackNative))).toBe("LINK_DM_UNSUPPORTED");
    expect(unsupported(() => resolveLinkDmRoute(requester(origin, null), slackNative))).toBe("LINK_DM_UNSUPPORTED");
  });

  it("marks the WhatsApp sender's own number from a group as starting a chat, and answers in place in a direct chat", () => {
    const fromGroup = resolveLinkDmRoute(
      requester({ channel: "whatsapp", accountId: "wa-main", chatId: "group:120363000000000000" }, "5511999999999"),
      omni,
    );
    expect(fromGroup).toEqual({
      channel: "whatsapp",
      accountId: "wa-main",
      recipient: "5511999999999",
      startsConversation: true,
    });

    const fromDm = resolveLinkDmRoute(
      requester({ channel: "whatsapp", accountId: "wa-main", chatId: "5511999999999@s.whatsapp.net" }, "5511999999999"),
      omni,
    );
    expect(fromDm.recipient).toBe("5511999999999@s.whatsapp.net");
    expect(fromDm.startsConversation).toBeUndefined();
  });

  it("never targets a WhatsApp group", () => {
    const route = requester(
      { channel: "whatsapp", accountId: "wa-main", chatId: "120363000000000000@g.us" },
      "120363@g.us",
    );
    expect(unsupported(() => resolveLinkDmRoute(route, omni))).toBe("LINK_DM_UNSUPPORTED");
  });

  it("refuses channels without private delivery", () => {
    const route = requester({ channel: "telegram", accountId: "tg", chatId: "-100123" }, "42");
    expect(unsupported(() => resolveLinkDmRoute(route, omni))).toBe("LINK_DM_UNSUPPORTED");
  });
});

describe("linkRequestDmText", () => {
  it("hides the URL behind a label on Slack and shows it bare on WhatsApp", () => {
    const input = { approveUrl: "https://console.example/link/t", displayName: "Luís Filipe", expiresInMinutes: 10 };
    const slack = linkRequestDmText({ ...input, channel: "slack" });
    const whatsapp = linkRequestDmText({ ...input, channel: "whatsapp" });
    expect(slack).toStartWith("Oi, Luís!");
    expect(slack).toContain("[Abrir e aprovar o vínculo](https://console.example/link/t)");
    expect(whatsapp).toContain("\n\nhttps://console.example/link/t\n\n");
    expect(whatsapp).toContain("vale por 10 minutos e funciona uma vez");
  });
});

describe("createChannelLinkMessenger.sendLinkRequest on Slack, asked in a shared channel", () => {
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
    recipient: "U0ISRAEL",
    slackUserId: "U0ISRAEL",
    askedIn: { chatId: "C0REUNIAO", threadId: "1783999999.000099" },
  };
  const request = {
    approveUrl: "https://console.example/link/ravi_lr_secret",
    displayName: "Israel Nunes",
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
    const landed = await createChannelLinkMessenger(transport(slack.fetchImpl)).sendLinkRequest(route, request);

    expect(slack.requests.map((entry) => entry.method)).toEqual(["chat.postEphemeral"]);
    const body = slack.requests[0]!.body;
    expect(body.get("channel")).toBe("C0REUNIAO");
    expect(body.get("thread_ts")).toBe("1783999999.000099");
    // Only the person who asked sees it: someone else in the channel never receives the button.
    expect(body.get("user")).toBe("U0ISRAEL");
    expect(body.get("text")).not.toContain("ravi_lr_secret");
    expect(body.get("blocks")).toContain('"url":"https://console.example/link/ravi_lr_secret"');
    expect(body.get("blocks")).toContain(`"action_id":"${SLACK_LINK_OPEN_ACTION_ID}"`);
    // Later private notes go to the person's DM, never to the shared channel.
    expect(landed.chatId).toBe("U0ISRAEL");
  });

  it("falls back to the person's DM when Slack refuses the ephemeral message", async () => {
    const log: string[] = [];
    const slack = fakeSlack(
      (method) =>
        method === "chat.postEphemeral"
          ? { ok: false, error: "user_not_in_channel" }
          : { ok: true, channel: "D0ISRAEL", ts: "1784000000.000300" },
      log,
    );
    const landed = await createChannelLinkMessenger(transport(slack.fetchImpl, [], log)).sendLinkRequest(
      route,
      request,
    );

    expect(slack.requests.map((entry) => entry.method)).toEqual(["chat.postEphemeral", "chat.postMessage"]);
    expect(slack.requests[1]!.body.get("channel")).toBe("U0ISRAEL");
    // The DM is authorized as a DM (chat.postMessage) before it is posted, not on the ephemeral's grant.
    expect(log).toEqual([
      "authorize:chat.postEphemeral",
      "post:chat.postEphemeral",
      "authorize:chat.postMessage",
      "post:chat.postMessage",
    ]);
    expect(landed.chatId).toBe("D0ISRAEL");
  });

  it("still sends the DM when the broker refuses the ephemeral and allows the DM", async () => {
    const log: string[] = [];
    const slack = fakeSlack(() => ({ ok: true, channel: "D0ISRAEL", ts: "1784000000.000300" }), log);
    const landed = await createChannelLinkMessenger(
      transport(slack.fetchImpl, ["chat.postEphemeral"], log),
    ).sendLinkRequest(route, request);

    expect(log).toEqual(["authorize:chat.postEphemeral", "authorize:chat.postMessage", "post:chat.postMessage"]);
    expect(slack.requests[0]!.body.get("channel")).toBe("U0ISRAEL");
    expect(landed.chatId).toBe("D0ISRAEL");
  });

  it("does not post the DM when the broker refuses it, and says why each path failed", async () => {
    const log: string[] = [];
    const slack = fakeSlack(() => ({ ok: false, error: "user_not_in_channel" }), log);
    const error = await createChannelLinkMessenger(transport(slack.fetchImpl, ["chat.postMessage"], log))
      .sendLinkRequest(route, request)
      .catch((caught: unknown) => caught);

    expect(log).toEqual(["authorize:chat.postEphemeral", "post:chat.postEphemeral", "authorize:chat.postMessage"]);
    expect(error).toBeInstanceOf(LinkDeliveryError);
    expect((error as LinkDeliveryError).attempts).toEqual({
      ephemeral: "slack:user_not_in_channel",
      dm: "broker:authorization_denied",
    });
  });

  it("throws with both Slack causes when neither path takes the card, and never posts to the channel", async () => {
    const slack = fakeSlack((method) =>
      method === "chat.postEphemeral"
        ? { ok: false, error: "channel_not_found" }
        : { ok: false, error: "cannot_dm_bot" },
    );
    const error = await createChannelLinkMessenger(transport(slack.fetchImpl))
      .sendLinkRequest(route, request)
      .catch((caught: unknown) => caught);

    expect((error as LinkDeliveryError).attempts).toEqual({
      ephemeral: "slack:channel_not_found",
      dm: "slack:cannot_dm_bot",
    });
    // The causes are codes only: no URL or message text reaches the log.
    expect(JSON.stringify((error as LinkDeliveryError).attempts)).not.toContain("ravi_lr_secret");
    // No public post in the shared channel: chat.postMessage only ever targeted the person's DM.
    expect(
      slack.requests.filter((entry) => entry.method === "chat.postMessage").map((entry) => entry.body.get("channel")),
    ).toEqual(["U0ISRAEL"]);
  });

  it("answers a private message with the text link in that DM, as before", async () => {
    const slack = fakeSlack(() => ({ ok: true, channel: "D0ISRAEL", ts: "1784000000.000400" }));
    const { askedIn: _askedIn, ...dmRoute } = route;
    const landed = await createChannelLinkMessenger(transport(slack.fetchImpl)).sendLinkRequest(dmRoute, request);

    expect(slack.requests.map((entry) => entry.method)).toEqual(["chat.postMessage"]);
    expect(slack.requests[0]!.body.get("channel")).toBe("U0ISRAEL");
    expect(slack.requests[0]!.body.get("unfurl_links")).toBe("false");
    expect(landed.chatId).toBe("D0ISRAEL");
  });
});

describe("resolveLinkDmRoute on Slack", () => {
  it("keeps the shared channel and thread to show the link in place, but not for a DM", () => {
    const fromChannel = resolveLinkDmRoute(
      requester({ channel: "slack", accountId: "acme", chatId: "C0CHANNEL", threadId: "1.2" }, "U0LUIS"),
      slackNative,
    );
    expect(fromChannel.askedIn).toEqual({ chatId: "C0CHANNEL", threadId: "1.2" });
    const fromDm = resolveLinkDmRoute(
      requester({ channel: "slack", accountId: "acme", chatId: "D0LUIS" }, "U0LUIS"),
      slackNative,
    );
    expect(fromDm.askedIn).toBeUndefined();
  });
});
