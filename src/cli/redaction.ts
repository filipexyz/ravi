const RCTX_TOKEN_PATTERN = /rctx_[A-Za-z0-9_-]+/g;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const API_TOKEN_PATTERN = /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g;
const REDACTION_MARKER_PATTERN = /^\[REDACTED(?::(?:path|rctx|token|content(?: length=\d+)?))?\]$/;
const CONTENT_KEY_PATTERN =
  /^(?:body|caption|content|fileName|inputName|instructions|message|output|prompt|query|reason|sourceName|subject|text|title)$/i;
const SECRET_KEY_SEGMENTS = new Set(["password", "passwords", "secret", "secrets", "token", "tokens"]);
const SAFE_NUMERIC_SECRET_SUFFIXES = new Set(["chars", "count", "length"]);
const PATH_KEYS = new Set(["cwd", "exe", "execpath", "outputdir"]);
const SAFE_PUBLIC_PATH_KEYS = new Set(["route"]);
const URL_KEYS = new Set(["endpoint"]);
const COMMAND_KEYS = new Set(["command", "commandline", "shellcommand"]);
const SECRET_KEYS = new Set([
  "accesstoken",
  "apikey",
  "authorization",
  "contextkey",
  "credential",
  "credentials",
  "credentialref",
  "credentialsref",
  "password",
  "refreshtoken",
  "secret",
  "secretref",
  "token",
]);

function normalizeKey(key: string): string {
  return key.replace(/[-_]/g, "").toLowerCase();
}

function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[.\s_-]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

function isSecretKey(key: string): boolean {
  if (SECRET_KEYS.has(normalizeKey(key))) return true;
  const segments = keySegments(key);
  if (segments.some((segment) => SECRET_KEY_SEGMENTS.has(segment))) return true;
  return segments.some((segment, index) => segment === "key" && ["api", "private"].includes(segments[index - 1] ?? ""));
}

function isTypedSecretMetadata(key: string, value: unknown): boolean {
  const segments = keySegments(key);
  const suffix = segments.at(-1);
  if (typeof value === "number" && SAFE_NUMERIC_SECRET_SUFFIXES.has(suffix ?? "")) return true;
  if (typeof value === "boolean" && segments.length > 1) return true;
  const compoundTokenKey =
    !["token", "tokens"].includes(normalizeKey(key)) &&
    segments.some((segment) => segment === "token" || segment === "tokens");
  if (compoundTokenKey && (typeof value === "number" || typeof value === "boolean")) return true;
  return false;
}

function parentNamesSecret(parent: Readonly<Record<string, unknown>> | undefined, value: unknown): boolean {
  return typeof parent?.key === "string" && isSecretKey(parent.key) && !isTypedSecretMetadata(parent.key, value);
}

const ISSUE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ISSUE_PATH_STRING_PATTERN = /^(?:[A-Za-z0-9_<>-]{1,64}|<unknown>)$/;
const ISSUE_MESSAGE_MAX_LENGTH = 200;

export interface PublicValidationIssue {
  path: (string | number)[];
  code: string;
  message: string;
}

/** Unknown request keys are data; expose only bounded field-name identifiers. */
export function publicValidationFieldName(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[a-z][A-Za-z0-9_-]{0,63}$/.test(value)) return undefined;
  if (/^(?:ctx_|rctx_)/i.test(value) || isSecretKey(value) || sanitizePublicValue(value) !== value) return undefined;
  return value;
}

function isValidationIssue(value: Readonly<Record<string, unknown>> | undefined): boolean {
  return Boolean(
    value && Array.isArray(value.path) && typeof value.code === "string" && typeof value.message === "string",
  );
}

function isValidationIssueMessage(key: string, parent: Readonly<Record<string, unknown>> | undefined): boolean {
  return key === "message" && isValidationIssue(parent);
}

function projectIssuePath(value: unknown): Array<string | number> | undefined {
  if (!Array.isArray(value)) return undefined;
  const path: Array<string | number> = [];
  for (const item of value.slice(0, 16)) {
    if (typeof item === "number" && Number.isInteger(item)) {
      path.push(item);
      continue;
    }
    if (typeof item !== "string") continue;
    const sanitized = sanitizePublicValue(item);
    if (typeof sanitized === "string" && ISSUE_PATH_STRING_PATTERN.test(sanitized)) path.push(sanitized);
  }
  return path;
}

function projectIssueMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (!trimmed || isStandalonePath(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "file:") return undefined;
  } catch {
    // Validation copy is not a URL.
  }
  const sanitized = sanitizePublicString(trimmed);
  if (!sanitized) return undefined;
  return sanitized.length > ISSUE_MESSAGE_MAX_LENGTH
    ? `${sanitized.slice(0, ISSUE_MESSAGE_MAX_LENGTH - 3)}...`
    : sanitized;
}

