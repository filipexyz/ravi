import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Where the WhatsApp pairing secret (the QR payload or the 8-character code) lives while a pairing window is open.
 *
 * It is a credential for as long as it exists, so it is a file the operator's own user can read and nothing else:
 * `<state>/channels/whatsapp/<instance>/pairing/` is 0700 and `current` is 0600, next to the `device.db` it will unlock.
 * The runner writes it and the local CLI reads it. It never travels through NATS, the logs, the trace, the audit or any
 * error message; the control `poll` answers with the state only.
 */
export const PAIRING_DIR_NAME = "pairing" as const;
export const PAIRING_SECRET_FILE = "current" as const;

export function whatsappInstanceDir(stateDir: string, instance: string): string {
  return join(stateDir, "channels", "whatsapp", instance);
}

export function pairingDirFor(stateDir: string, instance: string): string {
  return join(whatsappInstanceDir(stateDir, instance), PAIRING_DIR_NAME);
}

export function pairingSecretPathFor(stateDir: string, instance: string): string {
  return join(pairingDirFor(stateDir, instance), PAIRING_SECRET_FILE);
}

/** Replaces the current secret. The new value is complete or absent: it is written aside and renamed over the old one. */
export function writePairingSecret(stateDir: string, instance: string, value: string): void {
  const dir = pairingDirFor(stateDir, instance);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // `mkdir` keeps an existing directory's mode, and the umask can narrow a new one only: pin it either way.
  chmodSync(dir, 0o700);
  const target = join(dir, PAIRING_SECRET_FILE);
  const staging = join(dir, `${PAIRING_SECRET_FILE}.next`);
  writeFileSync(staging, value, { mode: 0o600 });
  chmodSync(staging, 0o600);
  renameSync(staging, target);
}

/** What the local CLI reads to draw the QR. `undefined` when no window is open. */
export function readPairingSecret(stateDir: string, instance: string): string | undefined {
  try {
    return readFileSync(pairingSecretPathFor(stateDir, instance), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Removes the secret of one instance (expired, paired, cancelled, failed). Idempotent. */
export function clearPairingSecret(stateDir: string, instance: string): void {
  rmSync(pairingDirFor(stateDir, instance), { recursive: true, force: true });
}

/**
 * Boot sweep: a pairing left by a dead runner is worth nothing and is a credential while it exists, so every instance's
 * `pairing/` goes at start. Returns the instances that had one.
 */
export function clearAllPairingSecrets(stateDir: string): string[] {
  const root = join(stateDir, "channels", "whatsapp");
  if (!existsSync(root)) return [];
  const cleared: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name, PAIRING_DIR_NAME);
    if (!existsSync(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    cleared.push(entry.name);
  }
  return cleared;
}
