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
import { logger } from "../utils/logger.js";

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
  /** `--options` exactly as typed, before it is split and trimmed: what the invisible-character check reads. */
  optionsRaw?: string | null;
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
  "Pass the question itself: --ask '<one line, up to 280 characters>' [--options '<choice>; <choice>'] [--recommend '<exact text of one unique option>']. The report stays the context the parent reads.";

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

/**
 * What a button or a radio option shows (the full text is what is recorded): it fits a Slack radio (75 characters)
 * with its number in front ("6. "), so it is never cut where the owner confirms it.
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
  /** What a button or radio shows (up to 70 characters, the start of the full text). */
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
 * Characters the owner cannot see but that are recorded: by Unicode property, not by list. Controls (Cc), format
 * characters (Cf: bidi controls and isolates, zero-width marks, tags), lone surrogates (Cs: the database joins one
 * with the next character into a tag), default-ignorable code points (variation
 * selectors, Hangul fillers, invisible operators), line and paragraph separators (Zl, Zp) and the blank braille
 * pattern U+2800. Tab and line breaks are plain whitespace. Narrow exceptions inside emoji, which are visible shapes:
 * the zero-width joiner right after a pictograph (and its modifier or selector) and right before another, the
 * variation selector right after a pictograph (its immediate neighbour, not a modifier), and the keycap sequence digit/#/* + selector + U+20E3. Tag characters
 * (U+E0000–E007F) have no exception: subdivision flags are not accepted.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;

function hiddenCharacter(value: string): string | null {
  const chars = [...value];
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]!;
    if (char === "\t" || char === "\n" || char === "\r" || !HIDDEN.test(char)) continue;
    // Walk back over a skin-tone modifier and a variation selector to the pictograph this joiner or selector follows.
    let back = index - 1;
    if (char === "\u200D" && chars[back] === "\uFE0F") back--;
    if (back >= 0 && EMOJI_MODIFIER.test(chars[back]!)) back--;
    const afterPictograph = back >= 0 && PICTOGRAPH.test(chars[back]!);
    // The variation selector counts only right after the pictograph itself, never after a skin-tone modifier.
    if (char === "\uFE0F" && PICTOGRAPH.test(chars[index - 1] ?? "")) continue;
    // A keycap: a digit, "#" or "*", then the selector, then the enclosing keycap mark (1️⃣).
    if (char === "\uFE0F" && /^[0-9#*]$/.test(chars[index - 1] ?? "") && chars[index + 1] === "\u20E3") continue;
    if (char === "\u200D" && afterPictograph && PICTOGRAPH.test(chars[index + 1] ?? "")) continue;
    return char;
  }
  return null;
}

