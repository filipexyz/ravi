/**
 * Pairing a native WhatsApp account from the operator's own turn: `ravi whatsapp link <account> --phone <digits>`.
 *
 * `ravi whatsapp pair` draws the QR in the host terminal and refuses inside a turn, because the pairing secret is a
 * credential: whoever reads it links a device to the WhatsApp account and reads every message. From a turn the same
 * window is opened in the phone-code mode, and the 8-character code goes to the operator only:
 *
 * - Who: the verified sender of the turn must be the operator (`resolveConnectorTurn`: a resolved contact the Console
 *   binds to the owner). Text never decides it. A contact, a routine, an agent or a relay is refused before anything
 *   reaches the runner.
 * - Where the code goes: a private notice to that person in the chat of the turn, through the channel-neutral port
 *   `channels/private-notice.ts`. This module names no channel; the adapters (Slack today) live with their channel, and
 *   a chat whose channel has no adapter is refused with `PRIVATE_NOTICE_UNAVAILABLE`, nothing opened.
 * - What never carries it: the turn's answer, the session's Inform, logs, the audit, NATS. The daemon reads it from the
 *   0600 file the runner writes (`pairing-secret.ts`) and hands it to the notice directly; the notice's adapter talks to
 *   the platform from this process.
 * - When it closes (paired, expired, cancelled, failed), copies the notice left in place are scrubbed, and the session
 *   that asked hears the outcome, with a stable reason, as a `[System] Inform`.
 *
 * The QR stays terminal-only: an image would have to be uploaded and stored by the platform.
 */

import type { ContextSource } from "../../router/router-db.js";
import type { PrivateNotice, PrivateNoticeDelivery, PrivateNoticeResolver } from "../private-notice.js";
import type { NativeChannelControlResult } from "../native/driver.js";

export const LINK_OP = "whatsapp link";

/** The CLI already gives up at 200 s on a ~160 s window; the watcher does the same. */
export const LINK_WATCH_DEADLINE_MS = 200_000;
export const LINK_POLL_INTERVAL_MS = 1_500;
const START_TIMEOUT_MS = 20_000;
const POLL_TIMEOUT_MS = 5_000;
const TERMINAL_STATES = new Set(["paired", "expired", "failed", "cancelled"]);

/** The operator's turn as the authority check saw it. */
export interface LinkAuthority {
  readonly actorPrincipal: string;
  readonly contactId: string;
}

export interface LinkCaller {
  readonly sessionName?: string;
  readonly source?: ContextSource;
}

export interface LinkFromTurnDependencies {
  authorize(): LinkAuthority;
  caller(): LinkCaller | undefined;
  resolveNotice: PrivateNoticeResolver;
  getChannel(name: string): { provider: string; enabled?: boolean } | null;
  control(
    channel: string,
    action: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<NativeChannelControlResult>;
  readSecret(account: string): string | undefined;
  informSession(sessionName: string, prompt: string): Promise<void>;
  log: {
    info(message: string, fields: Record<string, unknown>): void;
    warn(message: string, fields: Record<string, unknown>): void;
  };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  deadlineMs?: number;
  /** The windows this daemon is watching, by account (default: one registry per process). */
  activeLinks?: Map<string, LinkStarted>;
}

/** One watcher per account in this daemon: a second `link` while it runs joins it instead of watching twice. */
const ACTIVE_LINKS = new Map<string, LinkStarted>();

export interface LinkFromTurnInput {
  readonly account: string;
  readonly phone?: string;
}

export interface LinkStarted {
  readonly state: "waiting";
  readonly account: string;
  readonly mode: "code";
  /** Where the code went: a private notice in this channel. */
  readonly deliveredBy: string;
  readonly session: string;
  readonly expiresInSeconds: number;
}

export type LinkOutcome =
  | { readonly state: "paired"; readonly jid?: string }
  | { readonly state: "expired" | "cancelled" }
  | { readonly state: "failed"; readonly reason: string };

/** A refusal of `link`: a stable code for the agent, a sentence for the person. */
export class LinkRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly suggestedAction?: string,
    readonly usage = false,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LinkRefusal";
  }
}

