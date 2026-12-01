/**
 * Shadow comparison of a native channel against its reference path (A3 of the native-channel design, §6).
 *
 * A channel row in `shadow` mode receives everything but delivers nothing: the native driver normalizes each message
 * and records an observation, the reference path (the Omni consumer today) records the same observation for the same
 * message, and `ravi channels shadow-report` joins the two by message key and says whether the native path can take
 * over. This module is generic: it does not know which provider is on either side.
 *
 * What an observation carries never includes message text. The text is reduced to a keyed hash (HMAC with a key that
 * lives only on this machine), because a plain hash of a short message ("oi", "sim") is a dictionary lookup.
 */

import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  dbGetShadowVerdict,
  dbListShadowObservations,
  dbPruneShadowObservations,
  dbRecordShadowObservation,
  dbSaveShadowVerdict,
  type ShadowObservationRecord,
} from "../router/router-db.js";
import { getRaviStateDir } from "../utils/paths.js";

export type ShadowSource = "native" | "reference";

/** How long observations are kept. */
export const SHADOW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** A message seen by only one side is "pending" for this long before it counts as missing on the other side. */
export const SHADOW_TOLERANCE_MS = 2 * 60 * 1000;
/** Defaults of the verdict (design §6). Both can be lowered by the operator, and the verdict records what was used. */
export const SHADOW_DEFAULT_MIN_MESSAGES = 50;
export const SHADOW_DEFAULT_MIN_GROUPS = 1;
/** The report window when `--since` is not given. */
export const SHADOW_DEFAULT_WINDOW_MS = SHADOW_RETENTION_MS;

/** What each side records about one message. No message text. */
export interface ShadowFingerprint {
  /** The route peer both paths compute with the neutral layer (the chat a DM belongs to, or the group). */
  readonly chat: string;
  /** The normalized sender both paths compute (the resolved phone, or the raw sender id). */
  readonly sender: string;
  readonly isGroup: boolean;
  /** The sender reached the channel as a privacy (LID) id. Informational; it feeds the "group with LID" criterion. */
  readonly senderLid: boolean;
  readonly kind: "text" | "media" | "other";
  readonly mediaKind?: string;
  /** HMAC of the text (see `hashShadowText`), absent when the message has no text. */
  readonly textHash?: string;
  readonly quotedId?: string;
  /** The linked account itself sent it (an echo). */
  readonly fromMe: boolean;
  /** Delivered by a history sync, not live. History is reported apart and never enters the verdict. */
  readonly history: boolean;
}

export interface ShadowObservationInput {
  readonly account: string;
  readonly source: ShadowSource;
  readonly messageKey: string;
  readonly fingerprint: ShadowFingerprint;
  readonly observedAt: number;
}

/**
 * The join key between the two sides. It must not carry the channel instance (the native side names it by the channel row,
 * the Omni by a UUID): account, route peer and the provider's message id are what both paths agree on.
 */
export function shadowMessageKey(account: string, chat: string, externalId: string): string {
  return `${account}:${chat}:${externalId}`;
}

const hmacKeys = new Map<string, Buffer>();

function shadowKeyPath(stateDir: string): string {
  return join(stateDir, "channels", "shadow-hmac.key");
}

/**
 * The local key of the text hash: 32 random bytes in a 0600 file next to the other channel state, created on first use.
 * The creation is exclusive (`wx`), so the runner and the daemon, two processes, end up with the same key.
 */
