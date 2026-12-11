/**
 * Operations health snapshot (spec channels/slack/block-kit, "App Home do Dono").
 *
 * One cheap, channel-neutral reading of how this Ravi installation is doing right now: the machine (load, memory,
 * disk, uptime), the saved capacity refusals (requests waiting for a runtime slot), and the runtime credentials (which
 * are available and when an exhausted one returns). An adapter renders it (the Slack App Home of the owner); the core
 * never knows the channel.
 *
 * Every section is read on its own and a failure is reported as that section's error, never as an empty or zero
 * value: "could not measure" and "nothing there" must never look the same. Nothing here carries a secret, a process
 * argument vector or a prompt: credentials appear by label and status only, refusals by session name and age.
 */

import { statfsSync } from "node:fs";
import os from "node:os";
import { isBridgeSessionRef } from "../bridge/isolation.js";
import { INELIGIBLE_STATUSES } from "../runtime/credential-pool.js";
import { logger } from "../utils/logger.js";
import { getRaviStateDir } from "../utils/paths.js";

const log = logger.child("ops:health");

/** Disk below this is a warning (matches the disk bands of the daemon doctor). */
export const OPS_DISK_WARN_BYTES = 15 * 1024 ** 3;
/** Disk below this is critical. */
export const OPS_DISK_CRITICAL_BYTES = 5 * 1024 ** 3;
/** Load per core at or above this is reported as an alert. */
export const OPS_LOAD_PER_CORE_ALERT = 1.5;
/** A saved refusal older than this is reported as an alert. */
export const OPS_QUEUE_AGE_ALERT_MS = 10 * 60_000;

export interface OpsMachineHealth {
  load1: number;
  load5: number;
  load15: number;
  cores: number;
  memTotalBytes: number;
  memFreeBytes: number;
  uptimeSeconds: number;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  /** Why the disk could not be measured, when it could not. */
  diskError?: string | null;
}

export interface OpsQueuedStart {
  sessionName: string;
  savedAt: number;
}

export interface OpsQueueHealth {
  /** Saved capacity refusals still open, oldest first (at most `listLimit`). */
  waiting: OpsQueuedStart[];
  total: number;
  /** Pool occupancy recorded at the most recent refusal, when one exists. */
  lastCapacity: { active: number; max: number; backgroundLimit: number; at: number } | null;
}

export interface OpsCredentialHealth {
  label: string;
  provider: string;
  status: string;
  /** When an exhausted or cooling credential returns, when known. */
  returnsAt: number | null;
}

export interface OpsHealthSnapshot {
  takenAt: number;
  machine: OpsMachineHealth | null;
  queue: OpsQueueHealth | null;
  credentials: OpsCredentialHealth[] | null;
  alerts: string[];
  /** Sections that could not be measured, with the cause. */
  errors: Array<{ section: "machine" | "queue" | "credentials"; message: string }>;
}

export interface OpsHealthDeps {
  now?: () => number;
  readMachine?: () => OpsMachineHealth;
  readQueue?: () => OpsQueueHealth;
  readCredentials?: () => OpsCredentialHealth[];
}

const SAFE_SECTION_ERROR: Record<"machine" | "queue" | "credentials", string> = {
  machine: "leitura da máquina falhou (detalhe no log do runner)",
  queue: "leitura da fila falhou (detalhe no log do runner)",
  credentials: "leitura das credenciais falhou (detalhe no log do runner)",
};

export function readOpsHealthSnapshot(deps: OpsHealthDeps = {}): OpsHealthSnapshot {
  const now = deps.now ?? Date.now;
  const takenAt = now();
  const errors: OpsHealthSnapshot["errors"] = [];

  const machine = attempt("machine", deps.readMachine ?? readMachineHealth, errors);
  const queue = attempt("queue", deps.readQueue ?? (() => readQueueHealth()), errors);
  const credentials = attempt("credentials", deps.readCredentials ?? readCredentialHealth, errors);

  return {
    takenAt,
    machine,
    queue,
    credentials,
    alerts: opsHealthAlerts({ takenAt, machine, queue, credentials }),
    errors,
  };
}

/** Alerts derived from what was measured; an unmeasured section raises no alert (its error says why). */
export function opsHealthAlerts(input: {
  takenAt: number;
  machine: OpsMachineHealth | null;
  queue: OpsQueueHealth | null;
  credentials: OpsCredentialHealth[] | null;
}): string[] {
  const alerts: string[] = [];
  const { machine, queue, credentials } = input;
  if (machine) {
    if (machine.diskFreeBytes === null) {
      alerts.push("Disco não medido: diretório de estado indisponível");
    } else {
      if (machine.diskFreeBytes < OPS_DISK_CRITICAL_BYTES) {
        alerts.push(`Disco crítico: ${formatBytes(machine.diskFreeBytes)} livres`);
      } else if (machine.diskFreeBytes < OPS_DISK_WARN_BYTES) {
        alerts.push(`Disco baixo: ${formatBytes(machine.diskFreeBytes)} livres`);
      }
    }
    if (machine.cores > 0 && machine.load5 / machine.cores >= OPS_LOAD_PER_CORE_ALERT) {
      alerts.push(`Máquina saturada: carga ${machine.load5.toFixed(1)} em ${machine.cores} núcleos (5 min)`);
    }
  }
  if (queue && queue.waiting.length > 0) {
    const oldest = queue.waiting[0];
    if (oldest && input.takenAt - oldest.savedAt >= OPS_QUEUE_AGE_ALERT_MS) {
      alerts.push(`Fila: ${queue.total} esperando vaga, a mais antiga há ${formatAge(input.takenAt - oldest.savedAt)}`);
    }
  }
  if (credentials) {
    const byProvider = new Map<string, { usable: number; total: number }>();
    for (const credential of credentials) {
      const entry = byProvider.get(credential.provider) ?? { usable: 0, total: 0 };
      entry.total += 1;
      if (credentialIsUsable(credential.status)) entry.usable += 1;
      byProvider.set(credential.provider, entry);
    }
    for (const [provider, entry] of byProvider) {
      if (entry.total > 0 && entry.usable === 0) alerts.push(`Sem credencial disponível para ${provider}`);
    }
  }
  return alerts;
}

