/**
 * The question a thread puts to its owner when it waits on a decision.
 *
 * A decision is read by a person, on whatever channel reaches them: one short question, the options when there
 * are some, and the asker's recommendation. The long context stays in the report the parent session reads; it is
 * never the question. This module is channel-free: it builds and reads plain text with line breaks and "- "
 * bullets, and each channel adapter renders that text in its own way.
 *
 * Spec: decisions (the question is short and structured).
 */

import { CliExpectedError } from "../cli/expected-error.js";

/** One line a person reads at a glance. */
export const DECISION_QUESTION_MAX = 280;
export const DECISION_OPTION_MAX = 160;
export const DECISION_OPTIONS_MAX = 6;
export const DECISION_RECOMMENDATION_MAX = 280;

const OPTIONS_HEADER = "Opções:";
const RECOMMENDATION_PREFIX = "Recomendação:";

export interface DecisionQuestionInput {
  /** `--ask`: the question in one line. */
  ask?: string | null;
  /** `--options` (split on ";"): the choices, when there are some. */
  options?: readonly string[] | null;
  /** `--recommend`: what the asker recommends. */
  recommend?: string | null;
  /** The report text: used as the question only when it already is one short line. */
  report: string;
}

export interface DecisionQuestion {
  question: string;
  options: string[];
  recommendation: string | null;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function usage(message: string): CliExpectedError {
  return new CliExpectedError(message, "DECISION_QUESTION_INVALID", 2);
}

const HOW_TO_ASK =
  "Pass the question itself: --ask '<one line, up to 280 characters>' [--options '<choice>; <choice>'] [--recommend '<what you recommend>']. The report stays the context the parent reads.";

/**
 * Resolves the question of a decision wait before anything is published, so a refused wait sends nothing and the
 * caller can run the same report again with `--ask`.
 */
export function resolveDecisionQuestion(input: DecisionQuestionInput): DecisionQuestion {
  const options = (input.options ?? []).map(oneLine).filter(Boolean);
  const recommendation = input.recommend ? oneLine(input.recommend) : "";
  let question = input.ask ? oneLine(input.ask) : "";
  if (!question) {
    if (options.length || recommendation) throw usage(`--options and --recommend need --ask. ${HOW_TO_ASK}`);
    const report = input.report.trim();
    if (report.includes("\n") || report.length > DECISION_QUESTION_MAX) {
      throw usage(
        `A decision wait needs a short question, and this report has ${report.length} characters${report.includes("\n") ? " over several lines" : ""}. ${HOW_TO_ASK}`,
      );
    }
    question = oneLine(report);
  }
  if (question.length > DECISION_QUESTION_MAX)
    throw usage(`--ask has ${question.length} characters; keep it to ${DECISION_QUESTION_MAX}. ${HOW_TO_ASK}`);
  if (options.length > DECISION_OPTIONS_MAX)
    throw usage(`At most ${DECISION_OPTIONS_MAX} choices in --options; this wait has ${options.length}.`);
  const longOption = options.find((option) => option.length > DECISION_OPTION_MAX);
  if (longOption)
    throw usage(
      `Each choice in --options has at most ${DECISION_OPTION_MAX} characters: "${longOption.slice(0, 40)}…"`,
    );
  if (recommendation.length > DECISION_RECOMMENDATION_MAX)
    throw usage(`--recommend has ${recommendation.length} characters; keep it to ${DECISION_RECOMMENDATION_MAX}.`);
  return { question, options, recommendation: recommendation || null };
}

/** The stored question: plain text a channel adapter can render. */
export function formatDecisionQuestion(question: DecisionQuestion): string {
  const lines = [question.question];
  if (question.options.length) lines.push(OPTIONS_HEADER, ...question.options.map((option) => `- ${option}`));
  if (question.recommendation) lines.push(`${RECOMMENDATION_PREFIX} ${question.recommendation}`);
  return lines.join("\n");
}

/** Reads a stored question back; null when the text is not in that shape (an older, free-form question). */
export function parseDecisionQuestion(text: string): DecisionQuestion | null {
  const lines = text.split("\n").map((line) => line.trim());
  const question = lines[0] ?? "";
  if (!question || question.length > DECISION_QUESTION_MAX) return null;
  const options: string[] = [];
  let recommendation: string | null = null;
  let inOptions = false;
  for (const line of lines.slice(1)) {
    if (!line) return null;
    if (line === OPTIONS_HEADER && !inOptions && !options.length && recommendation === null) {
      inOptions = true;
      continue;
    }
    if (inOptions && line.startsWith("- ") && recommendation === null) {
      options.push(line.slice(2).trim());
      continue;
    }
    if (line.startsWith(RECOMMENDATION_PREFIX) && recommendation === null) {
      recommendation = line.slice(RECOMMENDATION_PREFIX.length).trim();
      inOptions = false;
      continue;
    }
    return null;
  }
  if (inOptions && !options.length) return null;
  return { question, options, recommendation };
}

/** The first line of a question, bounded: what a status line or a card shows. */
export function decisionHeadline(text: string): string {
  const first =
    text
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? "";
  return first.length > DECISION_QUESTION_MAX ? `${first.slice(0, DECISION_QUESTION_MAX - 1)}…` : first;
}

/** `--options` is one value: the choices separated by ";" (a choice cannot contain ";"). */
export function splitDecisionOptions(text: string | null | undefined): string[] {
  return (text ?? "")
    .split(";")
    .map((choice) => choice.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Structured choice (card v2, PR1): one canonical representation that generates the question text.
// ---------------------------------------------------------------------------

/** What a button or a radio option can show; the full text is what is accepted and recorded. */
/**
 * A label fits a Slack radio (75 characters) with its number in front ("6. "), so it is never cut where the owner
 * confirms it.
 */
export const DECISION_OPTION_LABEL_MAX = 70;
/** The full text of a choice: an irreversible one must say the action, the target and the consequence. */
export const DECISION_OPTION_FULL_TEXT_MAX = 500;
/** The whole question a choice generates: what fits the owner's form without cutting anything. */
export const DECISION_CHOICE_TEXT_MAX = 2900;
const OPTION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const IRREVERSIBLE_MARK = " (irreversível)";

/**
 * `none`: nothing hard to undo. `irreversible`: choosing it leads to an effect that cannot be undone. `unknown`: the
 * asker did not say (every choice built from `--options` is unknown). Anything but `none` asks for confirmation.
 */
export type DecisionChoiceRisk = "none" | "irreversible" | "unknown";

export interface DecisionChoiceOption {
  /** Unique and stable within the revision; what an answer names. */
  id: string;
  /** What a button or radio shows (up to 75 characters). */
  label: string;
  /** What is shown in full before recording, and what the answer records. */
  fullText: string;
  risk: DecisionChoiceRisk;
}

export interface DecisionChoice {
  /** `single`: one of the options; `yes_no`: exactly two. "Another answer" in free text is always available. */
  kind: "single" | "yes_no";
  question: string;
  options: DecisionChoiceOption[];
  /**
   * Only a visual highlight: never preselected, never executed. Kept whole; it points at an option only when the
   * asker said so (equal text marks nothing).
   */
  recommendation: { text: string; optionId: string | null } | null;
}

const CHOICE_KEYS = new Set(["kind", "question", "options", "recommendation"]);
const OPTION_KEYS = new Set(["id", "label", "fullText", "risk"]);
const RECOMMENDATION_KEYS = new Set(["text", "optionId"]);

function choiceError(message: string): CliExpectedError {
  return new CliExpectedError(`--choice-json: ${message}`, "DECISION_CHOICE_INVALID", 2);
}

function plainRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw choiceError(`${what} must be an object.`);
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: Set<string>, what: string): void {
  // A field this version does not know (multi, date, number, expiration, ...) is refused, never ignored.
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw choiceError(`${what} has fields this version does not accept: ${unknown.join(", ")}.`);
}

/**
 * Characters that change what the owner reads without showing: bidi controls (U+202A–202E, U+2066–2069), zero-width
 * and direction marks (U+200B–200F), the byte-order mark (U+FEFF), blank fillers (U+115F, U+1160, U+3164, U+FFA0),
 * line/paragraph separators (U+2028, U+2029) and C0/C1 controls except tab and line breaks.
 */
const INVISIBLE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u115F\u1160\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\u3164\uFEFF\uFFA0]/u;

function boundedText(value: unknown, max: number, what: string, required = true): string {
  if (value === undefined || value === null) {
    if (required) throw choiceError(`${what} is required.`);
    return "";
  }
  if (typeof value !== "string") throw choiceError(`${what} must be text.`);
  const hidden = INVISIBLE.exec(value);
  if (hidden)
    throw choiceError(
      `${what} tem um caractere invisível, de controle ou de direção (U+${hidden[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}): o dono confirma o texto que lê, então ele tem de aparecer como é gravado. Tire o caractere.`,
    );
  const text = oneLine(value);
  if (required && !text) throw choiceError(`${what} is empty.`);
  if (text.length > max) throw choiceError(`${what} tem ${text.length} caracteres; o máximo é ${max}.`);
  return text;
}

/**
 * Validates a structured choice: the JSON a thread passes with `--choice-json`. Every field is checked and every
 * unknown one refused; nothing is guessed from text.
 */
export function parseDecisionChoice(raw: string): DecisionChoice {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const invalid = new CliExpectedError(
      `--choice-json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "DECISION_CHOICE_INVALID",
      2,
    );
    invalid.cause = error;
    throw invalid;
  }
  const input = plainRecord(value, "the choice");
  onlyKeys(input, CHOICE_KEYS, "the choice");
  const kind = input.kind ?? "single";
  if (kind !== "single" && kind !== "yes_no")
    throw choiceError(`kind ${JSON.stringify(kind)} is not accepted in this version; use "single" or "yes_no".`);
  const question = boundedText(input.question, DECISION_QUESTION_MAX, "question");
  if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > DECISION_OPTIONS_MAX)
    throw choiceError(`options must list 2 to ${DECISION_OPTIONS_MAX} choices.`);
  if (kind === "yes_no" && input.options.length !== 2) throw choiceError('a "yes_no" choice has exactly 2 options.');
  const seen = new Set<string>();
  const options = input.options.map((entry, index) => {
    const what = `options[${index}]`;
    const option = plainRecord(entry, what);
    onlyKeys(option, OPTION_KEYS, what);
    if (typeof option.id !== "string" || !OPTION_ID.test(option.id))
      throw choiceError(
        `${what}.id must be 1 to 32 lowercase letters, digits, "_" or "-", starting with a letter or digit.`,
      );
    if (seen.has(option.id)) throw choiceError(`${what}.id ${JSON.stringify(option.id)} is repeated.`);
    seen.add(option.id);
    const label = boundedText(option.label, DECISION_OPTION_FULL_TEXT_MAX, `${what}.label`);
    if (label.length > DECISION_OPTION_LABEL_MAX)
      throw choiceError(
        `o rótulo da opção ${JSON.stringify(option.id)} tem ${label.length} caracteres; o máximo é ${DECISION_OPTION_LABEL_MAX}, para caber inteiro no botão que o dono clica. Encurte o label (o fullText guarda o resto).`,
      );
    const fullText = boundedText(option.fullText ?? option.label, DECISION_OPTION_FULL_TEXT_MAX, `${what}.fullText`);
    const risk = option.risk ?? "unknown";
    if (risk !== "none" && risk !== "irreversible" && risk !== "unknown")
      throw choiceError(`${what}.risk must be "none", "irreversible" or "unknown".`);
    return { id: option.id, label, fullText, risk } satisfies DecisionChoiceOption;
  });
  let recommendation: DecisionChoice["recommendation"] = null;
  if (input.recommendation !== undefined && input.recommendation !== null) {
    const rec = plainRecord(input.recommendation, "recommendation");
    onlyKeys(rec, RECOMMENDATION_KEYS, "recommendation");
    const text = boundedText(rec.text, DECISION_RECOMMENDATION_MAX, "recommendation.text");
    const optionId = rec.optionId ?? null;
    if (optionId !== null && (typeof optionId !== "string" || !seen.has(optionId)))
      throw choiceError("recommendation.optionId must name one of the options.");
    recommendation = { text, optionId };
  }
  const parsed: DecisionChoice = { kind, question, options, recommendation };
  const problem = decisionChoiceProblem(parsed);
  if (problem) throw choiceError(problem);
  return parsed;
}

/** Shortens a full text to what a button shows. */
function labelFrom(fullText: string): string {
  return fullText.length > DECISION_OPTION_LABEL_MAX
    ? `${fullText.slice(0, DECISION_OPTION_LABEL_MAX - 1)}…`
    : fullText;
}

/**
 * The choice a wait asked with `--options`: the same choices as data, in order, with stable ids (`o1`, `o2`, ...),
 * risk `unknown` (the asker did not say) and the recommendation kept whole and pointing at no option. Null when the
 * question has no options. Its text is byte for byte the text `formatDecisionQuestion` gives the same input.
 */
export function decisionChoiceFromQuestion(question: DecisionQuestion): DecisionChoice | null {
  if (question.options.length < 2) return null;
  return {
    kind: "single",
    question: question.question,
    options: question.options.map((fullText, index) => ({
      id: `o${index + 1}`,
      label: labelFrom(fullText),
      fullText,
      risk: "unknown",
    })),
    recommendation: question.recommendation ? { text: question.recommendation, optionId: null } : null,
  };
}

/** The stored question text a choice generates: what every reader without structure sees. */
export function formatDecisionChoice(choice: DecisionChoice): string {
  return formatDecisionQuestion({
    question: choice.question,
    options: choice.options.map((option) =>
      option.risk === "irreversible" ? `${option.fullText}${IRREVERSIBLE_MARK}` : option.fullText,
    ),
    recommendation: choice.recommendation?.text ?? null,
  });
}

/** The canonical serialization: field order fixed, so two equal choices compare equal as text. */
export function serializeDecisionChoice(choice: DecisionChoice): string {
  return JSON.stringify({
    kind: choice.kind,
    question: choice.question,
    options: choice.options.map((option) => ({
      id: option.id,
      label: option.label,
      fullText: option.fullText,
      risk: option.risk,
    })),
    recommendation: choice.recommendation
      ? { text: choice.recommendation.text, optionId: choice.recommendation.optionId }
      : null,
  });
}

/** A stored choice read back; null for a row without one or with one this version cannot read. */
export function readStoredDecisionChoice(raw: string | null | undefined): DecisionChoice | null {
  if (!raw) return null;
  try {
    return parseDecisionChoice(raw);
  } catch {
    // no-cause: A stored choice this version cannot read leaves the question as plain text, never a guessed choice.
    return null;
  }
}

/** Whether recording this option needs the person to confirm its full effect first. */
export function decisionOptionNeedsConfirmation(option: DecisionChoiceOption): boolean {
  return option.risk !== "none";
}

/**
 * Why a choice cannot be shown whole to the person who confirms it, or null. The owner clicks the label and the full
 * text is what is recorded, so each label MUST be the start of its full text (a cut label ends in "…"), and the
 * whole generated question MUST fit the form without cutting. In Portuguese: it reaches the agent that asked.
 */
export function decisionChoiceProblem(choice: DecisionChoice): string | null {
  for (const option of choice.options) {
    const start = option.label.endsWith("…") ? option.label.slice(0, -1) : option.label;
    if (!start.trim() || !option.fullText.startsWith(start))
      return `a opção ${JSON.stringify(option.id)} tem rótulo que não é o começo do texto completo: quem clica lê o rótulo e o texto completo é o que fica gravado. Comece o fullText pelo label.`;
  }
  const length = formatDecisionChoice(choice).length;
  if (length > DECISION_CHOICE_TEXT_MAX)
    return `a pergunta com as opções tem ${length} caracteres e não cabe inteira no formulário (máximo ${DECISION_CHOICE_TEXT_MAX}). Encurte as opções ou a recomendação.`;
  return null;
}

/**
 * The question a decision wait records: from an explicit `--choice-json`, the generated text and its options as data;
 * from the old flags (`--ask/--options/--recommend`, or the report itself), the text exactly as before and no choice.
 * Options are never guessed from text.
 */
export function decisionWaitQuestion(input: DecisionQuestionInput & { choiceJson?: string }): {
  text: string;
  choice: DecisionChoice | null;
} {
  if (input.choiceJson !== undefined) {
    const choice = parseDecisionChoice(input.choiceJson);
    return { text: formatDecisionChoice(choice), choice };
  }
  return { text: formatDecisionQuestion(resolveDecisionQuestion(input)), choice: null };
}
