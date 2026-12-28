import { describe, expect, it } from "bun:test";
import {
  SLACK_APPROVAL_ACTION_APPROVE,
  SLACK_APPROVAL_ACTION_REJECT,
  SLACK_APPROVAL_BODY_BLOCK_ID,
  SLACK_PERMISSION_GRANT_ACTION_EXACT,
  SLACK_PERMISSION_GRANT_ACTION_FULL_ACCESS,
  SLACK_PERMISSION_GRANT_ACTION_IGNORE,
  SLACK_PERMISSION_GRANT_ACTION_SCOPE,
  buildSlackApprovalFinalMessage,
  buildSlackApprovalRequestMessage,
  buildSlackPermissionGrantMessage,
  parseSlackGrantActionValue,
  slackApprovalDecisionFromActionId,
  slackPermissionGrantClickFromActionId,
} from "./slack-blocks.js";

function describedCard(lines: string[]) {
  return buildSlackPermissionGrantMessage({
    requestId: "pgr_app",
    capabilityText: "admin:system:*",
    agentId: "nba",
    recipientUserId: "UOWNER1",
    explicit: {
      described: {
        title: "App install requested",
        lines,
        scope: "Scope: app blog",
        capabilityText: "app:install:blog",
      },
    },
  });
}

function sectionsOf(payload: ReturnType<typeof describedCard>) {
  return payload.blocks.filter((block) => block.type === "section") as Array<{
    block_id: string;
    text: { text: string };
  }>;
}

/** No surrogate half without its pair: Slack reads the text as UTF-8, which cannot encode one. */
function wellFormed(text: string): boolean {
  return Array.from(text).every((symbol) => {
    const code = symbol.codePointAt(0) ?? 0;
    return code < 0xd800 || code > 0xdfff;
  });
}

