import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelConfig } from "../../router/router-db.js";
import { SensitiveUploadPathError } from "../../security/sensitive-upload-path.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { REMOVED_LINK_TEXT, upsertGuardedSession } from "../../knowledge/egress/guard.js";
import { getKnowledgeDbPath } from "../../knowledge/store/db.js";
import { resolveSlackMediaChannel, sendSlackMedia } from "./media.js";

function slackChannel(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    name: "hana-slack",
    provider: "slack",
    enabled: true,
    credentialConnection: "hana-slack-credentials",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("resolveSlackMediaChannel", () => {
  it("matches native Slack accounts by channel name or credential connection", () => {
    const channels = {
      hana: slackChannel(),
    };

    expect(resolveSlackMediaChannel(channels, "HANA-SLACK")?.name).toBe("hana-slack");
    expect(resolveSlackMediaChannel(channels, "hana-slack-credentials")?.name).toBe("hana-slack");
    expect(resolveSlackMediaChannel(channels, "missing")).toBeUndefined();
  });

  it("does not resolve a disabled Slack channel or a same-named WhatsApp channel", () => {
    const channels = {
      disabled: slackChannel({ enabled: false }),
      main: slackChannel({
        name: "main",
        provider: "whatsapp",
        credentialConnection: undefined,
      }),
    };

    expect(resolveSlackMediaChannel(channels, "hana-slack")).toBeUndefined();
    expect(resolveSlackMediaChannel(channels, "main")).toBeUndefined();
  });
});

describe("sendSlackMedia", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-media-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function uploadFetch(requests: Array<{ url: string; init?: RequestInit }>) {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      if (String(url).endsWith("/files.getUploadURLExternal")) {
        return Response.json({ ok: true, upload_url: "https://files.slack.test/upload/v1/ticket", file_id: "F123" });
      }
      if (String(url) === "https://files.slack.test/upload/v1/ticket") return new Response("OK - 3", { status: 200 });
      return Response.json({ ok: true, files: [{ id: "F123" }] });
    }) as typeof fetch;
  }

  async function sendWithCaption(requests: Array<{ url: string; init?: RequestInit }>, caption: string) {
    return sendSlackMedia(
      {
        accountId: "hana-slack",
        chatId: "C123",
        filePath: "/tmp/a.png",
        fileBytes: Buffer.from("png"),
        filename: "a.png",
        caption,
      },
      {
        channels: { hana: slackChannel() },
        resolveSecret: async () => ({ secret: JSON.stringify({ appToken: "xapp-test", botToken: "xoxb-test" }) }),
        fetchImpl: uploadFetch(requests),
        apiBaseUrl: "https://slack.test/api/",
      },
    );
  }

  it("removes an unmarked link from the caption of a Knowledge-guarded chat before uploading", async () => {
    upsertGuardedSession({
      sessionName: "s",
      agentId: "a",
      instanceId: "hana-slack",
      channel: "slack",
      chatId: "C123",
      normalizedChatId: "C123",
      contactId: "c",
      guardedUntil: Date.now() + 60_000,
    });
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    await sendWithCaption(requests, "veja https://acme.ravi.page/x");
    const completion = requests.find((request) => request.url.endsWith("/files.completeUploadExternal"));
    expect(new URLSearchParams(String(completion?.init?.body)).get("initial_comment")).toBe(
      `veja ${REMOVED_LINK_TEXT}`,
    );
  });

  it("rejects before any request leaves when the Knowledge guard cannot be read", async () => {
    writeFileSync(
      getKnowledgeDbPath(),
      "this is not a sqlite database, only bytes long enough to look like a header. ".repeat(80),
    );
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    await expect(sendWithCaption(requests, "veja https://acme.ravi.page/x")).rejects.toThrow(
      "Knowledge guard unavailable",
    );
    expect(requests).toEqual([]);
  });

  it("forwards explicit delivery authority and stops before transport access on denial", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-slack-media-"));
    const filePath = join(dir, "photo.png");
    writeFileSync(filePath, "png");
    const fetchImpl = mock(async () => Response.json({ ok: true })) as unknown as typeof fetch;
    const resolveSecret = mock(async () => {
      throw new Error("Credential authorization denied");
    });
    const authority = { kind: "internal-service", service: "slack-delivery" } as const;
    try {
      await expect(
        sendSlackMedia(
          { accountId: "hana-slack", chatId: "C123", filePath, filename: "photo.png" },
          { channels: { hana: slackChannel() }, resolveSecret, fetchImpl, authority },
        ),
      ).rejects.toThrow("Credential authorization denied");
      expect(resolveSecret).toHaveBeenCalledWith({
        provider: "slack",
        connection: "hana-slack-credentials",
        action: "files.getUploadURLExternal",
        authority,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a sensitive file before resolving credentials or touching the transport", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-slack-media-"));
    const env = join(dir, ".env");
    writeFileSync(env, "TOKEN=fixture-only");
    const original = join(dir, "notes.txt");
    writeFileSync(original, "x");
    const hardLink = join(dir, "innocent.png");
    linkSync(original, hardLink);
    const resolveSecret = mock(async () => ({ secret: "{}" }));
    const fetchImpl = mock(async () => Response.json({ ok: true })) as unknown as typeof fetch;
    try {
      for (const filePath of [env, hardLink, join(dir, "missing.png")]) {
        await expect(
          sendSlackMedia(
            { accountId: "hana-slack", chatId: "C123", filePath, filename: "x" },
            { channels: { hana: slackChannel() }, resolveSecret, fetchImpl },
          ),
        ).rejects.toBeInstanceOf(SensitiveUploadPathError);
      }
      expect(resolveSecret).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads bytes and completes a channel-thread share with a caption", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-slack-media-"));
    const filePath = join(dir, "sample.png");
    writeFileSync(filePath, Buffer.from("png-bytes"));
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      if (String(url).endsWith("/files.getUploadURLExternal")) {
        return Response.json({
          ok: true,
          upload_url: "https://files.slack.test/upload/v1/ticket",
          file_id: "F123",
        });
      }
      if (String(url) === "https://files.slack.test/upload/v1/ticket") {
        return new Response("OK - 9", { status: 200 });
      }
      if (String(url).endsWith("/files.completeUploadExternal")) {
        return Response.json({
          ok: true,
          files: [
            {
              id: "F123",
              shares: {
                public: {
                  C123: [{ ts: "1784000000.000100" }],
                },
              },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const result = await sendSlackMedia(
        {
          accountId: "hana-slack",
          chatId: "C123",
          threadId: "1783999999.000099",
          filePath,
          filename: "sample.png",
          caption: "caption",
        },
        {
          channels: { hana: slackChannel() },
          resolveSecret: async () => ({
            secret: JSON.stringify({ appToken: "xapp-test", botToken: "xoxb-test" }),
          }),
          fetchImpl,
          apiBaseUrl: "https://slack.test/api/",
        },
      );

      expect(result).toMatchObject({
        transport: "slack-native",
        provider: "slack",
        success: true,
        status: "sent",
        fileId: "F123",
        messageId: "1784000000.000100",
      });
      expect(requests.map((request) => request.url)).toEqual([
        "https://slack.test/api/files.getUploadURLExternal",
        "https://files.slack.test/upload/v1/ticket",
        "https://slack.test/api/files.completeUploadExternal",
      ]);

      const uploadUrlBody = new URLSearchParams(String(requests[0]?.init?.body));
      expect(uploadUrlBody.get("filename")).toBe("sample.png");
      expect(uploadUrlBody.get("length")).toBe("9");
      expect(requests[1]?.init?.body).toEqual(Buffer.from("png-bytes"));

      const completionBody = new URLSearchParams(String(requests[2]?.init?.body));
      expect(JSON.parse(completionBody.get("files") ?? "[]")).toEqual([{ id: "F123", title: "sample.png" }]);
      expect(completionBody.get("channel_id")).toBe("C123");
      expect(completionBody.get("thread_ts")).toBe("1783999999.000099");
      expect(completionBody.get("initial_comment")).toBe("caption");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces Slack API errors without falling back to Omni", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-slack-media-"));
    const filePath = join(dir, "sample.pdf");
    writeFileSync(filePath, "pdf");

    try {
      await expect(
        sendSlackMedia(
          {
            accountId: "hana-slack",
            chatId: "C123",
            filePath,
            filename: "sample.pdf",
          },
          {
            channels: { hana: slackChannel() },
            resolveSecret: async () => ({
              secret: JSON.stringify({ appToken: "xapp-test", botToken: "xoxb-test" }),
            }),
            fetchImpl: (async () => Response.json({ ok: false, error: "missing_scope" })) as unknown as typeof fetch,
          },
        ),
      ).rejects.toThrow("Slack files.getUploadURLExternal failed: missing_scope");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
