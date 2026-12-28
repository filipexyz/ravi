import { describe, expect, it } from "bun:test";
import { findTriggerTopicCatalogEntry, getTriggerTopicCatalog, getTriggerTopicDiagnostic } from "../topic-catalog.js";

describe("trigger topic catalog", () => {
  it("lists every Bases event type delivered on ravi.console.inbox.item", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.console.inbox.item");
    const notes = (entry?.notes ?? []).join("\n");
    for (const eventType of [
      "bases.row.created",
      "bases.rows.bulk_changed",
      "bases.approval.requested",
      "bases.approval.decided",
      "bases.agent.requested",
      "bases.agent.backfill",
    ]) {
      expect(notes).toContain(eventType);
    }
    expect(entry?.schema?.fields.map((field) => field.path)).toEqual(
      expect.arrayContaining(["payload.propertyId", "payload.subscriptionId", "payload.row"]),
    );
  });

  it("registers the plan and spec exit audit event with its closed outcomes and no text field", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.approval.exit");
    expect(entry).toMatchObject({ id: "approval.exit", category: "approval" });
    const paths = entry?.schema?.fields.map((field) => field.path) ?? [];
    expect(paths).toEqual(expect.arrayContaining(["type", "outcome", "reason", "textSha256", "decidedBy"]));
    // The event never carries the plan or spec text itself.
    expect(paths).not.toContain("text");
    expect(paths).not.toContain("plan");
  });

  it("registers ravi.chats.created for groups, rooms and channels independent of group policy", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.chats.created");
    expect(entry).toMatchObject({ id: "chats.created", pattern: "ravi.chats.created" });
    const paths = entry?.schema?.fields.map((field) => field.path) ?? [];
    expect(paths).toEqual(expect.arrayContaining(["chatId", "channel", "instanceId", "platformChatId", "chatType"]));
    expect(entry?.description).toContain("any channel");
  });

  it("registers the canonical inbound reaction subject", () => {
    expect(getTriggerTopicCatalog()).toContainEqual(
      expect.objectContaining({
        pattern: "ravi.inbound.reaction",
        payload: "{ targetMessageId, emoji, senderId }",
      }),
    );
  });

  it("registers native interactive component events", () => {
    expect(findTriggerTopicCatalogEntry("ravi.inbound.interaction")).toMatchObject({
      id: "inbound.interaction",
      schema: {
        version: 1,
        fields: expect.arrayContaining([
          expect.objectContaining({ path: "provider", required: true }),
          expect.objectContaining({ path: "interactionType", required: true }),
          expect.objectContaining({ path: "userId", required: true }),
          expect.objectContaining({ path: "actionId" }),
          expect.objectContaining({ path: "blockId" }),
        ]),
      },
    });
  });

  it("registers native thread creation events", () => {
    expect(findTriggerTopicCatalogEntry("ravi.inbound.thread.created")).toMatchObject({
      id: "inbound.thread.created",
      schema: {
        version: 1,
        fields: expect.arrayContaining([
          expect.objectContaining({ path: "provider", required: true }),
          expect.objectContaining({ path: "eventType", required: true }),
          expect.objectContaining({ path: "channelId", required: true }),
          expect.objectContaining({ path: "threadTs", required: true }),
          expect.objectContaining({ path: "sessionName", required: true }),
          expect.objectContaining({ path: "agentId", required: true }),
        ]),
      },
    });
  });

  it("registers native session creation events", () => {
    expect(findTriggerTopicCatalogEntry("ravi.inbound.session.created")).toMatchObject({
      id: "inbound.session.created",
      schema: {
        version: 1,
        fields: expect.arrayContaining([
          expect.objectContaining({ path: "provider", required: true }),
          expect.objectContaining({ path: "eventType", required: true }),
          expect.objectContaining({ path: "channelId", required: true }),
          expect.objectContaining({ path: "userId" }),
          expect.objectContaining({ path: "sessionName", required: true }),
          expect.objectContaining({ path: "agentId", required: true }),
        ]),
      },
    });
  });

  it("registers the permission grant audit subject with its payload schema", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.audit.permission_grant");
    expect(entry).toMatchObject({
      id: "audit.permission_grant",
      category: "audit",
      pattern: "ravi.audit.permission_grant",
      schema: { version: 1 },
    });
    expect(entry?.payload).toContain("resolvedDenials");
    const fields = new Map((entry?.schema?.fields ?? []).map((field) => [field.path, field]));
    for (const path of ["type", "agentId", "requestId", "capability", "intent", "scope", "clicker"]) {
      expect(fields.get(path)?.required).toBe(true);
    }
    expect(fields.get("resolvedDenials")).toMatchObject({ type: "number" });
    // A registered catalog entry is a valid trigger topic: no diagnostic warning.
    expect(getTriggerTopicDiagnostic("ravi.audit.permission_grant")).toBeUndefined();
  });

  it("tells a denial trigger that the reason is redacted and the category says why", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.audit.denied");
    const fields = new Map((entry?.schema?.fields ?? []).map((field) => [field.path, field]));
    // A trigger that reads `reason` gets [REDACTED:content length=N]; blockType is Ravi's own code.
    expect(fields.get("reason")?.description).toContain("[REDACTED:content length=N]");
    expect(fields.get("reason")?.description).toContain("blockType");
    expect(fields.get("blockType")?.description).toContain("detail.blockType");
    expect(fields.get("blockType")?.description).toContain("never text from the refused call");
  });

  it("warns about inferred channel reaction aliases", () => {
    expect(getTriggerTopicDiagnostic("whatsapp.*.reaction")).toMatchObject({
      level: "warning",
      suggestedPattern: "ravi.inbound.reaction",
    });
  });

  it("warns about inferred channel inbound aliases", () => {
    expect(getTriggerTopicDiagnostic("whatsapp.*.inbound")).toMatchObject({
      level: "warning",
    });
  });

  it("warns but allows custom publisher subjects", () => {
    expect(getTriggerTopicDiagnostic("doma.rdp.>")).toMatchObject({
      level: "warning",
      message: expect.stringContaining("custom NATS subject"),
    });
  });

  it("allows session CLI command subjects", () => {
    expect(getTriggerTopicDiagnostic("ravi.*.cli.contacts.*")).toBeUndefined();
  });

  it("documents the native mail inbox schema and default trigger message", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbox.mail.received");

    expect(entry).toMatchObject({
      id: "inbox.mail.received",
      schema: {
        version: 1,
        fields: expect.arrayContaining([
          expect.objectContaining({ path: "inboxItemId", required: true }),
          expect.objectContaining({ path: "mail.messageId", required: true }),
          expect.objectContaining({ path: "mail.from", required: true }),
          expect.objectContaining({ path: "mail.fromText", required: true }),
          expect.objectContaining({ path: "mail.to", required: true }),
          expect.objectContaining({ path: "mail.toText", required: true }),
          expect.objectContaining({ path: "mail.subject" }),
          expect.objectContaining({ path: "mail.attachments" }),
        ]),
      },
      messageTemplate: {
        id: "mail-inbox-default",
      },
    });
    expect(entry?.messageTemplate?.template).toContain("De: {{data.mail.fromText}}. Para: {{data.mail.toText}}.");
    expect(entry?.messageTemplate?.template).toContain("ravi mail messages read {{data.mail.messageId}}");
  });

  it("documents the Console bug-status watch subject and per-bugId filter", () => {
    expect(findTriggerTopicCatalogEntry("ravi.watch.console.bug.status")).toMatchObject({
      id: "watch.console.bug.status",
      pattern: "ravi.watch.console.bug.status",
      filters: expect.arrayContaining([
        expect.stringContaining("data.payload.bugId"),
        expect.stringContaining("data.bugId"),
      ]),
    });
  });

  it("exposes schemas for built-in trigger-ready topics", () => {
    for (const entry of getTriggerTopicCatalog()) {
      expect(entry.schema?.fields.length).toBeGreaterThan(0);
    }
  });
});
