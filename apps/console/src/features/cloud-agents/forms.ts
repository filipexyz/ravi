// Checks for what people type into the cloud agents forms, run in the
// browser before a request. The server checks everything again; these only
// turn the common mistakes into a sentence beside the field.

import type { CloudTriggerSource } from "@/server/console/cloud-agents/types";

import { parseBudgetInput } from "./format";

export type Parsed<T> = { value: T; error: null } | { value: null; error: string };

const ok = <T>(value: T): Parsed<T> => ({ value, error: null });
const fail = <T>(error: string): Parsed<T> => ({ value: null, error });

/** A secret's name as agents name it in `cloud.secrets`: STRIPE_API_KEY. */
export function parseSecretName(raw: string): Parsed<string> {
  const name = raw.trim();
  if (!name) return fail("Name the secret, such as STRIPE_API_KEY.");
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) {
    return fail("Capital letters, digits and _, starting with a letter, 2 to 64 characters, such as STRIPE_API_KEY.");
  }
  return ok(name);
}

const HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Hosts separated by commas, spaces or lines: api.stripe.com. 1 to `max`. */
export function parseHosts(raw: string, max = 10): Parsed<string[]> {
  const items = raw
    .split(/[\s,]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) return fail("Add at least one host the secret may be sent to, such as api.stripe.com.");
  const hosts = [...new Set(items)];
  const bad = hosts.find((host) => !HOST.test(host));
  if (bad) {
    if (bad.includes("/") || bad.includes(":")) return fail(`Write the host only, without https:// or a path: ${bad.replace(/^[a-z]+:\/\//, "").split(/[/:]/)[0]}.`);
    return fail(`${bad} isn't a host name. Use names such as api.stripe.com.`);
  }
  if (hosts.length > max) return fail(`At most ${max} hosts.`);
  return ok(hosts);
}

/** A monthly cap in US$; empty means no cap. */
export function parseUsdCap(raw: string): Parsed<number | null> {
  const text = raw.trim().replace(",", ".");
  if (!text) return ok(null);
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) return fail("An amount in US$ above 0, or empty for no cap.");
  return ok(Math.round(value * 100) / 100);
}

/** A whole number from `min` to `max`; empty is `fallback`. */
export function parseWholeNumber(raw: string, min: number, max: number, fallback: number): Parsed<number> {
  const text = raw.trim();
  if (!text) return ok(fallback);
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) return fail(`A whole number from ${min} to ${max}.`);
  return ok(value);
}

export const TOPUP_MIN_BRL = 20;
export const TOPUP_MAX_BRL = 5_000;

/** A top-up in R$, typed the Brazilian way ("1.000,50") or with a dot ("50.5"). */
export function parseTopupBrl(raw: string): Parsed<number> {
  let text = raw.trim().replace(/^R\$\s*/i, "").replace(/\s+/g, "");
  if (!text) return fail("How much to add, from R$ 20,00 to R$ 5.000,00.");
  if (text.includes(",")) text = text.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(text)) text = text.replace(/\./g, "");
  const value = Number(text);
  if (!Number.isFinite(value) || value < TOPUP_MIN_BRL || value > TOPUP_MAX_BRL) return fail("From R$ 20,00 to R$ 5.000,00.");
  return ok(Math.round(value * 100) / 100);
}

/** The provider's webhook signing secret, as its console shows it. */
export function parseWebhookSecret(raw: string): Parsed<string> {
  const secret = raw.trim();
  if (!secret.startsWith("whsec_") || secret.length < 16) return fail("Paste the signing secret. It starts with whsec_.");
  return ok(secret);
}

export const ANSWER_MAX_CHARS = 4_000;

export function parseAnswer(raw: string): Parsed<string> {
  const answer = raw.trim();
  if (!answer) return fail("Write the answer first.");
  if (answer.length > ANSWER_MAX_CHARS) return fail(`At most ${ANSWER_MAX_CHARS.toLocaleString("en")} characters.`);
  return ok(answer);
}

// ---------------------------------------------------------------------------
// Triggers

export const TRIGGER_DAILY_CAP = { min: 1, max: 200, fallback: 20 } as const;
export const TRIGGER_BATCH_WINDOW = { min: 0, max: 3600, fallback: 60 } as const;
export const TRIGGER_PROMPT_MAX_CHARS = 20_000;

export type TriggerDraft = {
  agentId: string;
  source: CloudTriggerSource | "";
  baseId: string;
  viewId: string;
  events: string[];
  mailboxId: string;
  siteId: string;
  prompt: string;
  dailyCap: string;
  batchWindowSeconds: string;
  budget: string;
  enabled: boolean;
};

export type TriggerInput = {
  agent: string;
  source: CloudTriggerSource;
  filter: { baseId?: string; viewId?: string; events?: string[]; mailboxId?: string; siteId?: string };
  prompt: string;
  dailyCap: number;
  batchWindowSeconds: number;
  budgetUsd: number | null;
  enabled: boolean;
};

export type TriggerErrors = Partial<Record<"agent" | "source" | "baseId" | "prompt" | "dailyCap" | "batchWindowSeconds" | "budget", string>>;

/** The body of `POST triggers` from the form, or the errors to show beside each field. */
export function checkTrigger(draft: TriggerDraft): { input: TriggerInput; errors: null } | { input: null; errors: TriggerErrors } {
  const errors: TriggerErrors = {};
  if (!draft.agentId) errors.agent = "Pick the agent that runs.";
  if (!draft.source) errors.source = "Pick what starts a run.";
  if (draft.source === "bases" && !draft.baseId) errors.baseId = "Pick the base to watch.";
  const prompt = draft.prompt.trim();
  if (!prompt) errors.prompt = "Say what the agent should do with each batch of events.";
  else if (prompt.length > TRIGGER_PROMPT_MAX_CHARS) errors.prompt = `At most ${TRIGGER_PROMPT_MAX_CHARS.toLocaleString("en")} characters.`;
  const dailyCap = parseWholeNumber(draft.dailyCap, TRIGGER_DAILY_CAP.min, TRIGGER_DAILY_CAP.max, TRIGGER_DAILY_CAP.fallback);
  if (dailyCap.error) errors.dailyCap = dailyCap.error;
  const window = parseWholeNumber(draft.batchWindowSeconds, TRIGGER_BATCH_WINDOW.min, TRIGGER_BATCH_WINDOW.max, TRIGGER_BATCH_WINDOW.fallback);
  if (window.error) errors.batchWindowSeconds = window.error;
  const budget = parseBudgetInput(draft.budget);
  if (budget.error) errors.budget = budget.error;
  if (Object.keys(errors).length || !draft.source) return { input: null, errors };

  const filter: TriggerInput["filter"] = {};
  if (draft.source === "bases") {
    filter.baseId = draft.baseId;
    if (draft.viewId) filter.viewId = draft.viewId;
    if (draft.events.length) filter.events = [...draft.events];
  }
  if (draft.source === "mail" && draft.mailboxId.trim()) filter.mailboxId = draft.mailboxId.trim();
  if (draft.source === "pages_comments" && draft.siteId) filter.siteId = draft.siteId;
  return {
    input: {
      agent: draft.agentId,
      source: draft.source,
      filter,
      prompt,
      dailyCap: dailyCap.value!,
      batchWindowSeconds: window.value!,
      budgetUsd: budget.value,
      enabled: draft.enabled,
    },
    errors: null,
  };
}