/** Digits of the number with country code; the same rule the runner applies. */
export function normalizeLinkPhone(value: string | undefined): string | null {
  if (value === undefined) return null;
  const digits = value.replace(/[\s+().-]/g, "");
  return /^[0-9]{6,20}$/.test(digits) ? digits : null;
}

/** `ABCD-EFGH`, as WhatsApp shows the field. */
export function formatPairingCode(value: string): string {
  const trimmed = value.trim();
  return /^[A-Za-z0-9]{8}$/.test(trimmed) ? `${trimmed.slice(0, 4)}-${trimmed.slice(4)}` : trimmed;
}

/** Lower-snake reason from a runner or transport code (`TRANSPORT_DEVICE_LOCKED` -> `device_locked`). */
export function linkReason(code: string | undefined): string {
  const value = (code ?? "unknown")
    .trim()
    .toLowerCase()
    .replace(/^transport_/, "");
  return (
    value
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "unknown"
  );
}

function codeNotice(account: string, code: string): string {
  return [
    `Pairing code for the WhatsApp account ${account}: ${formatPairingCode(code)}`,
    "On the phone of this account: WhatsApp > Linked devices > Link a device > Link with phone number instead, and type it.",
    "Only you see this message. The code works for this pairing window only (about 160 s).",
  ].join("\n");
}

function closedNotice(account: string, outcome: LinkOutcome): string {
  return `Pairing window of ${account} closed (${describeOutcome(outcome)}). The code above no longer works.`;
}

function describeOutcome(outcome: LinkOutcome): string {
  if (outcome.state === "paired") return "paired";
  if (outcome.state === "failed") return `failed: ${outcome.reason}`;
  return outcome.state;
}

/** The Inform the session that asked gets. It never carries the code. */
export function buildLinkOutcomeInform(account: string, outcome: LinkOutcome): string {
  const head = `[System] Inform: [from: ravi whatsapp link] Pairing of the WhatsApp account '${account}'`;
  switch (outcome.state) {
    case "paired":
      return `${head}: paired${outcome.jid ? ` as ${outcome.jid}` : ""}. \`ravi channels status\` shows it connected.`;
    case "expired":
      return `${head}: expired before the phone linked (reason: expired). Run \`ravi whatsapp link ${account} --phone <digits>\` again when the operator is ready.`;
    case "cancelled":
      return `${head}: cancelled (reason: cancelled).`;
    case "failed":
      return `${head}: failed (reason: ${outcome.reason}). Tell the operator the reason; nothing was linked.`;
  }
}

function result(state: Record<string, unknown> | undefined): Record<string, unknown> {
  return state && typeof state === "object" ? state : {};
}

/**
 * Checks who asked, the account and where the code can go, opens the window, and starts the watcher that delivers the
 * code and reports the outcome. Resolves once the window is open; the outcome comes back to the session.
 */
