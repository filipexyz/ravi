import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import { type CloudLoginLost, readCloudLoginLost } from "../../cloud-auth/login-lost.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";

const log = logger.child("signals:cloud-login-owner-alert");

/** The id of the login loss the owner was already told about. One notice per loss, durable across restarts. */
export const CLOUD_LOGIN_OWNER_ALERT_SETTING = "signals.cloud_login.owner_alert_id";

export interface CloudLoginOwnerAlertResult {
  id: "signals.watch.cloud_login.owner";
  notified: boolean;
  skipped?: "logged_in" | "already_notified" | "no_owner_target" | "dry_run";
  error?: string;
}

export interface CloudLoginOwnerAlertInput {
  execute?: boolean;
  /** Reads the record of a lost login. Default: `readCloudLoginLost`. */
  readLost?: () => CloudLoginLost | null;
  /** Sends the text to the owner. True only when a delivery was confirmed. */
  notifyOwner?: (text: string) => Promise<boolean>;
  resolveTargets?: () => OwnerDirectTarget[];
  deliver?: (target: OwnerDirectTarget, text: string) => Promise<void>;
}

export function cloudLoginOwnerAlertText(lost: CloudLoginLost): string {
  const who = [lost.userEmail, lost.organizationName].filter(Boolean).join(", ");
  return [
    `O login do Console nesta máquina caiu${who ? ` (${who})` : ""} em ${lost.at || "horário desconhecido"} (${lost.code}).`,
    "Até você entrar de novo, falham blog, Pages, Bases, conhecimento e tudo que usa o Console.",
    "Para voltar: rode `ravi login` no seu terminal. Nenhum agente consegue fazer isso por você.",
  ].join("\n");
}

async function defaultResolveTargets(): Promise<OwnerDirectTarget[]> {
  const { resolveOwnerDirectTargets } = await import("../../knowledge/owner.js");
  return resolveOwnerDirectTargets();
}

async function defaultDeliver(target: OwnerDirectTarget, text: string): Promise<void> {
  const { deliverToChat } = await import("../../cloud-agents/chat-target.js");
  await deliverToChat(target, { text });
}

/**
 * A lost Console login fails every Console command quietly: agents only find
 * out when they try to publish (02/12). The daemon sweep calls this and tells
 * the owner in their own direct chat, once per loss, no model in the path.
 * Which chat is the core's choice of the owner's direct targets; the channel
 * adapters deliver. A new login removes the record, which ends the episode.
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
  const notifiedId = dbGetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING) || "";
  if (notifiedId === lost.id) {
    return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "already_notified" };
  }
  if (!input.execute) return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "dry_run" };

  const text = cloudLoginOwnerAlertText(lost);
  let sent = false;
  const failures: string[] = [];
  if (input.notifyOwner) {
    try {
      sent = await input.notifyOwner(text);
    } catch (error) {
      failures.push(errorDiagnostic(error).cause);
    }
  } else {
    const targets = input.resolveTargets ? input.resolveTargets() : await defaultResolveTargets();
    const deliver = input.deliver ?? defaultDeliver;
    for (const target of targets) {
      try {
        await deliver(target, text);
        sent = true;
        break;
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
  }
  if (!sent) {
    // Not marked: the next sweep tries again. A loss counts as told only once a notice reached the owner.
    if (failures.length === 0) {
      log.warn("The Console login was lost and the owner has no direct chat to warn", { code: lost.code });
      return { id: "signals.watch.cloud_login.owner", notified: false, skipped: "no_owner_target" };
    }
    log.error("Could not warn the owner that the Console login was lost", { code: lost.code, failures });
    return { id: "signals.watch.cloud_login.owner", notified: false, error: failures.join("; ") };
  }
  dbSetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING, lost.id);
  return { id: "signals.watch.cloud_login.owner", notified: true };
}
