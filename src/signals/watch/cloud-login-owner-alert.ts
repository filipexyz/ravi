import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import {
  type ChatRelogin,
  type ChatReloginOutcome,
  resumeChatRelogin,
  startChatRelogin,
} from "../../cloud-auth/chat-relogin.js";
import { clearCloudLoginLostIf, type CloudLoginLost, readCloudLoginLost } from "../../cloud-auth/login-lost.js";
import { readCloudCredentials } from "../../cloud-auth/storage.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";

const log = logger.child("signals:cloud-login-owner-alert");

/**
 * Which loss the owner was told about and when a new approval link may be
 * sent: `{"id": "<loss id>", "nextAt": <ms>}`. Durable across restarts.
 */
export const CLOUD_LOGIN_OWNER_ALERT_SETTING = "signals.cloud_login.owner_alert_id";
/**
 * After a link is sent, the next one may go out once the link expired plus
 * this margin. The wait is written when the link is sent, so a daemon restart
 * that drops the pending approval does not hold the next link for hours.
 */
export const CLOUD_LOGIN_LINK_GRACE_MS = 5 * 60 * 1000;
/** Link validity assumed when the Console does not say. */
export const CLOUD_LOGIN_DEFAULT_LINK_MS = 15 * 60 * 1000;
/** After a link expired or was approved by the wrong account, the next one goes out after this. */
export const CLOUD_LOGIN_RETRY_MS = 60 * 60 * 1000;

export interface CloudLoginOwnerAlertResult {
  id: "signals.watch.cloud_login.owner";
  notified: boolean;
  /** True when the notice carried an approval link (the owner needs no terminal). */
  withLink?: boolean;
  skipped?: "logged_in" | "already_notified" | "no_owner_target" | "dry_run" | "stale";
  error?: string;
}

export interface CloudLoginOwnerAlertInput {
  execute?: boolean;
  now?: number;
  /** Reads the record of a lost login. Default: `readCloudLoginLost`. */
  readLost?: () => CloudLoginLost | null;
  /** The saved login, to tell a stale record from a live one. Default: `readCloudCredentials` (null when unreadable). */
  readSaved?: () => { user?: { id?: string | null } | null } | null;
  /** Ends a stale record (only this episode: a newer loss is kept). Default: `clearCloudLoginLostIf`. */
  clearLost?: (lost: CloudLoginLost) => void;
  /** Starts the device login whose link the owner approves. Default: `startChatRelogin`. */
  startRelogin?: (lost: CloudLoginLost) => Promise<ChatRelogin>;
  /**
   * Keeps waiting on a link a previous daemon sent for this loss. Default:
   * `resumeChatRelogin`. Null when there is nothing to resume.
   */
  resumeRelogin?: (lost: CloudLoginLost) => Promise<{ outcome: Promise<ChatReloginOutcome> } | null>;
  /** Sends the text to the owner. True only when a delivery was confirmed. */
  notifyOwner?: (text: string) => Promise<boolean>;
  resolveTargets?: () => OwnerDirectTarget[];
  deliver?: (target: OwnerDirectTarget, text: string) => Promise<void>;
}

function isUnfinishedRenewalLoss(lost: CloudLoginLost): boolean {
  return lost.code === "CONSOLE_REQUEST_TIMEOUT" || lost.code === "CONSOLE_REQUEST_CANCELLED";
}

function readSavedLogin(read: CloudLoginOwnerAlertInput["readSaved"]): { user?: { id?: string | null } | null } | null {
  try {
    return (read ?? (() => readCloudCredentials()))();
  } catch {
    // no-cause: an unreadable store is treated as no saved login here; the record then stands as before.
    return null;
  }
}