/**
 * The selector's status rule (`INELIGIBLE_STATUSES`): usable unless the status is one it never picks. The selector's
 * other refusals (model-broker lease, a health cooldown, per-request allowlists) are not part of this count.
 */
export function credentialIsUsable(status: string): boolean {
  return !(INELIGIBLE_STATUSES as ReadonlySet<string>).has(status);
}

export function readMachineHealth(): OpsMachineHealth {
  const [load1 = 0, load5 = 0, load15 = 0] = os.loadavg();
  let diskFreeBytes: number | null = null;
  let diskTotalBytes: number | null = null;
  let diskError: string | null = null;
  try {
    const stat = statfsSync(getRaviStateDir());
    diskFreeBytes = Number(stat.bavail) * Number(stat.bsize);
    diskTotalBytes = Number(stat.blocks) * Number(stat.bsize);
  } catch (error) {
    // The disk is reported as unmeasured with its cause, never as zero bytes free.
    diskError = "state directory unavailable";
    log.warn("Ops health could not measure the disk", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    load1,
    load5,
    load15,
    cores: os.cpus().length,
    memTotalBytes: os.totalmem(),
    memFreeBytes: os.freemem(),
    uptimeSeconds: os.uptime(),
    diskFreeBytes,
    diskTotalBytes,
    diskError,
  };
}

export function readQueueHealth(listLimit = 10): OpsQueueHealth {
  // Loaded lazily: the snapshot module stays importable in processes that never open the inbox database.
  const { listRetainedStarts } =
    require("../runtime/start-admission-resume.js") as typeof import("../runtime/start-admission-resume.js");
  // The human bridge namespace (`console-<uuid>`) is reserved: generic listings never show it, not even to the owner
  // (spec bridge/human-bridge). Excluded from the list and the count alike.
  // Only what is still waiting: a claimed (`assigned`) request is running or was handed to a provider and is never run
  // again, so it is neither "waiting for a slot" nor the age of the queue (the same split as `ravi sessions retained`).
  const items = listRetainedStarts({ resumableOnly: true }).filter((item) => !isBridgeQueueItem(item.metadata));
  const waiting: OpsQueuedStart[] = [];
  let lastCapacity: OpsQueueHealth["lastCapacity"] = null;
  for (const item of items) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const savedAt = typeof item.occurredAt === "number" ? item.occurredAt : Number(item.createdAt ?? 0);
    const sessionName = typeof metadata.sessionName === "string" ? metadata.sessionName : "(sessão sem nome)";
    if (waiting.length < listLimit) waiting.push({ sessionName, savedAt });
    const capacity = metadata.capacity as Record<string, unknown> | undefined;
    if (
      capacity &&
      typeof capacity.active === "number" &&
      typeof capacity.max === "number" &&
      typeof capacity.backgroundLimit === "number" &&
      (!lastCapacity || savedAt > lastCapacity.at)
    ) {
      lastCapacity = {
        active: capacity.active,
        max: capacity.max,
        backgroundLimit: capacity.backgroundLimit,
        at: savedAt,
      };
    }
  }
  waiting.sort((a, b) => a.savedAt - b.savedAt);
  return { waiting, total: items.length, lastCapacity };
}

/** Whether a saved refusal belongs to the reserved human bridge namespace (by its session name or key). */
export function isBridgeQueueItem(metadata: Record<string, unknown> | null | undefined): boolean {
  const name = typeof metadata?.sessionName === "string" ? metadata.sessionName : null;
  const key = typeof metadata?.sessionKey === "string" ? metadata.sessionKey : null;
  return isBridgeSessionRef(name) || isBridgeSessionRef(key);
}

export function readCredentialHealth(): OpsCredentialHealth[] {
  const { listRuntimeCredentials, getRuntimeCredentialHealth } =
    require("../runtime/credential-store.js") as typeof import("../runtime/credential-store.js");
  const page = listRuntimeCredentials({ limit: 500 });
  const result: OpsCredentialHealth[] = [];
  for (const credential of page.items) {
    if (!credential.enabled) continue;
    const health = getRuntimeCredentialHealth(credential.id);
    const returnsAt = credential.resetAt ?? health?.resetAt ?? health?.cooldownUntil ?? null;
    result.push({
      label: credential.label,
      provider: String(credential.runtimeProvider),
      status: String(credential.status),
      returnsAt: returnsAt ?? null,
    });
  }
  return result;
}

export function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 10 ? `${gib.toFixed(0)} GiB` : `${gib.toFixed(1)} GiB`;
}

export function formatAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "menos de 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function attempt<T>(
  section: "machine" | "queue" | "credentials",
  read: () => T,
  errors: OpsHealthSnapshot["errors"],
): T | null {
  try {
    return read();
  } catch (error) {
    // The panel shows a fixed reason: an error message can carry a path or a secret. The detail goes to the log.
    log.warn("Ops health section could not be measured", {
      section,
      error: error instanceof Error ? error.message : String(error),
    });
    errors.push({ section, message: SAFE_SECTION_ERROR[section] });
    return null;
  }
}
