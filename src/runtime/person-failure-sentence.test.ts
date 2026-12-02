import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  formatApproxDurationPt,
  isFixedPersonFailureSentence,
  PERSON_FAILURE_REASONS,
  PERSON_FAILURE_SENTENCES,
  personCredentialWaitNotice,
  personFailureSentence,
} from "./person-failure-sentence.js";

const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);
const MIN = 60_000;

// What a person in a chat reads when a turn fails (decision dec_51454dff79b149eda3ea514ba4483c12).
describe("person failure sentence", () => {
  it.each([...PERSON_FAILURE_REASONS])("is Portuguese, with a reason and no internal detail: %s", (reason) => {
    const sentence = personFailureSentence({ reason }, NOW);
    expect(sentence.length).toBeGreaterThan(20);
    expect(sentence).toMatch(/[ãçéêíóõú]/);
    expect(sentence).not.toMatch(/\b(?:Error|error|agent|provider|credential|operator|request id|requestId)\b/);
    expect(isFixedPersonFailureSentence(sentence)).toBe(true);
  });

  it("says when the service comes back once it knows the time", () => {
    expect(personFailureSentence({ reason: "usage_limit", retryAt: NOW + 2 * 60 * MIN }, NOW)).toBe(
      "Atingi o limite de uso do serviço de IA. Volto a responder em cerca de 2 horas.",
    );
    expect(personFailureSentence({ reason: "rate_limited", retryAt: NOW + 5 * MIN }, NOW)).toBe(
      "O serviço de IA está limitando os pedidos agora. Tente de novo em cerca de 5 minutos.",
    );
  });

  it("drops a time already past, and never invents one", () => {
    expect(personFailureSentence({ reason: "usage_limit", retryAt: NOW - MIN }, NOW)).toBe(
      PERSON_FAILURE_SENTENCES.usageLimit,
    );
    expect(personFailureSentence({ reason: "usage_limit" }, NOW)).toBe(PERSON_FAILURE_SENTENCES.usageLimit);
    expect(personFailureSentence({ reason: "no_credit", retryAt: NOW + 5 * MIN }, NOW)).toBe(
      PERSON_FAILURE_SENTENCES.noCredit,
    );
  });

  it.each([
    [10_000, "1 minuto"],
    [MIN, "1 minuto"],
    [45 * MIN, "45 minutos"],
    [89 * MIN, "89 minutos"],
    [90 * MIN, "2 horas"],
    [35 * 60 * MIN, "35 horas"],
    [36 * 60 * MIN, "2 dias"],
    [(71 * 60 + 43) * MIN, "3 dias"],
  ])("rounds %d ms for a person: %s", (ms, text) => {
    expect(formatApproxDurationPt(ms)).toBe(text);
  });

  it("tells how long a held message waits", () => {
    expect(personCredentialWaitNotice(4 * 60 * MIN)).toBe(
      "Sua mensagem fica guardada por até 4 horas e roda sozinha assim que o acesso voltar.",
    );
  });

  // External channel backends read the reason through the SDK's own schema (an independent mirror).
  it("keeps the SDK's safe-error reasons equal to the core list", () => {
    const source = readFileSync(new URL("../../packages/ravi-os-sdk/src/channel-backend.ts", import.meta.url), "utf8");
    const block = /export const CHANNEL_SAFE_ERROR_REASONS = \[([\s\S]*?)\] as const;/.exec(source)?.[1] ?? "";
    const sdkReasons = [...block.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
    expect(sdkReasons).toEqual([...PERSON_FAILURE_REASONS]);
  });
});
