import { describe, expect, it } from "bun:test";
import type { MessageMetadata } from "../../../router/router-db.js";
import type { MessageActorMetadata } from "../../../runtime/message-types.js";
import { extractMessageEditInfo, resolveEditedMessageActorMetadata } from "./inbound-edit.js";

describe("extractMessageEditInfo", () => {
  it("reads a content edit with its target and text", () => {
    expect(
      extractMessageEditInfo(
        { content: { type: "edit", text: "novo" }, externalId: "e1" },
        { editedMessageId: "m1", editedAt: 5 },
      ),
    ).toEqual({ editedMessageId: "m1", editEventId: "e1", newText: "novo", editedAt: 5, source: "content-edit" });
  });

  it("falls back from editedMessageId to targetMessageId, messageId and the quoted reply id", () => {
    const base = { content: { type: "edit", text: "t" }, externalId: "e1" };
    expect(extractMessageEditInfo(base, { targetMessageId: "a" })?.editedMessageId).toBe("a");
    expect(extractMessageEditInfo(base, { messageId: "b" })?.editedMessageId).toBe("b");
    expect(extractMessageEditInfo({ ...base, replyToId: "c" }, {})?.editedMessageId).toBe("c");
    expect(
      extractMessageEditInfo({ ...base, replyToId: "c" }, { editedMessageId: "a", messageId: "b" })?.editedMessageId,
    ).toBe("a");
  });

  it("falls back from the content text to newText and editedText, and ignores blank text", () => {
    const base = { externalId: "e1", replyToId: "m1" };
    expect(extractMessageEditInfo({ ...base, content: { type: "edit", text: " " } }, { newText: "n" })?.newText).toBe(
      "n",
    );
    expect(extractMessageEditInfo({ ...base, content: { type: "edit" } }, { editedText: "x" })?.newText).toBe("x");
    expect(extractMessageEditInfo({ ...base, content: { type: "edit", text: "-" } }, {})).toBeNull();
    expect(extractMessageEditInfo({ ...base, content: { type: "edit" } }, undefined)).toBeNull();
  });

  it("needs a target to be an edit", () => {
    expect(extractMessageEditInfo({ content: { type: "edit", text: "t" }, externalId: "e1" }, {})).toBeNull();
  });

  it("reads the edit time from editedAt or editDate, numbers or numeric strings, and leaves it out when zero", () => {
    const base = { content: { type: "edit", text: "t" }, externalId: "e1", replyToId: "m1" };
    expect(extractMessageEditInfo(base, { editedAt: "1790000000123" })?.editedAt).toBe(1790000000123);
    expect(extractMessageEditInfo(base, { editDate: 7 })?.editedAt).toBe(7);
    expect(extractMessageEditInfo(base, { editedAt: "nope" })).not.toHaveProperty("editedAt");
    expect(extractMessageEditInfo(base, { editedAt: 0 })).not.toHaveProperty("editedAt");
  });

  it("reads a message flagged as edited, targeting itself when nothing else is named", () => {
    expect(
      extractMessageEditInfo({ content: { type: "text", text: "re" }, externalId: "e2" }, { isEdited: true }),
    ).toEqual({ editedMessageId: "e2", editEventId: "e2", newText: "re", source: "raw-is-edited" });
    expect(
      extractMessageEditInfo(
        { content: { type: "text", text: "re" }, externalId: "e2" },
        { isEdited: true, messageId: "m9" },
      )?.editedMessageId,
    ).toBe("m9");
    expect(extractMessageEditInfo({ content: { type: "image" }, externalId: "e3" }, { isEdited: true })).toBeNull();
    expect(
      extractMessageEditInfo({ content: { type: "text", text: "x" }, externalId: "e4" }, { isEdited: "true" }),
    ).toBeNull();
  });

  it("is not an edit without the edit type or the flag", () => {
    expect(
      extractMessageEditInfo({ content: { type: "text", text: "x" }, externalId: "e5" }, { editedMessageId: "m1" }),
    ).toBeNull();
  });
});

describe("resolveEditedMessageActorMetadata", () => {
  const current: MessageActorMetadata = {
    canonicalChatId: "chat_now",
    actorType: "contact",
    contactId: "contact_editor",
    rawSenderId: "editor-raw",
    normalizedSenderId: "editor-norm",
  };
  const meta = (extra: Partial<MessageMetadata>): MessageMetadata => ({
    messageId: "m1",
    chatId: "c",
    createdAt: 1,
    ...extra,
  });

  it("keeps the current actor without stored metadata or with an unknown stored author", () => {
    expect(resolveEditedMessageActorMetadata(current, null)).toBe(current);
    expect(resolveEditedMessageActorMetadata(current, undefined)).toBe(current);
    expect(resolveEditedMessageActorMetadata(current, meta({}))).toBe(current);
    expect(resolveEditedMessageActorMetadata(current, meta({ actorType: "unknown", rawSenderId: "x" }))).toBe(current);
  });

  it("takes the stored author and records who sent the edit", () => {
    const resolved = resolveEditedMessageActorMetadata(
      current,
      meta({
        actorType: "contact",
        contactId: "contact_author",
        rawSenderId: "author-raw",
        canonicalChatId: "chat_then",
      }),
    );
    expect(resolved).toMatchObject({
      canonicalChatId: "chat_now",
      actorType: "contact",
      contactId: "contact_author",
      rawSenderId: "author-raw",
      identityProvenance: {
        inheritedFromEditedMessageId: "m1",
        editEventActor: { actorType: "contact", rawSenderId: "editor-raw", normalizedSenderId: "editor-norm" },
      },
    });
  });

  it("takes the stored chat when the current actor has none, and an agent author", () => {
    const resolved = resolveEditedMessageActorMetadata(
      { actorType: "contact" },
      meta({ actorType: "agent", agentId: "john", canonicalChatId: "chat_then" }),
    );
    expect(resolved.canonicalChatId).toBe("chat_then");
    expect(resolved.actorAgentId).toBe("john");
    expect(resolved.identityProvenance?.editEventActor).toEqual({
      actorType: "contact",
      rawSenderId: null,
      normalizedSenderId: null,
    });
  });
});
