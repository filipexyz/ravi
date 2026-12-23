// A restart publication is already marked delivered when a later pause can
// fail to take ownership. Keep only the pointer outside the failed SQLite
// writer. The original snapshot and its claims remain authoritative.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";

// The two-field reader rejects longer records and stops all intake on rollback.
// Keep scoped records out of its directory, never strip their destination.
function directory(scoped: boolean) {
  return join(getRaviStateDir(), scoped ? "scoped-restart-transfers" : "pending-restart-transfers");
}

function filename(identity: string) {
  return createHash("sha256").update(identity).digest("hex") + ".json";
}

export function saveRestartTransfer(identity: string): void {
  savePrivateTransfer(directory(JSON.parse(identity).length > 2), identity);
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
  rmSync(join(directory(JSON.parse(identity).length > 2), filename(identity)), { force: true });
}

export function loadRestartTransfers(): [string, string, ...string[]][] {
  return [...readTransfers(false), ...readTransfers(true)];
}

function readTransfers(scoped: boolean): [string, string, ...string[]][] {
  const dir = directory(scoped);
  const files = transferFiles(dir);
  const transfers: [string, string, ...string[]][] = [];
  for (const file of files) {
    const identity = readFileSync(join(dir, file), "utf8");
    const pair: unknown = JSON.parse(identity);
    if (
      !Array.isArray(pair) ||
      (scoped ? pair.length < 3 : pair.length !== 2) ||
      !pair.every((s) => typeof s === "string" && s.length > 0) ||
      JSON.stringify(pair) !== identity ||
      filename(identity) !== file
    )
      throw new Error("Invalid pending restart transfer");
    transfers.push([pair[0], pair[1], ...pair.slice(2)]);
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