export async function startLinkFromTurn(
  input: LinkFromTurnInput,
  deps: LinkFromTurnDependencies,
): Promise<LinkStarted> {
  // Who asked comes first: nothing is read, opened or sent for anyone but the operator.
  const authority = deps.authorize();

  const phone = normalizeLinkPhone(input.phone);
  if (input.phone === undefined) {
    throw new LinkRefusal(
      "PHONE_REQUIRED",
      "From a turn the account is linked with a code typed on its phone, so --phone is required (digits with country code). The QR stays in the host terminal: ravi whatsapp pair.",
      "Ask the operator for the account's number and run ravi whatsapp link <account> --phone <digits>.",
      true,
    );
  }
  if (phone === null) {
    throw new LinkRefusal(
      "INVALID_PHONE",
      "--phone takes the digits of the number with country code (6 to 20 digits).",
      "Pass only digits, for example the number without spaces, dashes or links.",
      true,
    );
  }

  const channel = deps.getChannel(input.account);
  if (!channel) {
    throw new LinkRefusal(
      "CHANNEL_NOT_FOUND",
      `There is no channel named '${input.account}'.`,
      "Create the WhatsApp channel first (ravi channels create <name> --provider whatsapp --mode shadow) and restart the channel runner.",
    );
  }
  if (channel.provider !== "whatsapp") {
    throw new LinkRefusal(
      "CHANNEL_NOT_WHATSAPP",
      `The channel '${input.account}' is not a WhatsApp channel.`,
      undefined,
      true,
    );
  }
  if (channel.enabled === false) {
    throw new LinkRefusal(
      "CHANNEL_DISABLED",
      `The channel '${input.account}' is disabled.`,
      "Enable it, restart the channel runner, and link again.",
    );
  }

  const caller = deps.caller();
  const sessionName = caller?.sessionName?.trim();
  if (!sessionName) {
    throw new LinkRefusal(
      "LINK_ORIGIN_UNKNOWN",
      "This turn has no session to report the pairing outcome to; nothing was opened.",
      "Ask the operator to request it in their own chat with the agent.",
    );
  }
  const notice = caller?.source ? deps.resolveNotice({ source: caller.source, contactId: authority.contactId }) : null;
  if (!notice) {
    throw new LinkRefusal(
      "PRIVATE_NOTICE_UNAVAILABLE",
      "This chat has no way to show the pairing code to the operator alone, so nothing was opened.",
      "Ask in a chat whose channel can show a private notice, or run ravi whatsapp pair in the host terminal.",
    );
  }

  // A window this daemon already watches is joined, not watched again: the code would go out twice and the session
  // would hear two outcomes. The runner is not asked again (it would answer the same window).
  const activeLinks = deps.activeLinks ?? ACTIVE_LINKS;
  const active = activeLinks.get(input.account);
  if (active) {
    deps.log.info("WhatsApp link joined the window already open", { account: input.account, session: sessionName });
    return active;
  }

  const started = await deps.control(input.account, "whatsapp.pair.start", { phone }, START_TIMEOUT_MS);
  if (!started.ok) {
    const code = started.error?.code ?? "CONTROL_INTERNAL";
    throw new LinkRefusal(code, runnerRefusalMessage(code, input.account), runnerRefusalAdvice(code, input.account));
  }
  const opened = result(started.result);
  // A window open in another mode (the terminal's QR) is not this command's to show: the code would be a QR payload.
  if (opened.mode !== undefined && opened.mode !== "code") {
    throw new LinkRefusal(
      "PAIRING_WINDOW_BUSY",
      `A pairing window for '${input.account}' is already open in the host terminal (QR); nothing was sent.`,
      "Finish or cancel it in the terminal (Ctrl+C), then link again.",
    );
  }
  deps.log.info("WhatsApp link window opened from a turn", {
    account: input.account,
    actor: authority.actorPrincipal,
    session: sessionName,
    noticeChannel: notice.channel,
  });

  const linkStarted: LinkStarted = {
    state: "waiting",
    account: input.account,
    mode: "code",
    deliveredBy: `private ${notice.channel} notice to the operator`,
    session: sessionName,
    expiresInSeconds: 160,
  };
  activeLinks.set(input.account, linkStarted);
  void watchLink({ account: input.account, sessionName, notice, first: opened }, deps)
    .catch((error: unknown) => {
      // The watcher reports its own failures; this only keeps a bug in it from going unseen.
      deps.log.warn("WhatsApp link watcher stopped unexpectedly", {
        account: input.account,
        session: sessionName,
        error: error instanceof Error ? error.name : "unknown",
      });
    })
    .finally(() => {
      if (activeLinks.get(input.account) === linkStarted) activeLinks.delete(input.account);
    });

  return linkStarted;
}

function runnerRefusalMessage(code: string, account: string): string {
  switch (code) {
    case "ALREADY_PAIRED":
      return `The account '${account}' is already paired.`;
    case "CHANNEL_NOT_RUNNING":
      return `The channel runner has no live '${account}' line yet (it reads new lines only when it starts).`;
    case "RUNNER_UNAVAILABLE":
      return "The channel runner did not answer, so no window was opened.";
    default:
      return `The channel runner refused to open the pairing window (${code}).`;
  }
}

