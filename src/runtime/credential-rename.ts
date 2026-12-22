import { executeWrite } from "../db/write-retry.js";
import { getDb } from "../router/router-db.js";
import {
  buildRuntimeCredentialSelectionKey,
  compareRuntimeCredentialSelectionKeys,
  readRuntimeCredentialSelectionStats,
  type RuntimeCredentialSelectionKey,
  type RuntimeCredentialSelectionStats,
} from "./credential-pool.js";
import {
  ensureRuntimeCredentialTables,
  getRuntimeCredential,
  resolveRuntimeCredentialRename,
  type RuntimeCredentialRename,
} from "./credential-store.js";
import type { RuntimeCredentialRecord } from "./credential-types.js";

/**
 * The rename was refused because it would change the position of the credential among the credentials of
 * the same runtime provider and the same priority, as ordered by the pool's own comparator. The message
 * names no other credential.
 */
export class RuntimeCredentialRenameBlockedError extends Error {
  constructor() {
    super(
      "Não é possível renomear esta credencial: o novo rótulo mudaria a posição dela entre as credenciais do mesmo provider e da mesma prioridade na ordem de seleção do pool. Nada foi gravado.",
    );
    this.name = "RuntimeCredentialRenameBlockedError";
  }
}

/** POSIX single-quote escaping: the label reaches the setup command byte for byte. */
export function shellQuoteLabel(label: string): string {
  return `'${label.replaceAll("'", "'\\''")}'`;
}

type Db = ReturnType<typeof getDb>;
type KeyFor = (
  credential: RuntimeCredentialRecord,
  stats: RuntimeCredentialSelectionStats,
) => RuntimeCredentialSelectionKey;
type Comparator = (a: RuntimeCredentialSelectionKey, b: RuntimeCredentialSelectionKey) => number;

/** Test seams: the real pool key, comparator and stats reader are the defaults and the only ones the CLI uses. */
export interface RuntimeCredentialRenameOrderOptions {
  keyFor?: KeyFor;
  compare?: Comparator;
  readStats?: (credentialId: string) => RuntimeCredentialSelectionStats;
}

function orderOf(
  credentials: RuntimeCredentialRecord[],
  stats: Map<string, RuntimeCredentialSelectionStats>,
  keyFor: KeyFor,
  compare: Comparator,
): string[] {
  const keys = new Map(
    credentials.map((credential) => [credential.id, keyFor(credential, stats.get(credential.id) ?? EMPTY_STATS)]),
  );
  const keyOf = (credential: RuntimeCredentialRecord) => keys.get(credential.id) ?? keyFor(credential, EMPTY_STATS);
  return [...credentials].sort((a, b) => compare(keyOf(a), keyOf(b))).map((credential) => credential.id);
}

const EMPTY_STATS: RuntimeCredentialSelectionStats = { activeAttempts: 0, requestCount: 0, lastSuccessAt: 0 };

/**
 * Fail closed: order the credentials of the same runtime provider and priority (enabled or not) with the
 * pool's own comparator, once as they are and once with the new label on this credential. The ordering
 * inputs (attempts in flight, request counters) are read ONCE per credential and reused for both orders, so
 * a concurrent request between the two comparisons can never look like the label moved anything. Any
 * difference in the total order refuses the rename. No clock, no scope, no snapshot of the pool.
 */
function assertRenameKeepsOrder(
  db: Db,
  id: string,
  runtimeProvider: string,
  newLabel: string,
  options: RuntimeCredentialRenameOrderOptions,
): void {
  const keyFor = options.keyFor ?? buildRuntimeCredentialSelectionKey;
  const compare = options.compare ?? compareRuntimeCredentialSelectionKeys;
  const readStats = options.readStats ?? readRuntimeCredentialSelectionStats;
  const own = db.prepare("SELECT priority FROM runtime_credentials WHERE id = ?").get(id) as
    | { priority: number }
    | undefined;
  if (!own) return;
  const peerIds = db
    .prepare("SELECT id FROM runtime_credentials WHERE runtime_provider = ? AND priority = ?")
    .all(runtimeProvider, own.priority) as Array<{ id: string }>;
  const records = peerIds
    .map((row) => getRuntimeCredential(row.id))
    .filter((record): record is RuntimeCredentialRecord => record !== null);
  const stats = new Map(records.map((record) => [record.id, readStats(record.id)]));
  const before = orderOf(records, stats, keyFor, compare);
  const renamed = records.map((record) => (record.id === id ? { ...record, label: newLabel } : record));
  const after = orderOf(renamed, stats, keyFor, compare);
  if (before.length !== after.length || before.some((peer, index) => peer !== after[index])) {
    throw new RuntimeCredentialRenameBlockedError();
  }
}

/**
 * Validate a rename without writing: the label rules, the not-found and clash errors and the order rule.
 * A no-op (same label) is never refused.
 */
export function previewRuntimeCredentialRename(
  id: string,
  rawLabel: string,
  options: RuntimeCredentialRenameOrderOptions = {},
): RuntimeCredentialRename {
  ensureRuntimeCredentialTables();
  const db = getDb();
  const rename = resolveRuntimeCredentialRename(db, id, rawLabel);
  if (rename.changed) assertRenameKeepsOrder(db, id, rename.runtimeProvider, rename.label, options);
  return rename;
}

/**
 * Change only the display label of a credential. Id, secrets, fingerprint, status, health, priority,
 * pool settings, `updated_at` and the session compatibility key are left untouched, and the rename is
 * refused if it would change the credential's position in the pool's ordering of its priority group.
 */
export function renameRuntimeCredential(
  id: string,
  rawLabel: string,
  options: RuntimeCredentialRenameOrderOptions = {},
): { credential: RuntimeCredentialRecord; rename: RuntimeCredentialRename } {
  ensureRuntimeCredentialTables();
  const rename = executeWrite(
    getDb(),
    (db) => {
      const resolved = resolveRuntimeCredentialRename(db, id, rawLabel);
      if (!resolved.changed) return resolved;
      assertRenameKeepsOrder(db, id, resolved.runtimeProvider, resolved.label, options);
      db.prepare("UPDATE runtime_credentials SET label = ? WHERE id = ?").run(resolved.label, id);
      return resolved;
    },
    { label: "runtime-credential-rename" },
  );
  const credential = getRuntimeCredential(id);
  if (!credential) throw new Error(`Runtime credential not found: ${id}`);
  return { credential, rename };
}
