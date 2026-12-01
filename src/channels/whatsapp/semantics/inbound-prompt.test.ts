import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { upsertContact } from "../../../contacts.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../../test/ravi-state.js";
import {
  buildInboundContext,
  channelDisplayName,
  extractReplyContext,
  extractWhatsAppReplyContext,
  formatEditedMessageRestartNotice,
  formatInboundEnvelope,
} from "./inbound-prompt.js";

const quoted = (quotedMessage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  message: {
    extendedTextMessage: {
      text: "resposta",
      contextInfo: { stanzaId: "q-1", participant: "5511999990002@s.whatsapp.net", quotedMessage, ...extra },
    },
  },
});

describe("extractReplyContext", () => {
  it("reads the quoted text, sender and id from the WhatsApp context", () => {
    expect(extractReplyContext(undefined, quoted({ conversation: "oi" }))).toEqual({
      quotedText: "oi",
      quotedSender: "5511999990002",
      quotedId: "q-1",
      quotedMediaType: undefined,
    });
  });

  it("names the media type of a quoted image, video, document, audio and sticker", () => {
    expect(extractWhatsAppReplyContext(quoted({ imageMessage: { caption: "foto" } }))).toMatchObject({
      quotedText: "[image] foto",
      quotedMediaType: "image",
    });
    expect(extractWhatsAppReplyContext(quoted({ imageMessage: {} }))?.quotedText).toBe("[image]");
    expect(extractWhatsAppReplyContext(quoted({ videoMessage: { caption: "clipe" } }))).toMatchObject({
      quotedText: "[video] clipe",
      quotedMediaType: "video",
    });
    expect(
      extractWhatsAppReplyContext(quoted({ documentMessage: { fileName: "a.pdf", caption: "veja" } }))?.quotedText,
    ).toBe("[document: a.pdf] veja");
    expect(extractWhatsAppReplyContext(quoted({ documentMessage: {} }))?.quotedText).toBe("[document: file]");
    expect(extractWhatsAppReplyContext(quoted({ audioMessage: {} }))).toMatchObject({
      quotedText: "[audio]",
      quotedMediaType: "audio",
    });
    expect(extractWhatsAppReplyContext(quoted({ stickerMessage: {} }))).toMatchObject({
      quotedText: "[sticker]",
      quotedMediaType: "sticker",
    });
  });

  it("looks inside view-once wrappers, on both the message and the quote", () => {
    const raw = {
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: {
              contextInfo: {
                stanzaId: "q-2",
                remoteJid: "5511999990003@s.whatsapp.net",
                quotedMessage: { viewOnceMessageV2: { message: { conversation: "segredo" } } },
              },
            },
          },
        },
      },
    };
    expect(extractWhatsAppReplyContext(raw)).toMatchObject({
      quotedId: "q-2",
      quotedSender: "5511999990003",
      quotedText: "segredo",
    });
  });

  it("falls back to the provider reply id when there is no WhatsApp context", () => {
    expect(extractReplyContext("r-1", undefined)).toEqual({ quotedId: "r-1" });
    expect(extractReplyContext("r-1", { message: { conversation: "sem contexto" } })).toEqual({ quotedId: "r-1" });
    expect(extractReplyContext(undefined, undefined)).toBeNull();
  });

  it("ignores a context without a quoted message id", () => {
    expect(extractWhatsAppReplyContext({ message: { extendedTextMessage: { contextInfo: {} } } })).toBeNull();
  });
});

