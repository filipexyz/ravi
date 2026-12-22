/**
 * The one way a message-path log line names a person or a session.
 *
 * A log line of the message path (route, session launch, runtime) must not carry a phone number, a LID, a group id, a
 * session key built from one of them, or the text of a message. This module turns each of those into a short reference:
 * `pn_9f2c41ab07` for a number, `lid_…` for a LID, `grp_…` for a group, `sess_…` for a session key.
 *
 * - **Stable:** the same number, LID or session key is the same reference on every line, in every process of this
 *   installation, so lines of one conversation still correlate. A JID (`<number>@s.whatsapp.net`) and the bare number
 *   are the same reference.
 * - **Keyed:** the reference is an HMAC with the installation's secret (the same 0600 key file the shadow comparison uses
 *   for message text, `shadowHmacKey`). A plain hash is no protection here: a phone number has a small space, and anyone
 *   holding a log could hash every number of a country and read the table. Without the key file the reference tells
 *   nothing; it is also different on another installation.
 * - **Generic:** it does not know which channel the value came from. Slack ids, Omni peers and WhatsApp numbers go through
 *   the same function.
 *
 * How the operator goes back from a reference to a person or a session: the line that starts a session carries the
 * `sessionName` (a name the operator already sees in `ravi sessions list`) beside the `sessionRef` of its key, and every
 * later line of that conversation carries the same reference. To find the lines of a known number or session key, run
 * `logRef(...)` on it (it is the same installation key), or read the reference off the session-start line.
 *
 * A log line never carries the text of an answer: `answerChars` (its length) is the only thing a line may say about it.
 */

import { createHmac } from "node:crypto";
import { shadowHmacKey } from "./shadow.js";

/** What a reference names; it is the prefix of the reference, so a line reads `peer=pn_…` or `session=sess_…`. */
export type LogRefKind = "pn" | "lid" | "grp" | "sess" | "id";

/** Bumped only if the derivation changes, which would break correlation with old lines. */
const LOG_REF_DOMAIN = "ravi.logref.v1";
/** 40 bits: short enough to read in a log, long enough that two people of one installation do not collide in practice. */
const LOG_REF_HEX_CHARS = 10;
/** What a line says when the installation key cannot be read: never a hash made without the key. */
const LOG_REF_UNAVAILABLE = "ref_unavailable";

interface ClassifiedValue {
  readonly kind: LogRefKind;
  /** The value reduced to what identifies it, so a JID and the bare number are one reference. */
  readonly normalized: string;
}

/** A session key is `agent:<agent>:<scope>:<peer…>`; what makes it identify a person is the whole string. */
const SESSION_KEY = /^agent:[^:]+:./;

function classify(value: string): ClassifiedValue {
  const trimmed = value.trim();
  if (SESSION_KEY.test(trimmed)) return { kind: "sess", normalized: trimmed };
  const lower = trimmed.toLowerCase();
  if (lower.endsWith("@lid")) return { kind: "lid", normalized: lower.slice(0, -"@lid".length) };
  if (lower.startsWith("lid:")) return { kind: "lid", normalized: lower.slice("lid:".length) };
  if (lower.endsWith("@g.us")) return { kind: "grp", normalized: lower.slice(0, -"@g.us".length) };
  if (lower.startsWith("group:")) return { kind: "grp", normalized: lower.slice("group:".length) };
  const user = lower.replace(/@(?:s\.whatsapp\.net|c\.us)$/, "");
  // A WhatsApp device suffix (`5500000000001:12@s.whatsapp.net`) is the same person.
  const deviceless = /^\d+:\d+$/.test(user) ? user.slice(0, user.indexOf(":")) : user;
  return { kind: /^\+?\d+$/.test(deviceless) ? "pn" : "id", normalized: deviceless.replace(/^\+/, "") };
}

/**
 * The reference of a phone number, JID, LID, group id, session key or other peer id, for a log line. `key` is a test
 * seam: production callers never pass it, the installation key is read from the state directory.
 */
export function logRef(value: string | null | undefined, key?: Buffer): string {
  if (value === null || value === undefined || value === "") return "none";
  const { kind, normalized } = classify(value);
  let secret: Buffer;
  try {
    secret = key ?? shadowHmacKey();
  } catch {
    // no-cause: a log helper must never fail the message path; the line says the reference is unavailable.
    return LOG_REF_UNAVAILABLE;
  }
  const digest = createHmac("sha256", secret)
    .update(`${LOG_REF_DOMAIN}\0${kind}\0${normalized}`)
    .digest("hex")
    .slice(0, LOG_REF_HEX_CHARS);
  return `${kind}_${digest}`;
}