describe("slack approval blocks", () => {
  it("builds a versioned Approve/Reject message with an opaque request id only", () => {
    const payload = buildSlackApprovalRequestMessage({
      requestId: "req_opaque",
      type: "permission",
      text: "Sessão: dev-main\nCapability: execute:group:daemon",
      agentId: "dev",
      sessionName: "dev-main",
    });

    expect(payload.text).toBe("Permission requested");
    expect(JSON.stringify(payload)).toContain(SLACK_APPROVAL_ACTION_APPROVE);
    expect(JSON.stringify(payload)).toContain(SLACK_APPROVAL_ACTION_REJECT);
    expect(JSON.stringify(payload)).toContain("req_opaque");
    expect(JSON.stringify(payload.blocks)).toContain("execute:group:daemon");
    expect(payload.blocks.some((block) => JSON.stringify(block).includes('"value":"req_opaque"'))).toBe(true);
    expect(JSON.stringify(payload.blocks)).not.toContain("Reaja com");
    expect(JSON.stringify(payload.blocks)).not.toContain("react with");
    expect(JSON.stringify(payload.blocks)).toContain("Agent: dev");
    expect(JSON.stringify(payload.blocks)).toContain("Session: dev-main");
    expect(slackApprovalDecisionFromActionId(SLACK_APPROVAL_ACTION_APPROVE)).toBe("approved");
    expect(slackApprovalDecisionFromActionId(SLACK_APPROVAL_ACTION_REJECT)).toBe("rejected");
    expect(slackApprovalDecisionFromActionId("ravi_blockkit_approve")).toBeNull();
  });

  it("does not put the requested capability in the button value", () => {
    const payload = buildSlackApprovalRequestMessage({
      requestId: "req_only",
      type: "permission",
      text: "Capability: execute:group:daemon",
    });
    const actions = payload.blocks.find((block) => block.type === "actions") as
      | { elements?: Array<{ value?: string; action_id?: string }> }
      | undefined;
    expect(actions?.elements?.map((element) => element.value)).toEqual(["req_only", "req_only"]);
    expect(actions?.elements?.every((element) => element.value === "req_only")).toBe(true);
  });

  it("builds a compact final state without buttons", () => {
    const approved = buildSlackApprovalFinalMessage({ type: "permission", outcome: "approved" });
    const expired = buildSlackApprovalFinalMessage({ type: "permission", outcome: "expired" });

    expect(approved.text).toContain("Approved");
    expect(JSON.stringify(approved.blocks)).not.toContain("actions");
    expect(expired.text).toContain("Expired");
  });

  it("renders a requested grant with one approve button and one ignore button, carrying only the request id", () => {
    const payload = buildSlackPermissionGrantMessage({
      requestId: "pgr_card",
      capabilityText: "admin:system:*",
      agentId: "dev",
      recipientUserId: "UOWNER1",
      explicit: { contactLabel: "Ana", chatLabel: "Ops", contactId: "con_ana", chatId: "cht_ops" },
    });

    const actions = payload.blocks.find((block) => block.type === "actions") as
      | { elements?: Array<{ action_id?: string; value?: string; type?: string }> }
      | undefined;
    expect(actions?.elements?.map((element) => element.action_id)).toEqual([
      SLACK_PERMISSION_GRANT_ACTION_FULL_ACCESS,
      SLACK_PERMISSION_GRANT_ACTION_IGNORE,
    ]);
    expect(actions?.elements?.map((element) => element.value)).toEqual(["pgr_card", "pgr_card"]);
    const serialized = JSON.stringify(payload.blocks);
    expect(serialized).not.toContain(SLACK_PERMISSION_GRANT_ACTION_EXACT);
    expect(serialized).not.toContain(SLACK_PERMISSION_GRANT_ACTION_SCOPE);
    expect(serialized).not.toContain("static_select");
    expect(serialized).toContain("<@UOWNER1>");
    expect(serialized).toContain("contact:con_ana");
    expect(serialized).toContain("Scope: *Ops* only");
    // A card sent by an earlier build carried `<id>|<scope>`: its id still reads the same.
    expect(parseSlackGrantActionValue("pgr_card|chat").requestId).toBe("pgr_card");
    expect(parseSlackGrantActionValue("pgr_card").requestId).toBe("pgr_card");
  });

  it("splits a plan too long for one section after a list separator, every provider named once and in order", () => {
    const short = describedCard([
      "agent nba asks to install app Blog (app:blog) 1.0.0.",
      "Gains: operation blog.read.",
    ]);
    expect(sectionsOf(short).map((section) => section.block_id)).toEqual([SLACK_APPROVAL_BODY_BLOCK_ID]);

    const providers = Array.from({ length: 150 }, (_, index) => `provider_${String(index + 1).padStart(3, "0")}`);
    const gains = `Gains: ${providers.map((id) => `credential provider ${id}`).join(", ")}, operation blog.read. Loses: nothing.`;
    expect(gains.length).toBeGreaterThan(3000);
    const long = describedCard(["agent nba asks to install app Blog (app:blog) 1.0.0.", gains, "Visible to: nba."]);
    const sections = sectionsOf(long);

    expect(sections.length).toBeGreaterThan(1);
    expect(sections[0]?.block_id).toBe(SLACK_APPROVAL_BODY_BLOCK_ID);
    for (const section of sections) expect(section.text.text.length).toBeLessThanOrEqual(3000);
    expect(new Set(long.blocks.map((block) => block.block_id)).size).toBe(long.blocks.length);
    const body = sections.map((section) => section.text.text).join("\n");
    expect([...body.matchAll(/credential provider (provider_\d{3})/g)].map((match) => match[1])).toEqual(providers);
    expect(body).toContain("operation blog.read. Loses: nothing.\nVisible to: nba.");
    expect(body).toContain("Only the owner can approve it, once.");
    expect(long.blocks.at(-1)?.type).toBe("actions");
  });

  it("cuts a run with no list separator at the limit without splitting an escaped character or an emoji", () => {
    const emoji = String.fromCodePoint(0x1f600);
    // Escaped, this `&` takes characters 2,998 to 3,002 of its line: a cut at 3,000 would split `&amp;`.
    const escaped = `${"a".repeat(2998)}&${"b".repeat(100)}`;
    // This emoji takes characters 2,999 and 3,000 of its line: a cut at 3,000 would split its surrogate pair.
    const astral = `${"c".repeat(2999)}${emoji}${"d".repeat(100)}`;
    const texts = sectionsOf(describedCard(["Intro.", escaped, astral])).map((section) => section.text.text);

    for (const text of texts) {
      expect(text.length).toBeLessThanOrEqual(3000);
      expect(wellFormed(text)).toBe(true);
    }
    expect(texts).toContain("a".repeat(2998));
    expect(texts).toContain(`&amp;${"b".repeat(100)}`);
    expect(texts).toContain("c".repeat(2999));
    expect(texts.some((text) => text.startsWith(`${emoji}${"d".repeat(100)}\n`))).toBe(true);
  });

  it("maps grant action ids to clicks", () => {
    expect(slackPermissionGrantClickFromActionId(SLACK_PERMISSION_GRANT_ACTION_FULL_ACCESS)).toBe("full-access");
    expect(slackPermissionGrantClickFromActionId(SLACK_PERMISSION_GRANT_ACTION_EXACT)).toBe("exact");
    expect(slackPermissionGrantClickFromActionId(SLACK_PERMISSION_GRANT_ACTION_IGNORE)).toBe("ignore");
    expect(slackPermissionGrantClickFromActionId(SLACK_PERMISSION_GRANT_ACTION_SCOPE)).toBe("scope");
    expect(slackPermissionGrantClickFromActionId(SLACK_APPROVAL_ACTION_APPROVE)).toBeNull();
  });

  it("shows what was granted in the final state", () => {
    const approved = buildSlackApprovalFinalMessage({
      type: "permission",
      outcome: "approved",
      decidedBy: "UADMIN1",
      detail: "Granted use tool:Bash in this chat",
    });

    expect(approved.text).toContain("Approved by <@UADMIN1>");
    expect(approved.text).toContain("Granted use tool:Bash in this chat");
    expect(JSON.stringify(approved.blocks)).not.toContain('"type":"actions"');
  });
});
