import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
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
  /** Sends the text to the owner's direct chat. Returns false when no owner chat exists. */
  notifyOwner?: (text: string) => Promise<boolean>;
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

async function defaultNotifyOwner(text: string): Promise<boolean> {
  const { resolveOwnerDirectTarget } = await import("../../knowledge/owner.js");
  const target = resolveOwnerDirectTarget();
  if (!target) return false;
  const { deliverToChat } = await import("../../cloud-agents/chat-target.js");
  await deliverToChat(target, { text });
  return true;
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
  // Record before sending: a notice that may have gone out is never repeated in the same episode.
  dbSetSetting(DISK_OWNER_ALERT_SETTING, String(now));
  const notify = input.notifyOwner ?? defaultNotifyOwner;
  let sent = false;
  let failure: string | undefined;
  try {
    sent = await notify(diskOwnerAlertText(result.fields));
  } catch (error) {
    const diagnostic = errorDiagnostic(error);
    log.error("Could not warn the owner that the disk is almost full", { freePct, error: diagnostic });
    failure = diagnostic.cause;
  }
  if (failure !== undefined) {
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, error: failure };
  }
  if (!sent) {
    log.warn("Disk is almost full and the owner has no direct chat to warn", { freePct });
    return { id: "signals.watch.disk.owner", notified: false, value: freePct, skipped: "no_owner_target" };
  }
  return { id: "signals.watch.disk.owner", notified: true, value: freePct };
}
