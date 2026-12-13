/**
 * The one rule for runtime credential label characters, and the one place that formats a label
 * (or a line that embeds one) for human output. No imports: every module that prints a label,
 * including the store and the secret-shape check, depends on this file and not on each other.
 */

/**
 * Characters a label must never carry: C0/C1 controls (newline, carriage return, NEL...), the soft
 * hyphen, line and paragraph separators, bidi marks, overrides and isolates, zero-width and
 * invisible operators, the BOM, Unicode tag characters and lone surrogates. A label is printed
 * inside one line of `runtime credentials status|list` and `doctor`; any of these could print a
 * forged second line or hide text.
 */
const UNSAFE_SOURCE =
  "[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff\\u{E0000}-\\u{E007F}]|\\p{Cs}";
const UNSAFE = new RegExp(UNSAFE_SOURCE, "u");
const UNSAFE_GLOBAL = new RegExp(UNSAFE_SOURCE, "gu");

export const RUNTIME_CREDENTIAL_LABEL_UNSAFE_MESSAGE = "Credential label must not contain control characters";

/** True when the label carries a character the rule above refuses. */
export function hasUnsafeRuntimeCredentialLabelCharacter(label: string): boolean {
  return UNSAFE.test(label);
}

function escapeCodePoint(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * Any text that embeds a label (a warning, an error, a refusal), made safe for one logical line of
 * human output: every unsafe character is written as `\uXXXX` (`\u{XXXXX}` above the BMP).
 */
export function displayRuntimeCredentialText(text: string): string {
  return text.replace(UNSAFE_GLOBAL, escapeCodePoint);
}

/** Blank characters a label may pad itself with: the ASCII space and the other Unicode spaces (no controls). */
const LABEL_SPACE_RUN = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u3164]{2,}/g;

/**
 * A label in its own field of human output: unsafe characters escaped (as above) and every run of two
 * or more blank characters shown as one space. Stored labels keep their value; only the display changes.
 */
export function displayRuntimeCredentialLabel(label: string): string {
  return displayRuntimeCredentialText(label).replace(LABEL_SPACE_RUN, " ");
}

/**
 * The grammar of the identifier fields of a credential (runtime provider, upstream provider, auth
 * method): lowercase letters and digits, then up to 63 more of letters, digits, `.`, `_` or `-`.
 * No space, `=` or control can pass, so a stored value cannot print a forged `key=value` line in
 * `runtime credentials status|list`. Checked on the raw value, before any trim.
 */
const IDENTIFIER = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const RUNTIME_CREDENTIAL_IDENTIFIER_FIELDS = ["runtimeProvider", "upstreamProvider", "authMethod"] as const;
export type RuntimeCredentialIdentifierField = (typeof RUNTIME_CREDENTIAL_IDENTIFIER_FIELDS)[number];

const IDENTIFIER_FLAG: Record<RuntimeCredentialIdentifierField, string> = {
  runtimeProvider: "--provider",
  upstreamProvider: "--upstream",
  authMethod: "--auth-method",
};

/** True when the value follows the identifier grammar above. */
export function isRuntimeCredentialIdentifier(value: string): boolean {
  return IDENTIFIER.test(value);
}

/** The refusal message for an identifier field; it never echoes the refused value. */
export function runtimeCredentialIdentifierMessage(field: RuntimeCredentialIdentifierField): string {
  return `${IDENTIFIER_FLAG[field]} must be a lowercase identifier: letters, digits, '.', '_' or '-', up to 64 characters`;
}

/**
 * An identifier field in its own `key=value` slot of human output. A value stored before the grammar
 * existed may hold anything: controls are escaped (as in labels) and every blank or `=` is written as
 * `\uXXXX`, so the field stays one token and cannot start a forged `key=value` pair.
 */
export function displayRuntimeCredentialIdentifier(value: string): string {
  if (isRuntimeCredentialIdentifier(value)) return value;
  return displayRuntimeCredentialText(value).replace(/[\s=   -   　ㅤ]/gu, escapeCodePoint);
}