/** Project gateway/console validation issues without treating `message` as free-form content. */
export function projectPublicIssues(value: unknown): PublicValidationIssue[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const issues = value.slice(0, 32).flatMap((item): PublicValidationIssue[] => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.code !== "string" || !ISSUE_CODE_PATTERN.test(record.code)) return [];
    const path = projectIssuePath(record.path);
    if (!path) return [];
    if (record.code === "unrecognized_keys" && Array.isArray(record.keys)) {
      return record.keys.slice(0, 32).map((key) => ({
        path: [...path, publicValidationFieldName(key) ?? "<unknown>"],
        code: "unrecognized_keys",
        message: "Unknown field.",
      }));
    }
    const message = projectIssueMessage(record.message);
    if (!message) return [];
    return [{ path, code: record.code, message }];
  });
  return issues.length > 0 ? issues.slice(0, 32) : undefined;
}

/** Sanitize values before they can cross CLI, tool, gateway or audit boundaries. */
export function sanitizePublicValue(value: unknown, key?: string, parent?: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string" && REDACTION_MARKER_PATTERN.test(value)) return value;
  if (key && isSecretKey(key) && !isTypedSecretMetadata(key, value)) return "[REDACTED]";
  if (key === "value" && parentNamesSecret(parent, value)) return "[REDACTED]";
  const normalizedKey = key ? normalizeKey(key) : undefined;
  if (normalizedKey && (PATH_KEYS.has(normalizedKey) || normalizedKey.endsWith("path")) && typeof value === "string") {
    return "[REDACTED:path]";
  }
  if (normalizedKey && (URL_KEYS.has(normalizedKey) || normalizedKey.endsWith("url")) && typeof value === "string") {
    return sanitizePublicUrl(value);
  }
  if (normalizedKey && COMMAND_KEYS.has(normalizedKey) && typeof value === "string") {
    return `[REDACTED:content length=${value.length}]`;
  }
  if (normalizedKey && SAFE_PUBLIC_PATH_KEYS.has(normalizedKey) && typeof value === "string") {
    return sanitizePublicString(value);
  }
  if (key && CONTENT_KEY_PATTERN.test(key) && !isValidationIssueMessage(key, parent)) {
    if (typeof value === "string") return `[REDACTED:content length=${value.length}]`;
    return "[REDACTED:content]";
  }
  if (typeof value === "string") {
    const serialized = sanitizeSerializedContainer(value);
    if (serialized !== null) return serialized;
    if (isStandalonePath(value)) return "[REDACTED:path]";
    return sanitizePublicString(value);
  }
  if (Array.isArray(value)) return value.map((item) => sanitizePublicValue(item));
  if (value && typeof value === "object") {
    const record = value as Readonly<Record<string, unknown>>;
    const sanitized: Record<string, unknown> = {};
    for (const [nestedKey, nestedValue] of Object.entries(record)) {
      sanitized[nestedKey] = sanitizePublicValue(nestedValue, nestedKey, record);
    }
    return sanitized;
  }
  return value;
}

function sanitizeSerializedContainer(value: string): string | null {
  const trimmed = value.trim();
  if (!(trimmed.startsWith("{") && trimmed.endsWith("}")) && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return null;
    return JSON.stringify(sanitizePublicValue(parsed));
  } catch {
    return null;
  }
}

function sanitizePublicUrl(value: string): string {
  if (isStandalonePath(value)) return "[REDACTED:path]";
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return "[REDACTED:path]";
    if (url.protocol !== "http:" && url.protocol !== "https:") return sanitizePublicString(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.origin;
  } catch {
    return sanitizePublicString(value);
  }
}

function isStandalonePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/|\.\.?[\\/])/.test(value);
}

/**
 * Context keys (`rctx_`), context ids (`ctx_`), bearer tokens and API tokens inside free text, replaced by a visible
 * marker. An `Authorization` (or `Proxy-Authorization`) value is always redacted, whatever its scheme, in the forms
 * `redactAuthorizationValues` lists; a bare bearer token needs at least 16 characters and a digit, so prose such as
 * "the bearer token expired" stays as written (review of #1383).
 */
export function redactSecretsInText(value: string): string {
  // The Authorization pass runs first: a marker inserted earlier would put a `]` inside the value and end it early.
  return redactAuthorizationValues(value)
    .replace(RCTX_TOKEN_PATTERN, "[REDACTED:rctx]")
    .replace(TEXT_CONTEXT_ID_PATTERN, "[REDACTED:ctx]")
    .replace(TEXT_BEARER_TOKEN_PATTERN, "Bearer [REDACTED]")
    .replace(API_TOKEN_PATTERN, "[REDACTED:token]");
}

