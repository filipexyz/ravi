import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";
import type { SignalProbeResult } from "../probes.js";
import { probeSignal } from "../probes.js";
import { DISK_CLEAR_AT_OR_ABOVE_PCT, DISK_OPEN_BELOW_PCT } from "./disk.js";

const log = logger.child("signals:disk-owner-alert");

/**
 * Set when the owner was told the disk crossed below the threshold; cleared once
 * free space recovers. One notice per crossing, durable across restarts.
 */
export const DISK_OWNER_ALERT_SETTING = "signals.disk.owner_alert_at";

export interface DiskOwnerAlertResult {
  id: "signals.watch.disk.owner";
  notified: boolean;
  value?: number;
  skipped?: "above_threshold" | "already_notified" | "no_owner_target" | "dry_run";
  error?: string;
}

export interface DiskOwnerAlertInput {
  now?: number;
  execute?: boolean;
  probe?: (probeId: string) => SignalProbeResult & { error?: string };
  /** Sends the text to the owner. True only when a delivery was confirmed. */
  notifyOwner?: (text: string) => Promise<boolean>;
  /** The owner's direct chats, best first. Default: `resolveOwnerDirectTargets`. */
  resolveTargets?: () => OwnerDirectTarget[];
  /** Delivers to one chat; resolves when the channel confirms. Default: `deliverToChat`. */
  deliver?: (target: OwnerDirectTarget, text: string) => Promise<void>;
}

export function diskOwnerAlertText(fields: Record<string, unknown>): string {
  const freePct = Number(fields.free_pct);
  const freeGb = Number(fields.free_bytes ?? 0) / 1_000_000_000;
  const totalGb = Number(fields.total_bytes ?? 0) / 1_000_000_000;
  return [
    `Disco quase cheio: ${freePct}% livre (${freeGb.toFixed(1)} GB de ${totalGb.toFixed(1)} GB) em ${String(fields.path ?? "state volume")}.`,
    "Com o disco cheio o Ravi para de responder (turnos travam e mensagens ficam sem resposta).",
    "Libere espaço com uma limpeza aprovada; detalhes em `ravi doctor --domain runtime`.",
  ].join("\n");
}

/**
 * Tries the owner's direct chats in order until one confirms. The first one can
 * be an instance that is offline for good (30/11: the WhatsApp `luis` line), so
 * stopping there would leave the owner unwarned. Only a confirmed delivery
 * counts: a timeout proves nothing, so the next sweep tries again (a rare
 * duplicate beats a silent full disk).
 */
async function notifyOwnerTargets(
  text: string,
  resolveTargets: () => OwnerDirectTarget[],
  deliver: (target: OwnerDirectTarget, text: string) => Promise<void>,
): Promise<{ sent: boolean; failures: string[] }> {
  const failures: string[] = [];
  for (const target of resolveTargets()) {
    try {
      await deliver(target, text);
      return { sent: true, failures };
    } catch (error) {
      const diagnostic = errorDiagnostic(error);
      log.warn("Disk notice did not reach this owner chat; trying the next", {
        channel: target.channel,
        accountId: target.accountId,
        error: diagnostic,
      });
      failures.push(`${target.channel}:${target.accountId}: ${diagnostic.cause}`);
    }
  }
  return { sent: false, failures };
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
 * Disk-full is the one condition that must reach a person even when the
 * signals system is off: a full disk stalls every turn and the owner hears
 * nothing. With `signals.enabled` unset, the sweep calls this instead of the
 * signal watcher and tells the owner directly, once per crossing below the threshold, no model
 * in the path.
 */
export async function runDiskOwnerAlert(input: DiskOwnerAlertInput = {}): Promise<DiskOwnerAlertResult> {
  const now = input.now ?? Date.now();
  const probe = input.probe ?? ((probeId: string) => probeSignal(probeId));
  const result = probe("host.disk");
  if (result.error) return { id: "signals.watch.disk.owner", notified: false, error: result.error };
  const freePct = Number(result.fields.free_pct);
  if (!Number.isFinite(freePct)) {
    return { id: "signals.watch.disk.owner", notified: false, error: "disk probe missing free_pct" };
  }
  const alerted = Boolean(dbGetSetting(DISK_OWNER_ALERT_SETTING));
  if (freePct >= DISK_CLEAR_AT_OR_ABOVE_PCT) {
    // Recovered: the next crossing below the threshold is a new episode.
    if (alerted && input.execute) dbSetSetting(DISK_OWNER_ALERT_SETTING, "");
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, skipped: "above_threshold" };
  }
  if (freePct >= DISK_OPEN_BELOW_PCT) {
    // Between the open and clear thresholds: no new episode, and an open one stays open.
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, skipped: "above_threshold" };
  }
  if (alerted) {
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, skipped: "already_notified" };
  }
  if (!input.execute) {
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, skipped: "dry_run" };
  }
  const text = diskOwnerAlertText(result.fields);
  let sent = false;
  let failures: string[] = [];
  if (input.notifyOwner) {
    try {
      sent = await input.notifyOwner(text);
    } catch (error) {
      const diagnostic = errorDiagnostic(error);
      log.warn("Disk notice to the owner failed", { freePct, error: diagnostic });
      failures = [diagnostic.cause];
    }
  } else {
    const targets = input.resolveTargets ? input.resolveTargets() : await defaultResolveTargets();
    ({ sent, failures } = await notifyOwnerTargets(text, () => targets, input.deliver ?? defaultDeliver));
  }
  if (!sent) {
    // No marker: the next sweep tries again. The episode counts as warned only
    // once a notice reached the owner.
    if (failures.length === 0) {
      log.warn("Disk is almost full and the owner has no direct chat to warn", { freePct });
      return { id: "signals.watch.disk.owner", notified: false, value: freePct, skipped: "no_owner_target" };
    }
    log.error("Could not warn the owner that the disk is almost full", { freePct, failures });
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, error: failures.join("; ") };
  }
  dbSetSetting(DISK_OWNER_ALERT_SETTING, String(now));
  return { id: "signals.watch.disk.owner", notified: true, value: freePct };
}

/**
 * With signals on, the signal watcher owns the warning, but the owner-notice
 * episode must still end when free space recovers; otherwise turning signals
 * off later would skip the next crossing as "already notified".
 */
export function clearDiskOwnerAlertOnRecovery(input: Pick<DiskOwnerAlertInput, "execute" | "probe"> = {}): void {
  if (!input.execute || !dbGetSetting(DISK_OWNER_ALERT_SETTING)) return;
  const probe = input.probe ?? ((probeId: string) => probeSignal(probeId));
  const result = probe("host.disk");
  if (result.error) return;
  const freePct = Number(result.fields.free_pct);
  if (Number.isFinite(freePct) && freePct >= DISK_CLEAR_AT_OR_ABOVE_PCT) dbSetSetting(DISK_OWNER_ALERT_SETTING, "");
}