export function shadowHmacKey(stateDir: string = getRaviStateDir()): Buffer {
  const cached = hmacKeys.get(stateDir);
  if (cached) return cached;
  const path = shadowKeyPath(stateDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let key: Buffer | undefined;
  try {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      key = randomBytes(32);
      writeSync(fd, key);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!key) {
    key = readFileSync(path);
    if (key.length < 32) throw new Error("shadow HMAC key file is truncated");
    // A key file with a loose mode is a credential at rest: tighten it instead of using it as is.
    chmodSync(path, 0o600);
  }
  hmacKeys.set(stateDir, key);
  return key;
}

/** Test seam: forget the cached keys. */
export function resetShadowHmacKeyCache(): void {
  hmacKeys.clear();
}

/** The keyed hash of a message text, short enough to compare and useless as a dictionary. */
export function hashShadowText(text: string, key: Buffer = shadowHmacKey()): string {
  return createHmac("sha256", key).update(text.normalize("NFC")).digest("hex").slice(0, 32);
}

let lastPruneAt = 0;

/**
 * Stores one observation. The first observation of a (account, source, message key) wins: a redelivery does not add a
 * second row, and does not change what was first seen. Returns whether a new row was stored.
 * Throws when the store is unavailable: the native driver then answers `retry`, never `accepted` (nothing was recorded).
 */
export function recordShadowObservation(input: ShadowObservationInput, now: number = Date.now()): boolean {
  if (now - lastPruneAt > 60 * 60 * 1000) {
    lastPruneAt = now;
    try {
      dbPruneShadowObservations(now - SHADOW_RETENTION_MS);
    } catch {
      // no-cause: retention is housekeeping; the record below reports the real failure if the store is down.
    }
  }
  return dbRecordShadowObservation({
    account: input.account,
    source: input.source,
    messageKey: input.messageKey,
    fingerprintJson: JSON.stringify(input.fingerprint),
    observedAt: input.observedAt,
  });
}

/** Test seam: let the next record run the retention again. */
export function resetShadowPruneClock(): void {
  lastPruneAt = 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// The report

export interface ShadowReportOptions {
  readonly now: number;
  /** Only observations newer than `now - windowMs` are read. */
  readonly windowMs?: number;
  readonly toleranceMs?: number;
  readonly minMessages?: number;
  readonly minGroups?: number;
}

export type ShadowComparedField =
  | "chat"
  | "sender"
  | "isGroup"
  | "kind"
  | "mediaKind"
  | "textHash"
  | "quotedId"
  | "fromMe";

/** A divergence on these fields blocks the verdict. The others are listed as warnings (the design asks for 0 divergence of chat and sender). */
export const SHADOW_BLOCKING_FIELDS: readonly ShadowComparedField[] = ["chat", "sender", "isGroup"];
const SHADOW_COMPARED_FIELDS: readonly ShadowComparedField[] = [
  "chat",
  "sender",
  "isGroup",
  "kind",
  "mediaKind",
  "textHash",
  "quotedId",
  "fromMe",
];

export interface ShadowDivergence {
  readonly messageKey: string;
  readonly fields: readonly ShadowComparedField[];
  readonly blocking: boolean;
}

export interface ShadowReportCounts {
  /** Messages both sides saw. */
  readonly matched: number;
  /** Of those, the ones whose fingerprints are identical. */
  readonly identical: number;
  readonly divergent: number;
  readonly onlyNative: number;
  readonly onlyReference: number;
  /** Seen by one side only, still inside the tolerance window. */
  readonly pending: number;
  /** Distinct groups, among matched messages, where a participant arrived as a LID on both sides. */
  readonly groupsWithLid: number;
  /** Left out of the comparison: history sync deliveries. */
  readonly history: number;
}

export interface ShadowReport {
  readonly account: string;
  readonly generatedAt: number;
  readonly windowStart: number;
  readonly verdict: "PASSA" | "NAO_PASSA";
  readonly reasons: readonly string[];
  readonly thresholds: { readonly minMessages: number; readonly minGroups: number; readonly toleranceMs: number };
  readonly counts: ShadowReportCounts;
  /** Capped lists, enough to act on. */
  readonly divergences: readonly ShadowDivergence[];
  readonly onlyNative: readonly string[];
  readonly onlyReference: readonly string[];
}

const SHADOW_LIST_CAP = 50;

interface ParsedObservation {
  readonly messageKey: string;
  readonly observedAt: number;
  readonly fingerprint: ShadowFingerprint;
}

function parseObservation(record: ShadowObservationRecord): ParsedObservation | null {
  try {
    const fingerprint = JSON.parse(record.fingerprintJson) as ShadowFingerprint;
    if (!fingerprint || typeof fingerprint !== "object") return null;
    return { messageKey: record.messageKey, observedAt: record.observedAt, fingerprint };
  } catch {
    // no-cause: a row the report cannot read is skipped, and it shows up as a missing observation on its side.
    return null;
  }
}

/**
 * Joins the two sides of one account. Pure: the caller reads the rows.
 *
 * Verdict (design §6): at least `minMessages` matched messages, at least `minGroups` group with a LID participant,
 * no divergence of chat or sender, nothing seen only by the reference path after the tolerance. Anything else is
 * NAO_PASSA with the reasons.
 */
export function computeShadowReport(
  account: string,
  records: readonly ShadowObservationRecord[],
  options: ShadowReportOptions,
): ShadowReport {
  const toleranceMs = options.toleranceMs ?? SHADOW_TOLERANCE_MS;
  const minMessages = options.minMessages ?? SHADOW_DEFAULT_MIN_MESSAGES;
  const minGroups = options.minGroups ?? SHADOW_DEFAULT_MIN_GROUPS;
  const windowStart = options.now - (options.windowMs ?? SHADOW_DEFAULT_WINDOW_MS);

  const native = new Map<string, ParsedObservation>();
  const reference = new Map<string, ParsedObservation>();
  let history = 0;
  for (const record of records) {
    if (record.account !== account || record.observedAt < windowStart) continue;
    const parsed = parseObservation(record);
    if (!parsed) continue;
    if (parsed.fingerprint.history) {
      history += 1;
      continue;
    }
    // The first observation of a key wins, as in the store.
    const side = record.source === "native" ? native : reference;
    if (!side.has(parsed.messageKey)) side.set(parsed.messageKey, parsed);
  }

  const divergences: ShadowDivergence[] = [];
  const onlyNative: string[] = [];
  const onlyReference: string[] = [];
  const groupsWithLid = new Set<string>();
  let matched = 0;
  let identical = 0;
  let pending = 0;

  for (const [key, left] of native) {
    const right = reference.get(key);
    if (!right) {
      if (options.now - left.observedAt >= toleranceMs) onlyNative.push(key);
      else pending += 1;
      continue;
    }
    matched += 1;
    const fields = SHADOW_COMPARED_FIELDS.filter((field) => left.fingerprint[field] !== right.fingerprint[field]);
    if (fields.length === 0) identical += 1;
    else {
      divergences.push({
        messageKey: key,
        fields,
        blocking: fields.some((field) => SHADOW_BLOCKING_FIELDS.includes(field)),
      });
    }
    if (left.fingerprint.isGroup && left.fingerprint.senderLid && right.fingerprint.senderLid) {
      groupsWithLid.add(left.fingerprint.chat);
    }
  }
  for (const [key, right] of reference) {
    if (native.has(key)) continue;
    if (options.now - right.observedAt >= toleranceMs) onlyReference.push(key);
    else pending += 1;
  }

  const blocking = divergences.filter((divergence) => divergence.blocking).length;
  const reasons: string[] = [];
  if (matched < minMessages) reasons.push(`messages: ${matched} matched, ${minMessages} required`);
  if (groupsWithLid.size < minGroups) {
    reasons.push(`groups with a LID participant: ${groupsWithLid.size}, ${minGroups} required`);
  }
  if (blocking > 0) reasons.push(`divergence of chat or sender: ${blocking}`);
  if (onlyReference.length > 0) reasons.push(`seen only by the reference path: ${onlyReference.length}`);

  return {
    account,
    generatedAt: options.now,
    windowStart,
    verdict: reasons.length === 0 ? "PASSA" : "NAO_PASSA",
    reasons,
    thresholds: { minMessages, minGroups, toleranceMs },
    counts: {
      matched,
      identical,
      divergent: divergences.length,
      onlyNative: onlyNative.length,
      onlyReference: onlyReference.length,
      pending,
      groupsWithLid: groupsWithLid.size,
      history,
    },
    divergences: divergences.slice(0, SHADOW_LIST_CAP),
    onlyNative: onlyNative.slice(0, SHADOW_LIST_CAP),
    onlyReference: onlyReference.slice(0, SHADOW_LIST_CAP),
  };
}

/** Reads the account's observations and joins them. */
export function buildShadowReport(
  account: string,
  options: Omit<ShadowReportOptions, "now"> & { readonly now?: number } = {},
): ShadowReport {
  const now = options.now ?? Date.now();
  const windowStart = now - (options.windowMs ?? SHADOW_DEFAULT_WINDOW_MS);
  const records = dbListShadowObservations(account, windowStart);
  return computeShadowReport(account, records, { ...options, now });
}

// ---------------------------------------------------------------------------------------------------------------------
// The stored verdict

/** Keeps the report as the account's last verdict. It is what lets `mode active` through (see `channel-mode.ts`). */
export function saveShadowVerdict(report: ShadowReport): void {
  dbSaveShadowVerdict({
    account: report.account,
    passed: report.verdict === "PASSA",
    reportJson: JSON.stringify(report),
    generatedAt: report.generatedAt,
  });
}

export interface StoredShadowVerdict {
  readonly account: string;
  readonly passed: boolean;
  readonly generatedAt: number;
  readonly thresholds?: ShadowReport["thresholds"];
}

/** The last verdict `shadow-report` stored for the account, or null when it was never run. */
export function lastShadowVerdict(account: string): StoredShadowVerdict | null {
  const stored = dbGetShadowVerdict(account);
  if (!stored) return null;
  let thresholds: ShadowReport["thresholds"] | undefined;
  try {
    thresholds = (JSON.parse(stored.reportJson) as Partial<ShadowReport>).thresholds;
  } catch {
    // no-cause: the verdict flag is what matters; thresholds are only shown to the operator.
    thresholds = undefined;
  }
  return {
    account: stored.account,
    passed: stored.passed,
    generatedAt: stored.generatedAt,
    ...(thresholds ? { thresholds } : {}),
  };
}

/** The shape `assertModeTransitionAllowed` reads: the last `shadow-report` of the account passed, did not, or is missing. */
export function shadowVerdictForModeGate(account: string): "pass" | "fail" | "none" {
  const verdict = lastShadowVerdict(account);
  if (!verdict) return "none";
  return verdict.passed ? "pass" : "fail";
}
