/**
 * What the Console may send to, and get back from, each read on the Console control list.
 *
 * One contract per read, kept next to the list (`eligibility.ts`) and copied to the Console
 * (`apps/console/src/server/console/installation-gateway-reads.json`, checked equal by a test):
 * - `input`: the only body keys the Console may send. Free-text searches (`chats --query`, `tasks --text`), raw provider
 *   data (`--include-raw`), field selection and live runtime state are not on it: a search over message text answers
 *   yes or no about that text, which is reading it.
 * - `fields`: the only item fields that come back, as dotted paths, and only when the value is a string, number,
 *   boolean or null. Identifiers, kinds, counts and times; never message text, titles, questions, answers, prompts,
 *   configuration or provenance. A field a read gains later stays out until someone names it here.
 *
 * The gateway applies both, for every holder of the key (`gateway-boundary.ts`); the relay only carries the answer, and the
 * Console refuses, without storing it, an answer with anything else. A refusal carries only its code.
 */
import { CONSOLE_CONTROL_READS, type ConsoleRead } from "./eligibility.js";

export type { ConsoleRead };

/** The longest string an input value may be: filters and ids, never text. */
export const READ_INPUT_MAX_STRING = 200;

/** The read a gateway path names, or null. A path with a query string names none: the body carries the input. */
export function consoleReadForPath(path: string): ConsoleRead | null {
  for (const read of Object.values(CONSOLE_CONTROL_READS)) if (read.path === path) return read;
  return null;
}

/** Why this body may not go to the read, or null. The body must be a JSON object of the read's input keys only. */
export function refuseReadInput(read: ConsoleRead, body: string | undefined): string | null {
  if (body === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // no-cause: A body that is not JSON is refused as malformed; nothing of it is echoed back.
    return "The body must be a JSON object";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "The body must be a JSON object";
  const allowed = new Set(read.input);
  for (const [key, value] of Object.entries(parsed)) {
    if (!allowed.has(key)) return "The body names an option this read does not take through Console control";
    const scalar =
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= READ_INPUT_MAX_STRING);
    if (!scalar) return "Each option is a short string, a number or a boolean";
  }
  return null;
}

function at(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function put(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (typeof next === "object" && next !== null) current = next as Record<string, unknown>;
    else {
      const created: Record<string, unknown> = {};
      current[part] = created;
      current = created;
    }
  }
  current[parts[parts.length - 1]!] = value;
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A refusal or failure as the Console gets it: the code only. */
export function readErrorBody(code: string): string {
  return JSON.stringify({ success: false, error: { code: ERROR_CODE.test(code) ? code : "GATEWAY_ERROR" } });
}

/**
 * The answer cut to the read's contract: `{ total, items }` with only the named scalar fields of each item. An error
 * answer keeps its code only. An answer that is not the expected JSON becomes an error, never text.
 */
export function projectReadAnswer(read: ConsoleRead, status: number, body: string): { status: number; body: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // no-cause: A gateway answer that is not JSON carries nothing the contract names; only that it failed goes back.
    return { status: 502, body: readErrorBody("ANSWER_NOT_RELAYED") };
  }
  if (status < 200 || status > 299) {
    const code = at(parsed, "error.code");
    return { status, body: readErrorBody(typeof code === "string" ? code : "GATEWAY_ERROR") };
  }
  const list = at(parsed, read.list);
  if (!Array.isArray(list)) return { status: 502, body: readErrorBody("ANSWER_NOT_RELAYED") };
  const total = at(parsed, read.total);
  const items = list.map((item) => {
    const out: Record<string, unknown> = {};
    for (const field of read.fields) {
      const value = at(item, field);
      if (isScalar(value)) put(out, field, value);
    }
    return out;
  });
  return {
    status,
    body: JSON.stringify({ total: typeof total === "number" && Number.isFinite(total) ? total : null, items }),
  };
}
