import { describe, expect, test } from "bun:test";

import {
  checkTrigger,
  parseAnswer,
  parseHosts,
  parseSecretName,
  parseTopupBrl,
  parseUsdCap,
  parseWebhookSecret,
  parseWholeNumber,
  type TriggerDraft,
} from "./forms";

const DRAFT: TriggerDraft = {
  agentId: "a1",
  source: "bases",
  baseId: "b1",
  viewId: "",
  events: [],
  mailboxId: "",
  siteId: "",
  prompt: "Triage these:\n\n{{event}}",
  dailyCap: "",
  batchWindowSeconds: "",
  budget: "",
  enabled: true,
};

describe("cloud agents forms", () => {
  test("secret names follow agent.json: capitals, digits and _", () => {
    expect(parseSecretName(" STRIPE_API_KEY ")).toEqual({ value: "STRIPE_API_KEY", error: null });
    expect(parseSecretName("").error).toContain("Name the secret");
    expect(parseSecretName("stripe_key").error).not.toBeNull();
    expect(parseSecretName("1KEY").error).not.toBeNull();
    expect(parseSecretName("K").error).not.toBeNull();
    expect(parseSecretName(`K${"A".repeat(64)}`).error).not.toBeNull();
  });

  test("hosts: 1 to 10 names, no scheme or path, deduplicated", () => {
    expect(parseHosts("api.stripe.com, API.stripe.com\nfiles.stripe.com")).toEqual({ value: ["api.stripe.com", "files.stripe.com"], error: null });
    expect(parseHosts("*.example.com").value).toEqual(["*.example.com"]);
    expect(parseHosts("").error).toContain("at least one host");
    expect(parseHosts("https://api.stripe.com/v1").error).toBe("Write the host only, without https:// or a path: api.stripe.com.");
    expect(parseHosts("localhost").error).toContain("isn't a host name");
    expect(parseHosts(Array.from({ length: 11 }, (_, index) => `h${index}.example.com`).join(",")).error).toBe("At most 10 hosts.");
  });

  test("caps, counts, top-ups and secrets", () => {
    expect(parseUsdCap("")).toEqual({ value: null, error: null });
    expect(parseUsdCap("12,345")).toEqual({ value: 12.35, error: null });
    expect(parseUsdCap("0").error).not.toBeNull();
    expect(parseUsdCap("abc").error).not.toBeNull();
    expect(parseWholeNumber("", 1, 200, 20)).toEqual({ value: 20, error: null });
    expect(parseWholeNumber("201", 1, 200, 20).error).toBe("A whole number from 1 to 200.");
    expect(parseWholeNumber("2.5", 1, 200, 20).error).not.toBeNull();
    expect(parseTopupBrl("100")).toEqual({ value: 100, error: null });
    expect(parseTopupBrl("R$ 1.000,50")).toEqual({ value: 1000.5, error: null });
    expect(parseTopupBrl("5.000")).toEqual({ value: 5000, error: null });
    expect(parseTopupBrl("50.5")).toEqual({ value: 50.5, error: null });
    expect(parseTopupBrl("19,99").error).toBe("From R$ 20,00 to R$ 5.000,00.");
    expect(parseTopupBrl("5.000,01").error).not.toBeNull();
    expect(parseTopupBrl("").error).not.toBeNull();
    expect(parseWebhookSecret(" whsec_abcdefghijkl ").value).toBe("whsec_abcdefghijkl");
    expect(parseWebhookSecret("sk-ant-123").error).toContain("whsec_");
    expect(parseAnswer("  October ")).toEqual({ value: "October", error: null });
    expect(parseAnswer("   ").error).toBe("Write the answer first.");
    expect(parseAnswer("x".repeat(4001)).error).not.toBeNull();
  });

  test("a trigger: defaults for the caps, a filter that fits its source", () => {
    expect(checkTrigger(DRAFT)).toEqual({
      input: {
        agent: "a1",
        source: "bases",
        filter: { baseId: "b1" },
        prompt: "Triage these:\n\n{{event}}",
        dailyCap: 20,
        batchWindowSeconds: 60,
        budgetUsd: null,
        enabled: true,
      },
      errors: null,
    });
    const withView = checkTrigger({ ...DRAFT, viewId: "v1", events: ["row.created"], dailyCap: "5", batchWindowSeconds: "0", budget: "2" });
    expect(withView.input).toMatchObject({ filter: { baseId: "b1", viewId: "v1", events: ["row.created"] }, dailyCap: 5, batchWindowSeconds: 0, budgetUsd: 2 });
    expect(checkTrigger({ ...DRAFT, source: "mail", baseId: "b1", mailboxId: " mb1 " }).input?.filter).toEqual({ mailboxId: "mb1" });
    expect(checkTrigger({ ...DRAFT, source: "meetings" }).input?.filter).toEqual({});
  });

  test("a trigger: every missing or out-of-range field says what to fix", () => {
    const checked = checkTrigger({ ...DRAFT, agentId: "", baseId: "", prompt: " ", dailyCap: "500", batchWindowSeconds: "-1", budget: "1000" });
    expect(checked.input).toBeNull();
    expect(checked.errors).toEqual({
      agent: "Pick the agent that runs.",
      baseId: "Pick the base to watch.",
      prompt: "Say what the agent should do with each batch of events.",
      dailyCap: "A whole number from 1 to 200.",
      batchWindowSeconds: "A whole number from 0 to 3600.",
      budget: "A budget from US$ 0.50 to US$ 200.",
    });
    expect(checkTrigger({ ...DRAFT, source: "" }).errors).toEqual({ source: "Pick what starts a run." });
  });
});
