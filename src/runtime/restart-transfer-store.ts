// A restart publication is already marked delivered when a later pause can
// fail to take ownership. Keep only the pointer outside the failed SQLite
// writer. The original snapshot and its claims remain authoritative.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";

// The two-field reader rejects longer records and stops all intake on rollback.
// Keep scoped records out of its directory, never strip their destination.
type Pointer = [string, string, ...string[]] | [string, string, { runId: string }, ...string[]];
type Kind = "pending" | "scoped" | "execution";

function directory(kind: Kind) {
  return join(getRaviStateDir(), kind + "-restart-transfers");
}

function kindOf(pointer: Pointer): Kind {
  return pointer.length === 2 ? "pending" : typeof pointer[2] === "string" ? "scoped" : "execution";
}

// A reader that only knows agent IDs and exclusions must never mistake
// required execution evidence for an agent ID or silently drop it.
export function restartTransferIdentity(epoch: string, key: string, scope: string[], requiredRun?: string): string {
  return JSON.stringify(
    requiredRun === undefined ? [epoch, key, ...scope] : [epoch, key, { runId: requiredRun }, ...scope],
  );
}

function filename(identity: string) {
  return createHash("sha256").update(identity).digest("hex") + ".json";
}

export function saveRestartTransfer(identity: string): void {
  savePrivateTransfer(directory(kindOf(JSON.parse(identity))), identity);
}

function savePrivateTransfer(dir: string, identity: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, randomUUID() + ".tmp");
  try {
    writeFileSync(temp, identity, { mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, join(dir, filename(identity)));
  } finally {
    rmSync(temp, { force: true });
  }
}

export function removeRestartTransfer(identity: string): void {
  rmSync(join(directory(kindOf(JSON.parse(identity))), filename(identity)), { force: true });
}

export function loadRestartTransfers(): Pointer[] {
  return [...readTransfers("pending"), ...readTransfers("scoped"), ...readTransfers("execution")];
}

function readTransfers(kind: Kind): Pointer[] {
  const dir = directory(kind);
  const transfers: Pointer[] = [];
  const valid = (field: unknown): field is string => typeof field === "string" && field.length > 0;
  for (const file of transferFiles(dir)) {
    const identity = readFileSync(join(dir, file), "utf8");
    const value: unknown = JSON.parse(identity);
    if (!Array.isArray(value) || !valid(value[0]) || !valid(value[1]) || filename(identity) !== file)
      throw new Error("Invalid pending restart transfer");
    const [epoch, key, ...rest] = value;
    const runId = kind === "execution" ? rest.shift()?.runId : undefined;
    if (!rest.every(valid) || (kind === "execution" && !valid(runId)))
      throw new Error("Invalid pending restart transfer");
    const pointer: Pointer = runId === undefined ? [epoch, key, ...rest] : [epoch, key, { runId }, ...rest];
    if (kindOf(pointer) !== kind || JSON.stringify(pointer) !== identity)
      throw new Error("Invalid pending restart transfer");
    transfers.push(pointer);
  }
  return transfers;
}

// Keep failed local retention separate from executable restart pointers.
// Only the minimal record is ever written here, never a launch envelope.
function transferFiles(dir: string): string[] {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file));
}

function retentionDirectory() {
  return join(getRaviStateDir(), "pending-agent-change-records");
}

export function savePendingRetention(record: string): void {
  savePrivateTransfer(retentionDirectory(), record);
}

export function recoverPendingRetention(commit: (record: string) => void): void {
  const dir = retentionDirectory();
  for (const file of transferFiles(dir)) {
    const path = join(dir, file);
    const record = readFileSync(path, "utf8");
    if (filename(record) !== file) throw new Error("Invalid pending agent change record");
    commit(record);
    rmSync(path, { force: true });
  }
}