describe("formatInboundEnvelope", () => {
  const base = {
    channelType: "whatsapp-baileys",
    payload: { externalId: "m-1", content: { type: "text", text: "olá" } },
    isGroup: false,
    senderPhone: "5511999990001",
    senderName: "Alice",
    groupName: undefined,
    chatJid: "5511999990001@s.whatsapp.net",
    timestamp: 1_790_000_000_000,
  };

  it("headers a direct message with the phone, the name, the message id and the time", () => {
    const text = formatInboundEnvelope(base);
    expect(text).toMatch(/^\[WhatsApp \+5511999990001 Alice mid:m-1 \d{2}\/\d{2}\/\d{4}, \d{2}:\d{2} [a-z]{3}\] olá$/);
  });

  it("puts the album note above the content of an album item", () => {
    const text = formatInboundEnvelope({
      ...base,
      payload: { externalId: "m-1", content: { type: "image" } },
      albumNote: "[Album item 2 of 3]",
    });
    expect(text).toMatch(/\] \[Album item 2 of 3\]\n\[Image\]$/);
    expect(formatInboundEnvelope(base)).not.toContain("[Album");
  });

  it("leaves the name out when it is the phone", () => {
    expect(formatInboundEnvelope({ ...base, senderName: base.senderPhone })).toContain(
      "[WhatsApp +5511999990001 mid:m-1 ",
    );
  });

  it("headers a group message with the group name, the chat id and the thread", () => {
    const text = formatInboundEnvelope({
      ...base,
      isGroup: true,
      groupName: "Grupo Teste",
      chatJid: "120363000000000001@g.us",
      threadId: "t-9",
    });
    expect(text).toContain("[WhatsApp Grupo Teste id:120363000000000001@g.us thread:t-9 mid:m-1 ");
    expect(text).toMatch(/\] Alice: olá$/);
  });

  it("falls back to the group id when the group has no name", () => {
    expect(formatInboundEnvelope({ ...base, isGroup: true, chatJid: "120363000000000001@g.us" })).toContain(
      "[WhatsApp 120363000000000001 id:120363000000000001@g.us",
    );
  });

  it("puts the quoted message, its file and the sender between the header and the content", () => {
    const text = formatInboundEnvelope({
      ...base,
      replyContext: { quotedId: "q-1", quotedSender: "5511999990002", quotedText: "[image] foto" },
      replyMediaPath: "/tmp/foto.jpg",
    });
    expect(text).toContain(
      "\n[Replying to 5511999990002 mid:q-1]\n[image] foto\nfile: /tmp/foto.jpg\n[/Replying]\nolá",
    );
  });

  it("names an unknown sender and a quote without text", () => {
    expect(formatInboundEnvelope({ ...base, replyContext: { quotedId: "q-1" } })).toContain(
      "[Replying to unknown mid:q-1]\n[message]\n[/Replying]",
    );
  });

  it("replaces the content with an expanded command", () => {
    expect(formatInboundEnvelope({ ...base, contentOverride: "Resuma isto" })).toMatch(/\] Resuma isto$/);
  });

  it("writes the saved path and the transcript of media", () => {
    const text = formatInboundEnvelope({
      ...base,
      payload: { externalId: "m-2", content: { type: "audio", isVoiceNote: true } },
      mediaResult: { localPath: "/tmp/a.ogg", transcript: "bom dia" },
    });
    expect(text).toContain("bom dia");
    expect(text).toContain("/tmp/a.ogg");
  });
});

describe("formatInboundEnvelope: quoted sender", () => {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-inbound-prompt-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("names the quoted sender by the name the contacts know, and by the phone when they do not", () => {
    upsertContact("5511999990002", "Bruno");
    const base = {
      channelType: "whatsapp-baileys",
      payload: { externalId: "m-1", content: { type: "text", text: "olá" } },
      isGroup: false,
      senderPhone: "5511999990001",
      senderName: "Alice",
      groupName: undefined,
      chatJid: "5511999990001@s.whatsapp.net",
      timestamp: 1_790_000_000_000,
    };
    const known = formatInboundEnvelope({
      ...base,
      replyContext: { quotedId: "q-1", quotedSender: "5511999990002", quotedText: "oi" },
    });
    expect(known).toContain("[Replying to Bruno mid:q-1]");
    const unknown = formatInboundEnvelope({
      ...base,
      replyContext: { quotedId: "q-1", quotedSender: "5511999990009", quotedText: "oi" },
    });
    expect(unknown).toContain("[Replying to 5511999990009 mid:q-1]");
  });
});

describe("channelDisplayName", () => {
  it("names the known channels and passes the others through", () => {
    expect(channelDisplayName("whatsapp-baileys")).toBe("WhatsApp");
    expect(channelDisplayName("slack")).toBe("Slack");
    expect(channelDisplayName("matrix")).toBe("matrix");
  });
});