export function cloudLoginOwnerAlertText(
  lost: CloudLoginLost,
  relogin: Pick<ChatRelogin, "authUrl" | "userCode" | "validMinutes"> | null,
  linkError?: string,
): string {
  const who = [lost.userEmail, lost.organizationName].filter(Boolean).join(", ");
  // A renewal that did not finish is recorded as a loss with the code of the wait that ended: the Console may have
  // changed the login, a repeat could revoke it, so the Ravi stopped trying and the owner approves a new one.
  const unfinished = isUnfinishedRenewalLoss(lost);
  const lines = [
    unfinished
      ? `A renovação do login do Console nesta máquina não terminou${who ? ` (${who})` : ""} em ${lost.at || "horário desconhecido"}: o Console pode ter trocado o login, e tentar de novo poderia derrubá-lo, então o Ravi parou de renovar.`
      : `O login do Console nesta máquina caiu${who ? ` (${who})` : ""} em ${lost.at || "horário desconhecido"} (${lost.code}).`,
    "Enquanto isso, blog, Pages, Bases e conhecimento ficam parados; o Ravi volta a usá-los sozinho assim que o login voltar.",
  ];
  if (relogin) {
    const valid = relogin.validMinutes ? ` (vale ${relogin.validMinutes} min)` : "";
    lines.push(`Para voltar, aprove o novo login neste link${valid}: ${relogin.authUrl}`);
    if (relogin.userCode) lines.push(`Código: ${relogin.userCode}`);
    lines.push("Só vale se for aprovado pela mesma conta que caiu; nada mais é preciso.");
  } else {
    lines.push(
      `Não consegui gerar o link de aprovação${linkError ? ` (${linkError})` : ""}. Tento de novo em 1 h; se precisar antes, o caminho é \`ravi login\` nesta máquina.`,
    );
  }
  return lines.join("\n");
}

export function cloudLoginOutcomeText(outcome: ChatReloginOutcome): string {
  switch (outcome.status) {
    case "restored":
      return `Login do Console de volta${outcome.userEmail ? ` (${outcome.userEmail})` : ""}. Blog, Pages, Bases e conhecimento voltaram a funcionar.`;
    case "wrong_account":
      return `O login foi aprovado por outra conta${outcome.userEmail ? ` (${outcome.userEmail})` : ""}, e não a que caiu; não gravei nada. Mando um link novo em 1 h.`;
    case "expired":
      return "O link de aprovação do login do Console venceu sem aprovação. Mando um novo em 1 h.";
    case "failed":
      return `O novo login do Console não completou: ${outcome.cause}. Mando um link novo em 1 h.`;
  }
}

/** Loss ids whose approval this process is waiting on. */
const waitingRelogins = new Set<string>();

export function resetCloudLoginOwnerAlertForTests(): void {
  waitingRelogins.clear();
}

/** Wait on an approval and tell the owner how it ended; a link that did not restore the login is retried in an hour. */
function followOutcome(
  lossId: string,
  outcome: Promise<ChatReloginOutcome>,
  input: Pick<CloudLoginOwnerAlertInput, "notifyOwner" | "resolveTargets" | "deliver">,
): void {
  waitingRelogins.add(lossId);
  void outcome.then(async (result) => {
    waitingRelogins.delete(lossId);
    if (result.status !== "restored") writeMarker(lossId, Date.now() + CLOUD_LOGIN_RETRY_MS);
    const told = await sendToOwner(cloudLoginOutcomeText(result), input);
    if (!told.sent) log.warn("Could not tell the owner how the Console re-login ended", { status: result.status });
  });
}

async function defaultResolveTargets(): Promise<OwnerDirectTarget[]> {
  const { resolveOwnerDirectTargets } = await import("../../knowledge/owner.js");
  return resolveOwnerDirectTargets();
}

async function defaultDeliver(target: OwnerDirectTarget, text: string): Promise<void> {
  const { deliverToChat } = await import("../../cloud-agents/chat-target.js");
  await deliverToChat(target, { text });
}

function readMarker(): { id: string; nextAt: number } | null {
  const raw = dbGetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING) || "";
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { id?: unknown; nextAt?: unknown };
    if (typeof parsed.id === "string") {
      return { id: parsed.id, nextAt: typeof parsed.nextAt === "number" ? parsed.nextAt : 0 };
    }
  } catch {
    // no-cause: a marker from before the JSON shape is a bare loss id; it is read as told, with no wait left.
  }
  return { id: raw, nextAt: 0 };
}

function writeMarker(id: string, nextAt: number): void {
  dbSetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING, JSON.stringify({ id, nextAt }));
}

/** Delivers to the owner's chats in order until one confirms. */
async function sendToOwner(
  text: string,
  input: Pick<CloudLoginOwnerAlertInput, "notifyOwner" | "resolveTargets" | "deliver">,
): Promise<{ sent: boolean; failures: string[] }> {
  const failures: string[] = [];
  if (input.notifyOwner) {
    try {
      return { sent: await input.notifyOwner(text), failures };
    } catch (error) {
      failures.push(errorDiagnostic(error).cause);
      return { sent: false, failures };
    }
  }
  const targets = input.resolveTargets ? input.resolveTargets() : await defaultResolveTargets();
  const deliver = input.deliver ?? defaultDeliver;
  for (const target of targets) {
    try {
      await deliver(target, text);
      return { sent: true, failures };
    } catch (error) {
      const diagnostic = errorDiagnostic(error);
      log.warn("Console login notice did not reach this owner chat; trying the next", {
        channel: target.channel,
        accountId: target.accountId,
        error: diagnostic,
      });
      failures.push(`${target.channel}:${target.accountId}: ${diagnostic.cause}`);
    }
  }
  return { sent: false, failures };
}

