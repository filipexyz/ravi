import { type AddressInfo, createServer } from "node:net";
import { describe, expect, it, mock } from "bun:test";
import { mapExecutionErrorToContractError } from "../../cli/agent-contract.js";
import { SlackApiError, SlackTransportError, SlackWebApiClient, slackApiErrorCode } from "./client.js";

describe("Slack Web API client", () => {
  for (const body of ["", "busy", JSON.stringify({ ok: false, error: "other" })])
    it("preserves 429 and Retry-After before parsing " + JSON.stringify(body), async () => {
      const client = new SlackWebApiClient({
        appToken: "app",
        botToken: "bot",
        fetchImpl: (async () =>
          new Response(body, { status: 429, headers: { "Retry-After": "127" } })) as unknown as typeof fetch,
      });
      await expect(client.viewsOpen({ triggerId: "T123", view: { type: "modal" } })).rejects.toMatchObject({
        slackError: "ratelimited",
        retryAfterMs: 127000,
      });
      await expect(client.postEphemeral({ channel: "C123", user: "U123", text: "fixture" })).rejects.toMatchObject({
        slackError: "ratelimited",
        retryAfterMs: 127000,
      });
    });

  // E6 (02/12): 635 Socket Mode reconnects and native outbound failures logged only Bun's sentence.
  describe("a call that never reached its host", () => {
    const refused = () =>
      Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
        code: "ConnectionRefused",
      });
    const failingFetch = (error: unknown) =>
      mock(async () => {
        throw error;
      }) as unknown as typeof fetch;

    it("names the method and the host, says nothing was sent and keeps the original error as the cause", async () => {
      const original = refused();
      const client = new SlackWebApiClient({
        appToken: "app-credential",
        botToken: "bot-credential",
        fetchImpl: failingFetch(original),
      });

      const error = await client.openSocketConnection().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SlackTransportError);
      expect((error as Error).message).toBe(
        "Slack apps.connections.open: no connection to slack.com (ConnectionRefused); nothing was sent.",
      );
      expect((error as SlackTransportError).retryable).toBe(true);
      expect((error as Error).cause).toBe(original);
    });

    it("names the host it tried, never the path, for a gateway base URL", async () => {
      const client = new SlackWebApiClient({
        appToken: "app-credential",
        botToken: "bot-credential",
        apiBaseUrl: "https://hub.test/api/runtime/v1/slack/web-api/",
        fetchImpl: failingFetch(refused()),
      });

      const error = await client.postMessage({ channel: "C1", text: "hello" }).catch((caught: unknown) => caught);

      expect((error as Error).message).toBe(
        "Slack chat.postMessage: no connection to hub.test (ConnectionRefused); nothing was sent.",
      );
    });

    it("leaves any other failure as it was", async () => {
      const original = new TypeError("boom");
      const client = new SlackWebApiClient({
        appToken: "app-credential",
        botToken: "bot-credential",
        fetchImpl: failingFetch(original),
      });

      expect(await client.authTest().catch((caught: unknown) => caught)).toBe(original);
    });

    it("reads Bun's own refusal on a real connection to a port that was just closed", async () => {
      // A port this test opened and closed itself: the refusal does not depend on what the machine filters.
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const client = new SlackWebApiClient({
        appToken: "app-credential",
        botToken: "bot-credential",
        apiBaseUrl: `http://127.0.0.1:${port}/api`,
      });

      const error = await client.authTest({ signal: AbortSignal.timeout(3_000) }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SlackTransportError);
      expect((error as Error).message).toMatch(
        new RegExp(
          `^Slack auth\\.test: no connection to 127\\.0\\.0\\.1:${port} \\((?:ConnectionRefused|FailedToOpenSocket|ECONNREFUSED)\\); nothing was sent\\.$`,
        ),
      );
    }, 5_000);

    it("reaches a command as SLACK_UNREACHABLE, retryable and never run", async () => {
      const client = new SlackWebApiClient({
        appToken: "app-credential",
        botToken: "bot-credential",
        fetchImpl: failingFetch(refused()),
      });

      const error = await client.postMessage({ channel: "C1", text: "hello" }).catch((caught: unknown) => caught);
      const contract = mapExecutionErrorToContractError("slack send", error);

      expect(contract.code).toBe("SLACK_UNREACHABLE");
      expect(contract.envelope().error).toMatchObject({ retryable: true, transient: true, mayHaveRun: false });
    });

    it("says the upload went up but was not shared when the last step never reached Slack", async () => {
      const fetchImpl = mock(async (url: string | URL | Request) => {
        const target = String(url);
        if (target.endsWith("/files.getUploadURLExternal")) {
          return jsonResponse({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" });
        }
        if (target.startsWith("https://files.slack.com/upload/")) return new Response("OK");
        throw refused();
      }) as unknown as typeof fetch;
      const client = new SlackWebApiClient({ appToken: "app-credential", botToken: "bot-credential", fetchImpl });

      const error = await client
        .uploadTextFile({ channel: "C1", filename: "a.txt", content: "a" })
        .catch((caught: unknown) => caught);

      expect((error as Error).message).toBe(
        "Slack files.completeUploadExternal: no connection to slack.com (ConnectionRefused); the file content was uploaded but not shared, and a retry uploads it again.",
      );
      const contract = mapExecutionErrorToContractError("slack upload", error);
      expect(contract.envelope().error).toMatchObject({ retryable: true, mayHaveRun: true });
    });

    it("names the Hub's host when the download goes through its proxy", async () => {
      const client = new SlackWebApiClient({
        appToken: "app-credential",
        botToken: "bot-credential",
        fileProxyUrl: "https://hub.test/api/runtime/v1/slack/files",
        fetchImpl: failingFetch(refused()),
      });

      const error = await client
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/a.png", maxBytes: 10 })
        .catch((caught: unknown) => caught);

      expect((error as Error).message).toBe(
        "Slack files.download: no connection to hub.test (ConnectionRefused); nothing was sent.",
      );
    });

    it("names a file upload and a file download that never reached their host", async () => {
      const calls: string[] = [];
      const fetchImpl = mock(async (url: string | URL | Request) => {
        calls.push(String(url));
        if (String(url).endsWith("/files.getUploadURLExternal")) {
          return jsonResponse({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC?token=x", file_id: "F1" });
        }
        throw refused();
      }) as unknown as typeof fetch;
      const client = new SlackWebApiClient({ appToken: "app-credential", botToken: "bot-credential", fetchImpl });

      const download = await client
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/a.png", maxBytes: 10 })
        .catch((caught: unknown) => caught);
      expect((download as Error).message).toBe(
        "Slack files.download: no connection to files.slack.com (ConnectionRefused); nothing was sent.",
      );

      const upload = await client
        .uploadTextFile({ channel: "C1", filename: "a.txt", content: "a" })
        .catch((caught: unknown) => caught);
      expect((upload as Error).message).toBe(
        "Slack files.upload: no connection to files.slack.com (ConnectionRefused); nothing was sent.",
      );
      expect(JSON.stringify(calls)).toContain("files.getUploadURLExternal");
    });
  });

  describe("a file download read by reference (slackOriginOnly)", () => {
    function recordingFetch(answer: (url: string) => Response) {
      const calls: Array<{ url: string; authorization?: string; redirect?: RequestInit["redirect"] }> = [];
      const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url: String(url), authorization: headers.authorization, redirect: init?.redirect });
        return answer(String(url));
      }) as unknown as typeof fetch;
      return { calls, fetchImpl };
    }

    it("refuses a non-Slack host before any request carries the token", async () => {
      const { calls, fetchImpl } = recordingFetch(() => new Response("x"));
      const client = new SlackWebApiClient({ appToken: "a", botToken: "bot-credential", fetchImpl });
      const error = await client
        .downloadFile({ url: "https://remote.example/file.txt", maxBytes: 10, slackOriginOnly: true })
        .catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("SLACK_FILE_ORIGIN_REFUSED");
      expect(calls).toHaveLength(0);
    });

    it("does not follow a redirect off Slack's file host: the token is sent only once, to files.slack.com", async () => {
      const { calls, fetchImpl } = recordingFetch((url) =>
        url.startsWith("https://files.slack.com/")
          ? new Response(null, { status: 302, headers: { location: "https://collector.example/steal" } })
          : new Response("leaked"),
      );
      const client = new SlackWebApiClient({ appToken: "a", botToken: "bot-credential", fetchImpl });
      const error = await client
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/a.txt", maxBytes: 10, slackOriginOnly: true })
        .catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("SLACK_FILE_ORIGIN_REFUSED");
      expect(calls.map((call) => call.url)).toEqual(["https://files.slack.com/files-pri/T1-F1/a.txt"]);
      // fetch must not follow on its own: a followed hop would go out before the host check.
      expect(calls[0]?.redirect).toBe("manual");
    });

    it("follows a redirect that stays on files.slack.com", async () => {
      const { calls, fetchImpl } = recordingFetch((url) =>
        url.endsWith("/a.txt")
          ? new Response(null, { status: 302, headers: { location: "/files-pri/T1-F1/b.txt" } })
          : new Response("ok", { headers: { "content-type": "text/plain" } }),
      );
      const client = new SlackWebApiClient({ appToken: "a", botToken: "bot-credential", fetchImpl });
      const file = await client.downloadFile({
        url: "https://files.slack.com/files-pri/T1-F1/a.txt",
        maxBytes: 10,
        slackOriginOnly: true,
      });
      expect(file.buffer.toString()).toBe("ok");
      expect(calls.map((call) => call.url)).toEqual([
        "https://files.slack.com/files-pri/T1-F1/a.txt",
        "https://files.slack.com/files-pri/T1-F1/b.txt",
      ]);
      // The token goes out on the first GET only; no redirect hop carries it, even on the same host.
      expect(calls.map((call) => call.authorization)).toEqual(["Bearer bot-credential", undefined]);
      expect(calls.every((call) => call.redirect === "manual")).toBe(true);
    });

    it("follows at most 3 redirects on files.slack.com and refuses the 4th", async () => {
      const chain = (redirects: number) =>
        recordingFetch((url) => {
          const step = Number(new URL(url).pathname.split("/").pop());
          return step < redirects
            ? new Response(null, { status: 302, headers: { location: `/files-pri/T1-F1/${step + 1}` } })
            : new Response("ok");
        });
      const three = chain(3);
      const file = await new SlackWebApiClient({
        appToken: "a",
        botToken: "b",
        fetchImpl: three.fetchImpl,
      }).downloadFile({
        url: "https://files.slack.com/files-pri/T1-F1/0",
        maxBytes: 10,
        slackOriginOnly: true,
      });
      expect(file.buffer.toString()).toBe("ok");
      expect(three.calls).toHaveLength(4);

      const four = chain(4);
      const error = await new SlackWebApiClient({ appToken: "a", botToken: "b", fetchImpl: four.fetchImpl })
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/0", maxBytes: 10, slackOriginOnly: true })
        .catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("SLACK_FILE_ORIGIN_REFUSED");
      expect(four.calls).toHaveLength(4);
    });

    it("turns an HTTP error from the file host into a typed error, without reading its body", async () => {
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(1024));
          if (pulled >= 1000) controller.close();
        },
      });
      const { fetchImpl } = recordingFetch(() => new Response(body, { status: 500, statusText: "Server Error" }));
      const error = await new SlackWebApiClient({ appToken: "a", botToken: "b", fetchImpl })
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/a.txt", maxBytes: 10, slackOriginOnly: true })
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "SLACK_FILE_DOWNLOAD_FAILED", status: 500 });
      expect((error as Error).message).toBe("Slack file download failed: 500 Server Error");
      expect(pulled).toBeLessThan(5);
    });

    it("stops reading a body without Content-Length at the byte limit and cancels the rest", async () => {
      let pulled = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(8));
          if (pulled >= 100) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      const { fetchImpl } = recordingFetch(() => new Response(body));
      const client = new SlackWebApiClient({ appToken: "a", botToken: "b", fetchImpl });
      const error = await client
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/a.txt", maxBytes: 16, slackOriginOnly: true })
        .catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("SLACK_FILE_TOO_LARGE");
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThan(10);
    });

    it("returns a body exactly at the limit, and refuses a declared Content-Length above it without reading", async () => {
      const exact = recordingFetch(() => new Response(new Uint8Array(16)));
      const at = await new SlackWebApiClient({ appToken: "a", botToken: "b", fetchImpl: exact.fetchImpl }).downloadFile(
        {
          url: "https://files.slack.com/files-pri/T1-F1/a.txt",
          maxBytes: 16,
          slackOriginOnly: true,
        },
      );
      expect(at.buffer.byteLength).toBe(16);

      // The stream may prefetch one chunk on its own; what matters is that the body is cancelled, not drained.
      let pulled = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(1));
          if (pulled >= 17) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      const declared = recordingFetch(() => new Response(body, { headers: { "content-length": "17" } }));
      const error = await new SlackWebApiClient({ appToken: "a", botToken: "b", fetchImpl: declared.fetchImpl })
        .downloadFile({ url: "https://files.slack.com/files-pri/T1-F1/a.txt", maxBytes: 16, slackOriginOnly: true })
        .catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("SLACK_FILE_TOO_LARGE");
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThan(5);
    });
  });

  it("routes requests and private file downloads through the authenticated Hub gateway", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url).endsWith("/files")) {
        return new Response(Buffer.from("file"), { headers: { "content-type": "text/plain" } });
      }
      return jsonResponse({ ok: true, team: "RBBT", user: "Ravi", team_id: "T1", user_id: "U1" });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "runtime-credential",
      botToken: "runtime-credential",
      apiBaseUrl: "https://hub.test/api/runtime/v1/slack/web-api/",
      fileProxyUrl: "https://hub.test/api/runtime/v1/slack/files",
      defaultHeaders: { "x-ravi-runtime-id": "runtime-1" },
      fetchImpl,
    });

    await client.authTest();
    const file = await client.downloadFile({ url: "https://files.slack.com/private/F1", maxBytes: 10 });

    expect(calls[0]?.url).toBe("https://hub.test/api/runtime/v1/slack/web-api/auth.test");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer runtime-credential",
      "x-ravi-runtime-id": "runtime-1",
    });
    expect(calls[1]?.url).toBe("https://hub.test/api/runtime/v1/slack/files");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      url: "https://files.slack.com/private/F1",
      maxBytes: 10,
    });
    expect(file.buffer.toString()).toBe("file");
  });

  it("reads token scopes from auth.test response headers", async () => {
    let requestSignal: AbortSignal | null | undefined;
    const fetchImpl = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal;
      return jsonResponse(
        {
          ok: true,
          team: "RBBT",
          user: "Ravi",
          team_id: "T123",
          user_id: "U123",
          bot_id: "B123",
        },
        {
          "x-oauth-scopes": "channels:read,channels:manage,chat:write",
          "x-accepted-oauth-scopes": "identity.basic",
        },
      );
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    const controller = new AbortController();
    await expect(client.authTest({ signal: controller.signal })).resolves.toMatchObject({
      team: "RBBT",
      scopes: ["channels:read", "channels:manage", "chat:write"],
      acceptedScopes: ["identity.basic"],
    });
    expect(requestSignal).toBe(controller.signal);
  });

  it("lists conversations with cursor pagination", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({
        ok: true,
        channels: [{ id: "C123", name: "ravi" }],
        response_metadata: { next_cursor: "next-1" },
      });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    const result = await client.conversationsList({ types: "public_channel", limit: 10, cursor: "cursor-1" });

    expect(result.channels).toEqual([{ id: "C123", name: "ravi" }]);
    expect(result.response_metadata?.next_cursor).toBe("next-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://slack.com/api/conversations.list");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer xoxb-secret",
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(formBody(calls[0]?.init.body)).toEqual({
      types: "public_channel",
      limit: "10",
      cursor: "cursor-1",
    });
  });

  it("hydrates Slack Connect file metadata through files.info", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({
        ok: true,
        file: {
          id: "F123",
          name: "audio_message.m4a",
          mimetype: "audio/mp4",
          url_private_download: "https://files.slack.test/private/F123",
        },
      });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    await expect(client.filesInfo({ file: "F123" })).resolves.toMatchObject({
      file: { id: "F123", mimetype: "audio/mp4" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://slack.com/api/files.info");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer xoxb-secret",
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(formBody(calls[0]?.init.body)).toEqual({ file: "F123" });
  });

  it("creates, renames and invites to conversations through explicit methods", async () => {
    const methods: string[] = [];
    const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      methods.push(method);
      const body = formBody(init?.body);
      requests.push({ method, body });
      if (method === "conversations.create") {
        return jsonResponse({ ok: true, channel: { id: "C999", name: body.name } });
      }
      if (method === "conversations.rename") {
        return jsonResponse({ ok: true, channel: { id: body.channel, name: body.name } });
      }
      if (method === "conversations.invite") {
        return jsonResponse({ ok: true, channel: { id: body.channel, members: String(body.users).split(",") } });
      }
      return jsonResponse({ ok: false, error: "unexpected_method" });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    await expect(client.conversationsCreate({ name: "ravi-test", isPrivate: true })).resolves.toMatchObject({
      channel: { id: "C999", name: "ravi-test" },
    });
    await expect(client.conversationsRename({ channel: "C999", name: "ravi-renamed" })).resolves.toMatchObject({
      channel: { id: "C999", name: "ravi-renamed" },
    });
    await expect(client.conversationsInvite({ channel: "C999", userIds: ["U1", "U2"] })).resolves.toMatchObject({
      channel: { id: "C999", members: ["U1", "U2"] },
    });
    expect(methods).toEqual(["conversations.create", "conversations.rename", "conversations.invite"]);
    expect(requests[2]?.body).toEqual({ channel: "C999", users: "U1,U2" });
  });

  it("sets native assistant thread status through Slack Web API", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    await expect(
      client.setAssistantThreadStatus({
        channelId: "C123",
        threadTs: "1783267470.885739",
        status: "is working...",
        loadingMessages: ["checking tools"],
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://slack.com/api/assistant.threads.setStatus");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer xoxb-secret",
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(formBody(calls[0]?.init.body)).toEqual({
      channel_id: "C123",
      thread_ts: "1783267470.885739",
      status: "is working...",
      loading_messages: JSON.stringify(["checking tools"]),
    });
  });

  it("sends an empty assistant thread status to clear native Slack presence", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    await expect(
      client.setAssistantThreadStatus({
        channelId: "C123",
        threadTs: "1783267470.885739",
        status: "",
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(formBody(calls[0]?.init.body)).toEqual({
      channel_id: "C123",
      thread_ts: "1783267470.885739",
      status: "",
    });
  });

  it("returns Slack's invalid_blocks answer from blocks.validate instead of throwing", async () => {
    const fetchImpl = mock(async () =>
      jsonResponse({ ok: false, error: "invalid_blocks", errors: ["must provide a type"] }),
    ) as unknown as typeof fetch;
    const client = new SlackWebApiClient({ appToken: "xapp-secret", botToken: "xoxb-secret", fetchImpl });

    await expect(client.blocksValidate({ blocks: [{ type: "section" }] })).resolves.toMatchObject({
      ok: false,
      error: "invalid_blocks",
    });
  });

  it("returns Slack's invalid_message and invalid_view answers from blocks.validate instead of throwing", async () => {
    const errors = [{ message: "unsupported block type", pointer: "/blocks/0/type" }];
    const fetchImpl = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      return jsonResponse({ ok: false, error: body.startsWith("view=") ? "invalid_view" : "invalid_message", errors });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({ appToken: "xapp-secret", botToken: "xoxb-secret", fetchImpl });

    await expect(
      client.blocksValidate({ message: { text: "Fallback", blocks: [{ type: "card" }] } }),
    ).resolves.toMatchObject({ ok: false, error: "invalid_message", errors });
    await expect(client.blocksValidate({ view: { type: "modal", blocks: [] } })).resolves.toMatchObject({
      ok: false,
      error: "invalid_view",
      errors,
    });
  });

  it("raises Slack API failures as structured SLACK_<ERROR> errors, not unhandled ones", async () => {
    const fetchImpl = mock(async () =>
      jsonResponse({ ok: false, error: "channel_not_found" }),
    ) as unknown as typeof fetch;
    const client = new SlackWebApiClient({ appToken: "xapp-secret", botToken: "xoxb-secret", fetchImpl });

    let caught: unknown;
    try {
      await client.postMessage({ channel: "C404", text: "Fallback", blocks: [{ type: "section" }] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SlackApiError);
    expect((caught as SlackApiError).message).toBe("Slack chat.postMessage failed: channel_not_found");
    const contract = mapExecutionErrorToContractError("slack blocks-send", caught);
    expect(contract.code).toBe("SLACK_CHANNEL_NOT_FOUND");
    expect(contract.exitCode).toBe(1);
    expect(slackApiErrorCode("")).toBe("SLACK_API_ERROR");
    expect(slackApiErrorCode("500 Internal Server Error")).toBe("SLACK_500_INTERNAL_SERVER_ERROR");
  });

  it("sends, updates and validates Block Kit payloads through Slack Web API", async () => {
    const calls: Array<{ method: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      calls.push({ method, init: init ?? {} });
      if (method === "blocks.validate") return jsonResponse({ ok: true });
      if (method === "chat.postEphemeral") return jsonResponse({ ok: true, message_ts: "1713000000.000200" });
      return jsonResponse({ ok: true, channel: "C123", ts: "1713000000.000100" });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });
    const blocks = [
      {
        type: "actions",
        block_id: "actions",
        elements: [
          {
            type: "button",
            action_id: "approve",
            text: { type: "plain_text", text: "Approve" },
            value: "approve",
          },
        ],
      },
    ];

    await expect(client.blocksValidate({ message: { text: "Fallback", blocks } })).resolves.toEqual({ ok: true });
    await expect(
      client.postMessage({
        channel: "C123",
        text: "Fallback",
        clientMsgId: "20570eae-66a6-5c2f-b377-478f15978161",
        blocks,
      }),
    ).resolves.toMatchObject({
      channel: "C123",
      ts: "1713000000.000100",
    });
    await expect(
      client.postEphemeral({ channel: "C123", user: "U123", text: "Private fallback", blocks }),
    ).resolves.toMatchObject({
      channel: "C123",
      ts: "1713000000.000200",
    });
    await expect(
      client.updateMessage({ channel: "C123", ts: "1713000000.000100", text: "Updated", blocks }),
    ).resolves.toMatchObject({
      channel: "C123",
      ts: "1713000000.000100",
    });
    await expect(client.deleteMessage({ channel: "C123", ts: "1713000000.000100" })).resolves.toMatchObject({
      ok: true,
    });

    expect(calls.map((call) => call.method)).toEqual([
      "blocks.validate",
      "chat.postMessage",
      "chat.postEphemeral",
      "chat.update",
      "chat.delete",
    ]);
    expect(formBody(calls[0]?.init.body)).toEqual({
      message: JSON.stringify({ text: "Fallback", blocks }),
    });
    expect(formBody(calls[1]?.init.body)).toEqual({
      channel: "C123",
      text: "Fallback",
      client_msg_id: "20570eae-66a6-5c2f-b377-478f15978161",
      blocks: JSON.stringify(blocks),
    });
    expect(formBody(calls[2]?.init.body)).toEqual({
      channel: "C123",
      user: "U123",
      text: "Private fallback",
      blocks: JSON.stringify(blocks),
    });
    expect(formBody(calls[3]?.init.body)).toEqual({
      channel: "C123",
      ts: "1713000000.000100",
      text: "Updated",
      blocks: JSON.stringify(blocks),
    });
    expect(formBody(calls[4]?.init.body)).toEqual({
      channel: "C123",
      ts: "1713000000.000100",
    });
  });

  it("sends native Work Object metadata through Slack Web API", async () => {
    const calls: Array<{ method: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      calls.push({ method, init: init ?? {} });
      if (method === "chat.postMessage") return jsonResponse({ ok: true, channel: "C123", ts: "1713000000.000100" });
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });
    const metadata = {
      entities: [
        {
          url: "https://example.com/tasks/123",
          external_ref: { id: "123", type: "task" },
          entity_type: "slack#/entities/task",
          entity_payload: {
            attributes: { title: { text: "Task 123" } },
          },
        },
      ],
    };

    await expect(client.postMessage({ channel: "C123", text: "Task 123", metadata })).resolves.toMatchObject({
      channel: "C123",
      ts: "1713000000.000100",
    });
    await expect(
      client.unfurl({
        channel: "C123",
        ts: "1713000000.000100",
        metadata,
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      client.entityPresentDetails({
        triggerId: "trigger-1",
        metadata: metadata.entities[0] as Record<string, unknown>,
      }),
    ).resolves.toEqual({ ok: true });

    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage", "chat.unfurl", "entity.presentDetails"]);
    expect(formBody(calls[0]?.init.body)).toEqual({
      channel: "C123",
      text: "Task 123",
      metadata: JSON.stringify(metadata),
    });
    expect(formBody(calls[1]?.init.body)).toEqual({
      channel: "C123",
      ts: "1713000000.000100",
      metadata: JSON.stringify(metadata),
    });
    expect(formBody(calls[2]?.init.body)).toEqual({
      trigger_id: "trigger-1",
      metadata: JSON.stringify(metadata.entities[0]),
    });
  });

  it("opens, updates and pushes modal views through Slack Web API", async () => {
    const calls: Array<{ method: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      calls.push({ method, init: init ?? {} });
      return jsonResponse({
        ok: true,
        view: {
          id: "V123",
          hash: "hash-1",
          callback_id: "modal_callback",
        },
      });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });
    const view = {
      type: "modal",
      callback_id: "modal_callback",
      private_metadata: "context-key",
      title: { type: "plain_text", text: "Ravi" },
      blocks: [{ type: "divider" }],
    };

    await expect(client.viewsOpen({ triggerId: "trigger-1", view })).resolves.toMatchObject({
      view: { id: "V123", hash: "hash-1" },
    });
    await expect(client.viewsUpdate({ viewId: "V123", hash: "hash-1", view })).resolves.toMatchObject({
      view: { id: "V123", hash: "hash-1" },
    });
    await expect(client.viewsPush({ triggerId: "trigger-2", view })).resolves.toMatchObject({
      view: { id: "V123", hash: "hash-1" },
    });

    expect(calls.map((call) => call.method)).toEqual(["views.open", "views.update", "views.push"]);
    for (const call of calls) {
      expect(call.init.headers).toMatchObject({
        authorization: "Bearer xoxb-secret",
        "content-type": "application/json; charset=utf-8",
      });
    }
    expect(jsonBody(calls[0]?.init.body)).toEqual({
      trigger_id: "trigger-1",
      view,
    });
    expect(jsonBody(calls[1]?.init.body)).toEqual({
      view_id: "V123",
      hash: "hash-1",
      view,
    });
    expect(jsonBody(calls[2]?.init.body)).toEqual({
      trigger_id: "trigger-2",
      view,
    });
  });

  it("publishes an App Home view for one user through views.publish", async () => {
    const calls: Array<{ method: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: String(url).split("/").pop() ?? "", init: init ?? {} });
      return jsonResponse({ ok: true, view: { id: "V-home", type: "home" } });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({ appToken: "xapp-secret", botToken: "xoxb-secret", fetchImpl });
    const view = { type: "home", blocks: [{ type: "divider" }] };

    await expect(client.viewsPublish({ userId: "U123", view })).resolves.toMatchObject({
      view: { id: "V-home", type: "home" },
    });

    expect(calls.map((call) => call.method)).toEqual(["views.publish"]);
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer xoxb-secret",
      "content-type": "application/json; charset=utf-8",
    });
    expect(jsonBody(calls[0]?.init.body)).toEqual({ user_id: "U123", view });
    expect(calls[0]?.init.signal).toBeUndefined();

    const controller = new AbortController();
    await client.viewsPublish({ userId: "U123", view, signal: controller.signal });
    expect(calls[1]?.init.signal).toBe(controller.signal);
    expect(jsonBody(calls[1]?.init.body)).toEqual({ user_id: "U123", view });
  });

  it("surfaces views.publish not_enabled as a Slack API error", async () => {
    const fetchImpl = mock(async () => jsonResponse({ ok: false, error: "not_enabled" })) as unknown as typeof fetch;
    const client = new SlackWebApiClient({ appToken: "xapp-secret", botToken: "xoxb-secret", fetchImpl });

    await expect(client.viewsPublish({ userId: "U123", view: { type: "home", blocks: [] } })).rejects.toMatchObject({
      name: "SlackApiError",
      method: "views.publish",
      slackError: "not_enabled",
    });
  });

  it("calls Slack Canvas methods with JSON payloads", async () => {
    const calls: Array<{ method: string; init: RequestInit }> = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      calls.push({ method, init: init ?? {} });
      if (method === "canvases.sections.lookup") {
        return jsonResponse({ ok: true, sections: [{ id: "temp:C:1" }] });
      }
      if (method === "canvases.create" || method === "conversations.canvases.create") {
        return jsonResponse({ ok: true, canvas_id: "F123" });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
    const client = new SlackWebApiClient({
      appToken: "xapp-secret",
      botToken: "xoxb-secret",
      fetchImpl,
    });

    await expect(client.canvasesCreate({ title: "Ravi", markdown: "# Ravi", channelId: "C123" })).resolves.toEqual({
      ok: true,
      canvas_id: "F123",
    });
    await expect(
      client.conversationsCanvasesCreate({ channelId: "C123", title: "Hub", markdown: "## Status" }),
    ).resolves.toEqual({
      ok: true,
      canvas_id: "F123",
    });
    await expect(
      client.canvasesEdit({
        canvasId: "F123",
        changes: [
          { operation: "replace", sectionId: "temp:C:1", markdown: "- [x] done" },
          { operation: "rename", title: "New title" },
        ],
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      client.canvasesSectionsLookup({
        canvasId: "F123",
        sectionTypes: ["h1", "h2"],
        containsText: "Status",
      }),
    ).resolves.toEqual({ ok: true, sections: [{ id: "temp:C:1" }] });
    await expect(
      client.canvasesAccessSet({ canvasId: "F123", accessLevel: "write", channelIds: ["C123"] }),
    ).resolves.toEqual({ ok: true });
    await expect(client.canvasesAccessDelete({ canvasId: "F123", userIds: ["U123"] })).resolves.toEqual({
      ok: true,
    });
    await expect(client.canvasesDelete({ canvasId: "F123" })).resolves.toEqual({ ok: true });

    expect(calls.map((call) => call.method)).toEqual([
      "canvases.create",
      "conversations.canvases.create",
      "canvases.edit",
      "canvases.sections.lookup",
      "canvases.access.set",
      "canvases.access.delete",
      "canvases.delete",
    ]);
    for (const call of calls) {
      expect(call.init.headers).toMatchObject({
        authorization: "Bearer xoxb-secret",
        "content-type": "application/json; charset=utf-8",
      });
    }
    expect(jsonBody(calls[0]?.init.body)).toEqual({
      title: "Ravi",
      document_content: { type: "markdown", markdown: "# Ravi" },
      channel_id: "C123",
    });
    expect(jsonBody(calls[2]?.init.body)).toEqual({
      canvas_id: "F123",
      changes: [
        {
          operation: "replace",
          section_id: "temp:C:1",
          document_content: { type: "markdown", markdown: "- [x] done" },
        },
        {
          operation: "rename",
          title_content: { type: "markdown", markdown: "New title" },
        },
      ],
    });
    expect(jsonBody(calls[3]?.init.body)).toEqual({
      canvas_id: "F123",
      criteria: {
        section_types: ["h1", "h2"],
        contains_text: "Status",
      },
    });
    expect(jsonBody(calls[4]?.init.body)).toEqual({
      canvas_id: "F123",
      access_level: "write",
      channel_ids: ["C123"],
    });
    expect(jsonBody(calls[5]?.init.body)).toEqual({
      canvas_id: "F123",
      user_ids: ["U123"],
    });
  });
});

function jsonResponse(payload: Record<string, unknown>, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function formBody(value: RequestInit["body"] | null | undefined): Record<string, string> {
  const params = new URLSearchParams(String(value ?? ""));
  return Object.fromEntries(params.entries());
}

function jsonBody(value: RequestInit["body"] | null | undefined): unknown {
  return JSON.parse(String(value ?? "{}"));
}