function runnerRefusalAdvice(code: string, account: string): string | undefined {
  switch (code) {
    case "ALREADY_PAIRED":
      return `Unlinking it first is the operator's call, from the host terminal: ravi whatsapp pair ${account} --relink.`;
    case "CHANNEL_NOT_RUNNING":
      return "Restart the channel runner (ravi channels restart) and link again.";
    case "RUNNER_UNAVAILABLE":
      return "Check ravi channels status and try again.";
    default:
      return undefined;
  }
}

interface WatchInput {
  readonly account: string;
  readonly sessionName: string;
  readonly notice: PrivateNotice;
  readonly first: Record<string, unknown>;
}

/** Delivers each code the window shows, once, and reports the end of the window. Never throws to its caller. */
export async function watchLink(input: WatchInput, deps: LinkFromTurnDependencies): Promise<LinkOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.deadlineMs ?? LINK_WATCH_DEADLINE_MS);
  const interval = deps.pollIntervalMs ?? LINK_POLL_INTERVAL_MS;
  const deliveries: PrivateNoticeDelivery[] = [];
  let deliveredSeq: number | null = null;
  let state = input.first;
  let outcome: LinkOutcome | null = null;

  while (outcome === null) {
    const current = typeof state.state === "string" ? state.state : "";
    if (TERMINAL_STATES.has(current)) {
      outcome = terminalOutcome(state);
      break;
    }
    const seq = typeof state.seq === "number" ? state.seq : 0;
    if (current === "waiting" && seq !== deliveredSeq) {
      const secret = deps.readSecret(input.account);
      if (secret !== undefined) {
        try {
          deliveries.push(await input.notice.send(codeNotice(input.account, secret)));
          deliveredSeq = seq;
        } catch (error) {
          // The operator cannot see the code: close the window instead of leaving a live secret nobody can use.
          deps.log.warn("WhatsApp link code could not be delivered; cancelling the window", {
            account: input.account,
            noticeChannel: input.notice.channel,
            error: error instanceof Error ? error.name : "unknown",
          });
          await cancel(input.account, deps);
          outcome = { state: "failed", reason: "private_notice_failed" };
          break;
        }
      }
    }
    if (now() >= deadline) {
      await cancel(input.account, deps);
      outcome = { state: "expired" };
      break;
    }
    await sleep(interval);
    try {
      const polled = await deps.control(input.account, "whatsapp.pair.poll", {}, POLL_TIMEOUT_MS);
      if (!polled.ok) {
        outcome = { state: "failed", reason: linkReason(polled.error?.code) };
        break;
      }
      state = result(polled.result);
    } catch (error) {
      // One lost answer is not the end of the window; the deadline is.
      deps.log.warn("WhatsApp link poll failed", {
        account: input.account,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  for (const delivery of deliveries) {
    try {
      await delivery.scrub(closedNotice(input.account, outcome));
    } catch (error) {
      deps.log.warn("WhatsApp link notice could not be scrubbed", {
        account: input.account,
        noticeChannel: input.notice.channel,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  deps.log.info("WhatsApp link window closed", {
    account: input.account,
    session: input.sessionName,
    state: outcome.state,
    ...(outcome.state === "failed" ? { reason: outcome.reason } : {}),
  });
  try {
    await deps.informSession(input.sessionName, buildLinkOutcomeInform(input.account, outcome));
  } catch (error) {
    deps.log.warn("WhatsApp link outcome could not be reported to the session", {
      account: input.account,
      session: input.sessionName,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
  return outcome;
}

function terminalOutcome(state: Record<string, unknown>): LinkOutcome {
  switch (state.state) {
    case "paired":
      return { state: "paired", ...(typeof state.jid === "string" ? { jid: state.jid } : {}) };
    case "expired":
      return { state: "expired" };
    case "cancelled":
      return { state: "cancelled" };
    default:
      return { state: "failed", reason: linkReason(typeof state.reason === "string" ? state.reason : undefined) };
  }
}

async function cancel(account: string, deps: LinkFromTurnDependencies): Promise<void> {
  try {
    await deps.control(account, "whatsapp.pair.cancel", {}, POLL_TIMEOUT_MS);
  } catch (error) {
    deps.log.warn("WhatsApp link window could not be cancelled", {
      account,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

export type { PrivateNotice, PrivateNoticeDelivery, PrivateNoticeResolver };
