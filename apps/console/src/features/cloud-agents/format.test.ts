import { describe, expect, test } from "bun:test";

import type { CloudManifest } from "@/server/console/cloud-agents/types";

import {
  agentStatus,
  canFollowUp,
  continueUntil,
  creditEntryLabel,
  deliveryText,
  describeCron,
  eventLine,
  formatBrl,
  formatBytes,
  formatSeconds,
  formatSignedBrl,
  formatTokens,
  formatUsd,
  isActiveRun,
  manifestLines,
  outcomeResult,
  parseBudgetInput,
  questionStatus,
  runCost,
  runDuration,
  runPhase,
  runStatus,
  triggerLabel,
  workerStatus,
} from "./format";

const MANIFEST: CloudManifest = {
  model: "claude-sonnet-4-6",
  provider: "anthropic",
  placement: "cloud",
  writes: "ask",
  networking: "limited",
  allowedHosts: [],
  mcpServers: [],
  raviOps: ["bases", "pages"],
  secrets: [],
  repositories: [],
  memory: null,
  office: [],
  web: { search: false, fetch: false, allowedDomains: [], blockedDomains: [] },
  askHuman: false,
  workflows: false,
};

describe("cloud agents format", () => {
  test("run states read as words with a tone", () => {
    expect(runStatus("waiting_approval")).toMatchObject({ label: "Needs approval", tone: "warn" });
    expect(runStatus("waiting_input")).toMatchObject({ label: "Needs an answer", tone: "warn" });
    expect(runStatus("budget_exceeded").label).toBe("Budget reached");
    expect(isActiveRun({ status: "starting" })).toBe(true);
    expect(isActiveRun({ status: "waiting_input" })).toBe(true);
    expect(isActiveRun({ status: "completed" })).toBe(false);
    expect(canFollowUp({ status: "completed" })).toBe(true);
    expect(canFollowUp({ status: "waiting_input" })).toBe(false);
    expect(canFollowUp({ status: "stopped" })).toBe(false);
    expect(triggerLabel("event")).toBe("Event trigger");
    expect(triggerLabel("manual")).toBe("Started by a person");
    expect(agentStatus({ status: "awaiting_approval", lastError: null })).toEqual({ label: "Awaiting approval", tone: "warn" });
    expect(questionStatus("pending").label).toBe("Waiting for an answer");
    expect(workerStatus("offline")).toMatchObject({ label: "Offline", tone: "err" });
  });

  test("phases: queued, busy, waiting, open for follow-ups until 24 h after the start, ended", () => {
    const startedAt = "2026-10-19T10:00:00Z";
    const start = Date.parse(startedAt);
    expect(continueUntil({ startedAt })?.toISOString()).toBe("2026-10-20T10:00:00.000Z");
    expect(runPhase({ status: "starting", startedAt }, start)).toBe("queued");
    expect(runPhase({ status: "running", startedAt }, start)).toBe("busy");
    expect(runPhase({ status: "waiting_approval", startedAt }, start)).toBe("approval");
    expect(runPhase({ status: "waiting_input", startedAt }, start)).toBe("question");
    expect(runPhase({ status: "completed", startedAt }, start + 60_000)).toBe("can_continue");
    expect(runPhase({ status: "completed", startedAt }, start + 25 * 3_600_000)).toBe("ended");
    expect(runPhase({ status: "failed", startedAt }, start)).toBe("ended");
  });

  test("money: US$ as today, R$ the Brazilian way only for BRL amounts", () => {
    expect(formatUsd(5)).toBe("US$ 5.00");
    expect(formatUsd(0.42)).toBe("US$ 0.42");
    expect(formatUsd(0.0042)).toBe("US$ 0.0042");
    expect(formatBrl(0.42)).toBe("R$ 0,42");
    expect(formatBrl(1234.5)).toBe("R$ 1.234,50");
    expect(formatBrl(1_000_000)).toBe("R$ 1.000.000,00");
    expect(formatBrl(-0.42)).toBe("−R$ 0,42");
    expect(formatSignedBrl(50)).toBe("+R$ 50,00");
    expect(formatSignedBrl(-2.29)).toBe("−R$ 2,29");
    expect(creditEntryLabel({ kind: "topup", status: "pending" })).toEqual({ label: "Top-up", status: "Waiting for payment", tone: "warn" });
  });

  test("cost: the list-price estimate in US$ and R$ beside what credits charged", () => {
    const byok = runCost({ billingMode: "byok", chargedBrl: null, costBrl: 2.28, costUsd: 0.42, status: "completed" });
    expect(byok).toMatchObject({ spentUsd: "US$ 0.42", spentBrl: "R$ 2,28", charged: null });
    expect(byok.note).toContain("own key");
    expect(runCost({ billingMode: "byok", chargedBrl: null, costBrl: null, costUsd: 0.42, status: "running" }).spentBrl).toBeNull();
    const charged = runCost({ billingMode: "credits", chargedBrl: 2.29, costBrl: 2.28, costUsd: 0.42, status: "completed" });
    expect(charged.charged).toBe("R$ 2,29");
    const running = runCost({ billingMode: "credits", chargedBrl: null, costBrl: 1, costUsd: 0.2, status: "running" });
    expect(running.charged).toBeNull();
    expect(running.note).toBe("Ravi takes it from the credits when the run ends.");
  });

  test("delivery: the Console, a chat session or a page room", () => {
    expect(deliveryText(null).label).toBe("Stays in the Console");
    expect(deliveryText({ kind: "none" }).label).toBe("Stays in the Console");
    const chat = deliveryText({ kind: "session", sessionName: "main-dm", chat: { channel: "whatsapp", chatId: "x" } });
    expect(chat.label).toBe("WhatsApp chat");
    expect(chat.detail).toContain("the session main-dm on WhatsApp");
    expect(deliveryText({ kind: "session" }).label).toBe("Chat session");
    expect(deliveryText({ kind: "page_room", roomId: "r1" }).label).toBe("The page's chat room");
  });

  test("manifest in plain words", () => {
    const plain = manifestLines(MANIFEST);
    expect(plain[0]).toBe("Asks a person before it changes anything through Ravi's tools.");
    expect(plain).toContain("Uses Ravi as the person it acts for: bases and pages.");
    expect(plain).toContain("Reaches only package registries and its tool servers.");
    expect(plain).toContain("Runs in a cloud sandbox at Anthropic.");
    const wide = manifestLines({
      ...MANIFEST,
      writes: "auto",
      networking: "unrestricted",
      secrets: ["STRIPE_API_KEY"],
      memory: "person",
      office: ["xlsx", "pdf"],
      web: { search: true, fetch: true, allowedDomains: ["example.com"], blockedDomains: [] },
      placement: "installation",
      askHuman: true,
    });
    expect(wide[0]).toContain("without asking");
    expect(wide).toContain("Reaches any address on the internet.");
    expect(wide).toContain("Opens web pages only on example.com.");
    expect(wide).toContain("Uses the secrets STRIPE_API_KEY. Their values never enter its sandbox.");
    expect(wide).toContain("Creates and reads Excel and PDF files.");
    expect(wide).toContain("Remembers across runs, with a separate memory for each person.");
    expect(wide).toContain("Runs on a machine of this organization, not in the cloud.");
  });

  test("time, tokens and sizes", () => {
    expect(formatSeconds(42)).toBe("42s");
    expect(formatSeconds(125)).toBe("2m 05s");
    expect(formatSeconds(3_900)).toBe("1h 05m");
    expect(runDuration({ startedAt: "2026-10-19T10:00:00Z", endedAt: "2026-10-19T10:01:30Z" })).toBe("1m 30s");
    expect(runDuration({ startedAt: "2026-10-19T10:00:00Z", endedAt: null }, Date.parse("2026-10-19T10:00:09Z"))).toBe("9s");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1_234)).toBe("1.2k");
    expect(formatTokens(2_500_000)).toBe("2.5M");
    expect(formatBytes(2048)).toBe("2.0 KB");
  });

  test("budgets: empty is the agent's default, outside 0.50 to 200 is refused", () => {
    expect(parseBudgetInput("")).toEqual({ value: null, error: null });
    expect(parseBudgetInput("2,5")).toEqual({ value: 2.5, error: null });
    expect(parseBudgetInput("0.1").error).not.toBeNull();
    expect(parseBudgetInput("abc").error).not.toBeNull();
  });

  test("common crons read as sentences; others stay as typed", () => {
    expect(describeCron("0  9 * * 1-5")).toBe("Weekdays at 09:00");
    expect(describeCron("*/15 * * * *")).toBe("*/15 * * * *");
  });

  test("timeline lines for each event type", () => {
    expect(eventLine({ seq: 1, at: "", type: "message", role: "agent", text: "Hi" })).toEqual({ title: "Agent", body: "Hi", tone: "neutral" });
    expect(eventLine({ seq: 2, at: "", type: "message", role: "user", text: "Go" }, "Luis")?.title).toBe("Luis");
    expect(eventLine({ seq: 2, at: "", type: "message", role: "user", text: "Go" })?.title).toBe("Person");
    expect(eventLine({ seq: 3, at: "", type: "tool_call", tool: "bash" })?.title).toBe("Used bash");
    expect(eventLine({ seq: 4, at: "", type: "approval", tool: "ravi_bases_rows_create", status: "denied" })).toMatchObject({
      title: "ravi_bases_rows_create was denied",
      tone: "err",
    });
    expect(eventLine({ seq: 5, at: "", type: "status", status: "waiting_approval" })?.title).toBe("Needs approval");
    expect(eventLine({ seq: 7, at: "", type: "status", status: "idle:end_turn" })?.title).toBe("Finished its turn");
    expect(eventLine({ seq: 8, at: "", type: "tool_result", status: "error", text: "boom" })).toMatchObject({ title: "The tool failed", tone: "warn" });
    expect(eventLine({ seq: 6, at: "", type: "status" })).toBeNull();
    expect(eventLine({ seq: 9, at: "", type: "question", status: "pending", text: "Which month?" })).toMatchObject({ title: "Asked a question", tone: "warn" });
    expect(eventLine({ seq: 10, at: "", type: "question", status: "answered", text: "October" })?.title).toBe("Got an answer");
    expect(eventLine({ seq: 11, at: "", type: "outcome", status: "needs_revision", text: "Add totals" })).toMatchObject({
      title: "Rubric check: revising",
      body: "Add totals",
      tone: "info",
    });
    expect(eventLine({ seq: 12, at: "", type: "workflow", status: "started" })?.title).toBe("Started a workflow");
    expect(eventLine({ seq: 13, at: "", type: "workflow", status: "failed" })?.tone).toBe("err");
    expect(eventLine({ seq: 14, at: "", type: "error", status: "retrying", text: "overloaded" })).toMatchObject({ tone: "warn" });
  });

  test("rubric verdicts", () => {
    expect(outcomeResult(null)).toEqual({ label: "Not checked yet", tone: "neutral" });
    expect(outcomeResult("satisfied")).toEqual({ label: "Meets the rubric", tone: "ok" });
    expect(outcomeResult("max_iterations_reached").tone).toBe("warn");
    expect(outcomeResult("something_new").label).toBe("Something new");
  });
});