function boundedText(value: unknown, max: number, what: string, required = true): string {
  if (value === undefined || value === null) {
    if (required) throw choiceError(`${what} is required.`);
    return "";
  }
  if (typeof value !== "string") throw choiceError(`${what} must be text.`);
  const hidden = hiddenCharacter(value);
  if (hidden)
    throw choiceError(
      `${what} tem um caractere invisível, de controle ou de direção (U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}): o dono confirma o texto que lê, então ele tem de aparecer como é gravado. Tire o caractere.`,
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
    const label = boundedText(option.label, Number.MAX_SAFE_INTEGER, `${what}.label`);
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
 * from `--ask --options` with 2 to 6 choices, the same text as before plus those choices as data (see
 * `decisionChoiceFromFlags`); from `--ask` alone or the report itself, the text and no choice. Options are never
 * guessed from free text.
 */
export function decisionWaitQuestion(input: DecisionQuestionInput & { choiceJson?: string }): {
  text: string;
  choice: DecisionChoice | null;
} {
  if (input.choiceJson !== undefined) {
    const choice = parseDecisionChoice(input.choiceJson);
    const rec = choice.recommendation;
    if (rec) {
      if (!rec.optionId)
        throw usage("Link recommendation.optionId to one option in --choice-json, or omit the recommendation.");
      // A reason may be free prose. Only a literal match to a single different action is contradictory.
      const matches = choice.options.filter((option) => option.label === rec.text || option.fullText === rec.text);
      if (matches.length === 1 && matches[0]!.id !== rec.optionId)
        throw usage(
          "recommendation.text names a different option. Match recommendation.optionId or explain the reason.",
        );
    }
    return { text: formatDecisionChoice(choice), choice };
  }
  const question = resolveDecisionQuestion(input);
  const choice = decisionChoiceFromFlags(question, input);
  if (question.options.length >= 2 && question.recommendation && !choice)
    throw usage("An option cannot fit a button. Please omit --recommend or use --choice-json with valid short labels.");
  if (choice && question.recommendation && !choice.recommendation?.optionId)
    throw usage(
      "Copy exactly one unique option into --recommend. Put the reason in --ask, use --choice-json with recommendation.optionId, or omit --recommend.",
    );
  return { text: choice ? formatDecisionChoice(choice) : formatDecisionQuestion(question), choice };
}

function flagError(message: string, cause?: unknown): CliExpectedError {
  const error = new CliExpectedError(message, "DECISION_QUESTION_INVALID", 2);
  if (cause !== undefined) error.cause = cause;
  return error;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * What a button shows for a choice typed in `--options`: the choice itself when it fits, otherwise the longest run of
 * whole graphemes that fits with "…" after it (never half an emoji, a surrogate pair or a joined sequence); null when
 * not even the first grapheme fits.
 */
function optionLabel(fullText: string): string | null {
  if (fullText.length <= DECISION_OPTION_LABEL_MAX) return fullText;
  let label = "";
  for (const { segment } of graphemes.segment(fullText)) {
    if (label.length + segment.length > DECISION_OPTION_LABEL_MAX - 1) break;
    label += segment;
  }
  // Not even the first grapheme fits the button: there is no honest label, so the question stays plain text.
  return label.trimEnd() ? `${label.trimEnd()}…` : null;
}

/** A choice a button cannot carry: only an ellipsis, which the card would read as a cut label with nothing before it. */
function onlyEllipsis(text: string): boolean {
  return /^[\s…]*…[\s…]*$/u.test(text);
}

/**
 * The structured choice the explicit flags carry: `--options` with 2 to 6 choices becomes options as data, so the card
 * shows one button per choice. Each option's id is its position (`o1`…`o6`), its full text the choice as written, its
 * label the start of that text (cut at a whole grapheme with "…" past 70 characters), and its risk `unknown`: the owner
 * confirms before anything is recorded (a direct one-click choice is not offered from these flags). The recommendation
 * points at an option only when `--recommend` is exactly one choice's text. Nothing is read from free text: these are
 * the flags the asker typed, checked for characters the owner cannot see when `--options` has a value, and the choice
 * passes the same canonical check the store runs, so a refused one sends no report. Fewer than 2 choices, a choice
 * that is only an ellipsis, or one whose first grapheme does not fit a button keep the plain-text question.
 */
export function decisionChoiceFromFlags(
  question: DecisionQuestion,
  raw: Pick<DecisionQuestionInput, "ask" | "options" | "recommend" | "optionsRaw"> = {},
): DecisionChoice | null {
  // With `--options` given (any number of choices), the flags are checked, the plain-text questions below included.
  const optionsGiven = Boolean(raw.optionsRaw) || question.options.length > 0;
  const typed: ReadonlyArray<readonly [string, string]> = optionsGiven
    ? [
        ["--ask", raw.ask ?? ""],
        ["--options", raw.optionsRaw ?? ""],
        ...(raw.options ?? []).map((option) => ["--options", option] as const),
        ["--recommend", raw.recommend ?? ""],
      ]
    : [];
  for (const [flag, text] of typed) {
    const hidden = hiddenCharacter(text);
    if (hidden)
      throw flagError(
        `${flag} tem um caractere invisível, de controle ou de direção (U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}): o dono confirma o texto que lê, então ele tem de aparecer como é gravado. Tire o caractere.`,
      );
  }
  if (question.options.length < 2) return null;
  if (question.options.some(onlyEllipsis)) return null;
  const labels = question.options.map(optionLabel);
  if (labels.some((label) => label === null)) {
    logger.info("Decision options kept as plain text: a choice has no label that fits a button", {
      reason: "first_grapheme_too_long",
      options: question.options.length,
    });
    return null;
  }
  const options: DecisionChoiceOption[] = question.options.map((fullText, index) => ({
    id: `o${index + 1}`,
    label: labels[index]!,
    fullText,
    risk: "unknown",
  }));
  const matching = options.filter((option) => option.fullText === question.recommendation);
  const choice: DecisionChoice = {
    kind: "single",
    question: question.question,
    options,
    recommendation: question.recommendation
      ? { text: question.recommendation, optionId: matching.length === 1 ? matching[0]!.id : null }
      : null,
  };
  // The same check the store runs before writing a choice: refused here, nothing is published and no wait opens.
  let canonical: string;
  try {
    canonical = serializeDecisionChoice(parseDecisionChoice(serializeDecisionChoice(choice)));
  } catch (error) {
    throw flagError(
      `As escolhas de --options não formam botões válidos: ${(error instanceof Error ? error.message : String(error)).replace(/^--choice-json: /, "")}`,
      error,
    );
  }
  if (canonical !== serializeDecisionChoice(choice))
    throw flagError("As escolhas de --options não estão na forma canônica (textos de uma linha).");
  return choice;
}