describe("buildInboundContext", () => {
  const base = {
    channelType: "whatsapp-baileys",
    accountId: "main",
    instanceId: "instance-1",
    payload: { externalId: "m-1" },
    isGroup: false,
    senderPhone: "5511999990001",
    resolvedSenderPhone: "5511999990001",
    senderName: "Alice",
    groupName: undefined,
    groupMembers: undefined,
    mentionedContactsContext: undefined,
    chatJid: "5511999990001@s.whatsapp.net",
    timestamp: 1_790_000_000_000,
  };

  it("describes a direct message without group fields", () => {
    expect(buildInboundContext(base)).toEqual({
      channelId: "whatsapp-baileys",
      channelName: "WhatsApp",
      accountId: "main",
      instanceId: "instance-1",
      chatId: "5511999990001@s.whatsapp.net",
      messageId: "m-1",
      senderId: "5511999990001",
      senderName: "Alice",
      senderPhone: "5511999990001",
      isGroup: false,
      timestamp: 1_790_000_000_000,
    });
  });

  it("adds the group, the members and the mentioned contacts, only when there are any", () => {
    const withGroup = buildInboundContext({
      ...base,
      isGroup: true,
      chatJid: "120363000000000001@g.us",
      groupName: "Grupo Teste",
      groupMembers: ["Alice", "Bruno"],
      mentionedContactsContext: [{ displayName: "Bruno", summaryLines: ["cliente"] }],
    });
    expect(withGroup).toMatchObject({
      groupName: "Grupo Teste",
      groupId: "120363000000000001",
      groupMembers: ["Alice", "Bruno"],
      mentionedContactsContext: [{ displayName: "Bruno", summaryLines: ["cliente"] }],
    });
    const empty = buildInboundContext({ ...base, isGroup: true, groupMembers: [], mentionedContactsContext: [] });
    expect(empty).not.toHaveProperty("groupMembers");
    expect(empty).not.toHaveProperty("mentionedContactsContext");
  });

  it("marks an edit with the original message, the edit event and the edit time", () => {
    const context = buildInboundContext({
      ...base,
      editInfo: {
        editedMessageId: "m-0",
        editEventId: "evt-1",
        editedAt: 123,
        newText: "x",
        source: "content",
      } as never,
      actorMetadata: { actorType: "contact", contactId: "contact_1" },
    });
    expect(context).toMatchObject({
      isEditedMessage: true,
      editedMessageId: "m-0",
      editEventId: "evt-1",
      editedAt: 123,
      actorType: "contact",
      contactId: "contact_1",
    });
  });
});

describe("formatEditedMessageRestartNotice", () => {
  const editInfo = { editedMessageId: "m-0", editEventId: "evt-1" } as never;

  it("says whether the turn was aborted and the provider state reset, and what a clean workspace means", () => {
    const text = formatEditedMessageRestartNotice(editInfo, {
      aborted: true,
      reset: false,
      workspace: { state: "clean", changedFiles: 0, preview: [] },
    });
    expect(text).toContain("Mensagem original: m-0");
    expect(text).toContain("Evento de edicao: evt-1");
    expect(text).toContain("Sessao abortada: sim");
    expect(text).toContain("Provider state resetado: nao");
    expect(text).toContain("Workspace do agente esta limpo.");
    expect(text.endsWith("---\n")).toBe(true);
  });

  it("lists the changes of a dirty workspace and forbids reverting them", () => {
    const text = formatEditedMessageRestartNotice(editInfo, {
      aborted: false,
      reset: true,
      workspace: { state: "dirty", changedFiles: 2, preview: ["M a.ts", "?? b.ts"] },
    });
    expect(text).toContain("Sessao abortada: nao havia runtime ativo");
    expect(text).toContain("2 arquivo(s) com alteracoes");
    expect(text).toContain("Nao reverta nada sem autorizacao explicita.");
    expect(text).toContain("- M a.ts\n- ?? b.ts");
  });

  it("tells the agent to check the workspace itself when the daemon cannot", () => {
    const text = formatEditedMessageRestartNotice(editInfo, {
      aborted: false,
      reset: false,
      workspace: { state: "unavailable", changedFiles: 0, preview: [] },
    });
    expect(text).toContain("O daemon nao inspeciona o workspace do agente.");
  });
});
