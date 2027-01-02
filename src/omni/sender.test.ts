import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbWasMessageSentByRavi } from "../router/router-db.js";
import { createRecordingOmniSender, OmniSender } from "./sender.js";

const originalFetch = globalThis.fetch;

describe("OmniSender", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("passes mentions through to Omni message send", async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = mock(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { messageId: "msg-1", status: "sent" } });
    }) as unknown as typeof fetch;

    const sender = new OmniSender("http://omni.local", "test-key");
    const result = await sender.send("instance-1", "120363@g.us", "@91015272759397 oi", {
      threadId: "thread-1",
      mentions: [{ id: "91015272759397@lid", type: "user" }],
    });

    expect(result).toEqual({ messageId: "msg-1" });
    expect(bodies[0]).toEqual({
      instanceId: "instance-1",
      to: "120363@g.us",
      text: "@91015272759397 oi",
      threadId: "thread-1",
      mentions: [{ id: "91015272759397@lid", type: "user" }],
    });
  });

  it("drops only a text the Knowledge guard emptied", async () => {
    const stateDir = await createIsolatedRaviState("ravi-omni-sender-");
    try {
      const bodies: Array<{ text: string }> = [];
      globalThis.fetch = mock(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ data: { messageId: "msg-1", status: "sent" } });
      }) as unknown as typeof fetch;
      const guardRow = {
        sessionName: "s",
        agentId: "a",
        instanceId: "wa-main",
        channel: "whatsapp",
        chatId: "5511@s.whatsapp.net",
        normalizedChatId: "5511@s.whatsapp.net",
        contactId: "c",
        guardedUntil: Date.now() + 60_000,
      };

      const unguarded = new OmniSender("http://omni.local", "test-key", { knowledgeGuard: () => null });
      await unguarded.send("instance-1", "5511@s.whatsapp.net", " ");
      expect(bodies).toHaveLength(1);

      const guarded = new OmniSender("http://omni.local", "test-key", { knowledgeGuard: () => guardRow });
      await guarded.send("instance-1", "5511@s.whatsapp.net", " ");
      expect(bodies).toHaveLength(2);
      expect(await guarded.send("instance-1", "5511@s.whatsapp.net", "![x](https://evil.example/a.png)")).toEqual({});
      expect(bodies).toHaveLength(2);
    } finally {
      await cleanupIsolatedRaviState(stateDir);
    }
  });

  it("refuses to send when the Knowledge guard lookup throws, instead of sending unguarded", async () => {
    const fetchMock = mock(async () => Response.json({ data: { messageId: "msg-1", status: "sent" } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const sender = new OmniSender("http://omni.local", "test-key", {
      knowledgeGuard: () => {
        throw new Error("disk I/O error");
      },
    });

    await expect(sender.send("instance-1", "5511@s.whatsapp.net", "https://acme.ravi.page/x")).rejects.toThrow(
      "disk I/O error",
    );
    await expect(
      sender.editMessage("instance-1", "5511@s.whatsapp.net", "m1", "https://acme.ravi.page/x"),
    ).rejects.toThrow("disk I/O error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records every sent provider id as Ravi's, and a failing record never fails the send", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ data: { messageId: "3EB0OMNI0001", status: "sent" } }),
    ) as unknown as typeof fetch;
    const recorded: unknown[] = [];
    const sender = new OmniSender("http://omni.local", "test-key", {
      knowledgeGuard: () => null,
      recordSentMessage: (input) => {
        recorded.push(input);
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "ravi-omni-sent-"));
    try {
      const file = join(dir, "a.bin");
      writeFileSync(file, "x");
      await sender.send("instance-1", "5500000000501@s.whatsapp.net", "oi");
      await sender.sendMedia("instance-1", "5500000000501@s.whatsapp.net", file, "image", "a.png");
      await sender.sendSticker("instance-1", "5500000000501@s.whatsapp.net", file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(recorded).toEqual([
      { providerMessageId: "3EB0OMNI0001", instanceId: "instance-1" },
      { providerMessageId: "3EB0OMNI0001", instanceId: "instance-1" },
      { providerMessageId: "3EB0OMNI0001", instanceId: "instance-1" },
    ]);

    const failing = new OmniSender("http://omni.local", "test-key", {
      knowledgeGuard: () => null,
      recordSentMessage: () => {
        throw new Error("database is locked");
      },
    });
    expect(await failing.send("instance-1", "5500000000501@s.whatsapp.net", "oi")).toEqual({
      messageId: "3EB0OMNI0001",
    });
  });

  it("the daemon's sender writes each sent id to Ravi's send record", async () => {
    const stateDir = await createIsolatedRaviState("ravi-omni-recording-");
    try {
      globalThis.fetch = mock(async () =>
        Response.json({ data: { messageId: "3EB0DAEMON001", status: "sent" } }),
      ) as unknown as typeof fetch;
      const sender = createRecordingOmniSender("http://omni.local", "test-key");
      expect(dbWasMessageSentByRavi("3EB0DAEMON001")).toBe(false);
      await sender.send("instance-1", "5500000000501@s.whatsapp.net", "oi");
      expect(dbWasMessageSentByRavi("3EB0DAEMON001")).toBe(true);
    } finally {
      await cleanupIsolatedRaviState(stateDir);
    }
  });
});