const TEXT_CONTEXT_ID_PATTERN = /\bctx_[A-Za-z0-9_-]{8,}/g;
// The key and its separator. Only spaces and tabs may sit around the separator: a line break ends the field, so an
// empty header never takes the next line as its value (Codex review of d02e65e, B13).
const AUTHORIZATION_KEY_PATTERN = /\bAuthorization(["']?)[ \t]*([:=])[ \t]*/gi;
// A known scheme stays readable in front of the marker; an unknown first word is redacted with the rest.
const AUTHORIZATION_SCHEME_PATTERN =
  /(?:Bearer|Basic|Token|Digest|Negotiate|NTLM|Kerberos|HOBA|Mutual|AWS4-HMAC-SHA256|SCRAM-SHA-1|SCRAM-SHA-256|vapid|DPoP|PrivateToken|OAuth)[ \t]+(?=[^\s])/iy;

function isBlank(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

/** Where a single-token value ends: the next space, line break, quote, comma, semicolon, `&`, `}` or `]`. */
function tokenEnd(text: string, from: number): number {
  let j = from;
  while (j < text.length && !/[\s"',;&}\]]/.test(text[j] as string)) j++;
  return j;
}

/**
 * Redacts the value of every `Authorization` field, whatever its scheme (Codex review of d02e65e, N9), in one forward
 * pass (linear in the length of the text):
 * - a quoted value (`"Authorization": "…"`, `Authorization: '…'`): everything up to the closing quote on the same
 *   line, escaped quotes included (`Digest username=\"x\", response=\"…\"`);
 * - a list (`"authorization": ["…", "…"]`): every item on the same line, quoted or bare, each as above, with the
 *   separators and the fields after the list kept;
 * - a header line (`Authorization: Negotiate …`, `Proxy-Authorization: …`): the rest of the line;
 * - a quoted key with a bare value, or the `=` form (`authorization=…`): one token, up to the next space, quote,
 *   comma, semicolon, `&`, `}` or `]`, after an optional known scheme.
 * A known scheme (`Bearer`, `Basic`, `Digest`, `Negotiate`, `AWS4-HMAC-SHA256`, …) stays in front of the marker. A
 * field with no value (`Authorization:` at the end of a line) is left alone, and so is every following line.
 */
export function redactAuthorizationValues(text: string): string {
  const out: string[] = [];
  let copied = 0;
  /** Redacts the value that starts at `i`; returns where it ends. */
  const redactValue = (i: number, keyQuoted: boolean, separator: string | undefined): number => {
    let start = i;
    let end = i;
    const open = text[i];
    if (open === '"' || open === "'") {
      start = i + 1;
      end = start;
      while (end < text.length && text[end] !== open && text[end] !== "\n") {
        end += text[end] === "\\" && end + 1 < text.length && text[end + 1] !== "\n" ? 2 : 1;
      }
    } else if (separator === ":" && !keyQuoted) {
      while (end < text.length && text[end] !== "\n") end++;
      while (end > start && isBlank(text[end - 1])) end--;
    } else {
      AUTHORIZATION_SCHEME_PATTERN.lastIndex = start;
      const scheme = AUTHORIZATION_SCHEME_PATTERN.exec(text);
      end = tokenEnd(text, scheme ? start + scheme[0].length : start);
    }
    if (end > start) {
      AUTHORIZATION_SCHEME_PATTERN.lastIndex = start;
      const scheme = AUTHORIZATION_SCHEME_PATTERN.exec(text);
      const keep = scheme && start + scheme[0].length < end ? scheme[0].length : 0;
      out.push(text.slice(copied, start + keep), "[REDACTED]");
      copied = end;
    }
    return end;
  };
  AUTHORIZATION_KEY_PATTERN.lastIndex = 0;
  for (let match = AUTHORIZATION_KEY_PATTERN.exec(text); match; match = AUTHORIZATION_KEY_PATTERN.exec(text)) {
    const keyQuoted = match[1] !== "";
    const separator = match[2];
    let i = match.index + match[0].length;
    const inList = text[i] === "[";
    if (inList) {
      i++;
      while (isBlank(text[i])) i++;
    }
    let end = redactValue(i, keyQuoted, separator);
    // Every item of a list on the same line (CodeRabbit on 980298c): past the closing quote, a comma and the next item.
    while (inList) {
      let k = end;
      const open = text[i];
      if ((open === '"' || open === "'") && text[k] === open) k++;
      while (isBlank(text[k])) k++;
      if (text[k] !== ",") break;
      k++;
      while (isBlank(text[k])) k++;
      if (k >= text.length || /[\s\],}]/.test(text[k] as string)) break;
      i = k;
      end = Math.max(redactValue(i, keyQuoted, separator), k);
    }
    AUTHORIZATION_KEY_PATTERN.lastIndex = Math.max(end, match.index + match[0].length);
  }
  out.push(text.slice(copied));
  return out.join("");
}

const TEXT_BEARER_TOKEN_PATTERN = /\bBearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{16,}=*/gi;

function sanitizePublicString(value: string): string {
  return value
    .replace(RCTX_TOKEN_PATTERN, "[REDACTED:rctx]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]")
    .replace(API_TOKEN_PATTERN, "[REDACTED:token]");
}