/**
 * A lost Console login fails every Console command quietly: agents only find
 * out when they try to publish (02/12). The daemon sweep calls this and tells
 * the owner in their own direct chat, once per loss, with a link that
 * restores the login when the same Console account approves it: the owner
 * needs no terminal. A link that expires or is approved by another account
 * is followed by a new one an hour later. The core picks the owner's targets;
 * channel adapters deliver. A new login removes the record, ending the episode.
 */
export async function runCloudLoginOwnerAlert(
  input: CloudLoginOwnerAlertInput = {},
): Promise<CloudLoginOwnerAlertResult> {
  const lost = (input.readLost ?? (() => readCloudLoginLost()))();
  if (!lost) {
    // Logged in again: the next loss is a new episode.
    if (input.execute && dbGetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING))
      dbSetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING, "");
    return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "logged_in" };
  }
  // A renewal that did not finish is recorded for the account that held it. If a different account is the saved login
  // now, nobody should be sent to approve the one that left: the record is ended (a refusal that deleted its login keeps
  // its notice: that account really has to log in again).
  if (isUnfinishedRenewalLoss(lost)) {
    const saved = readSavedLogin(input.readSaved);
    const savedId = saved?.user?.id ?? null;
    if (savedId && lost.userId && savedId !== lost.userId) {
      if (input.execute) {
        (input.clearLost ?? ((stale) => clearCloudLoginLostIf(stale.id)))(lost);
        // The marker of THIS episode only: a newer loss that replaced it keeps its own.
        if (readMarker()?.id === lost.id) dbSetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING, "");
      }
      return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "stale" };
    }
  }
  const now = input.now ?? Date.now();
  if (input.execute && !waitingRelogins.has(lost.id)) {
    // A daemon that restarted keeps waiting on the link the owner already has, without sending a new one.
    try {
      const resumed = await (input.resumeRelogin ?? ((value: CloudLoginLost) => resumeChatRelogin(value)))(lost);
      if (resumed) followOutcome(lost.id, resumed.outcome, input);
    } catch (error) {
      log.warn("Could not resume waiting on the Console re-login link", {
        code: lost.code,
        error: errorDiagnostic(error).cause,
      });
    }
  }
  const marker = readMarker();
  if (marker?.id === lost.id && now < marker.nextAt) {
    return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "already_notified" };
  }
  if (!input.execute) return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "dry_run" };

  let relogin: ChatRelogin | null = null;
  let linkError: string | undefined;
  try {
    relogin = await (input.startRelogin ?? ((value: CloudLoginLost) => startChatRelogin(value)))(lost);
  } catch (error) {
    linkError = errorDiagnostic(error).cause;
    log.warn("Could not start the chat re-login for the lost Console login", { code: lost.code, error: linkError });
  }

  const { sent, failures } = await sendToOwner(cloudLoginOwnerAlertText(lost, relogin, linkError), input);
  if (!sent) {
    // Not marked: the next sweep tries again. A loss counts as told only once a notice reached the owner.
    if (failures.length === 0) {
      log.warn("The Console login was lost and the owner has no direct chat to warn", { code: lost.code });
      return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "no_owner_target" };
    }
    log.error("Could not warn the owner that the Console login was lost", { code: lost.code, failures });
    return { id: "signals.watch.cloud_login.owner", notified: false, error: failures.join("; ") };
  }

  // A pending link blocks a second one only while it can still be approved.
  const linkMs = relogin?.validMinutes ? relogin.validMinutes * 60_000 : CLOUD_LOGIN_DEFAULT_LINK_MS;
  writeMarker(lost.id, now + (relogin ? linkMs + CLOUD_LOGIN_LINK_GRACE_MS : CLOUD_LOGIN_RETRY_MS));
  if (relogin) followOutcome(lost.id, relogin.outcome, input);
  return { id: "signals.watch.cloud_login.owner", notified: true, withLink: Boolean(relogin) };
}
