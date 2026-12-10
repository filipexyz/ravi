import { executeWrite } from "../db/write-retry.js";
import { getDb } from "../router/router-db.js";
import { selectRuntimeCredential } from "./credential-pool.js";
import {
  ensureRuntimeCredentialTables,
  getRuntimeCredential,
  resolveRuntimeCredentialRename,
  type RuntimeCredentialRename,
} from "./credential-store.js";
import type { RuntimeCredentialRecord } from "./credential-types.js";

/** The rename would have changed which credential the pool picks, so it was rolled back. */
export class RuntimeCredentialSelectionChangedError extends Error {
  constructor(
    readonly credentialId: string,
    readonly before: string,
    readonly after: string,
  ) {
    super(
      `Renaming ${credentialId} would change the pool selection for its runtime provider ("${before}" -> "${after}"); nothing was written`,
    );
    this.name = "RuntimeCredentialSelectionChangedError";
  }
}

/** POSIX single-quote escaping: the label reaches the setup command byte for byte. */
export function shellQuoteLabel(label: string): string {
  return `'${label.replaceAll("'", "'\\''")}'`;
}

export interface RuntimeCredentialRenameSelection {
  /** The pool selection was computed before and after the write, with the pool's own selection function. */
  checked: true;
  unchanged: true;
  /** How many selection requests were compared (one per upstream provider, plus the unscoped one). */
  requests: number;
}

export interface RuntimeCredentialRenameOptions {
  /**
   * Test seam only. Bumping `updated_at` is what the legacy rename did, and it moves a
   * credential in and out of the pool's 500-entry page; the selection check exists to
   * catch exactly that. The CLI never sets this.
   */
  touchUpdatedAt?: boolean;
}

type Db = ReturnType<typeof getDb>;

function selectionSnapshot(db: Db, runtimeProvider: string): { signature: string; requests: number } {
  const upstreams = db
    .prepare("SELECT DISTINCT upstream_provider AS upstream FROM runtime_credentials WHERE runtime_provider = ?")
    .all(runtimeProvider) as Array<{ upstream: string | null }>;
  const scopes: Array<string | undefined> = [undefined];
  for (const row of upstreams) if (row.upstream) scopes.push(row.upstream);
  const parts = scopes.map((upstreamProvider) => {
    const result = selectRuntimeCredential({ runtimeProvider, ...(upstreamProvider ? { upstreamProvider } : {}) });
    return `${upstreamProvider ?? "*"}=${result.candidates.map((candidate) => candidate.id).join(",")}`;
  });
  return { signature: parts.join("|"), requests: scopes.length };
}

class PreviewRollback extends Error {
  constructor(readonly outcome: RuntimeCredentialRenameOutcome) {
    super("rename preview rollback");
  }
}

export interface RuntimeCredentialRenameOutcome {
  rename: RuntimeCredentialRename;
  selection: RuntimeCredentialRenameSelection;
}

function applyRename(
  db: Db,
  id: string,
  rawLabel: string,
  options: RuntimeCredentialRenameOptions,
): RuntimeCredentialRenameOutcome {
  const rename = resolveRuntimeCredentialRename(db, id, rawLabel);
  const before = selectionSnapshot(db, rename.runtimeProvider);
  if (rename.changed) {
    const touch = options.touchUpdatedAt === true;
    db.prepare(`UPDATE runtime_credentials SET label = ?${touch ? ", updated_at = ?" : ""} WHERE id = ?`).run(
      ...(touch ? [rename.label, Date.now(), id] : [rename.label, id]),
    );
  }
  const after = selectionSnapshot(db, rename.runtimeProvider);
  if (before.signature !== after.signature) {
    throw new RuntimeCredentialSelectionChangedError(id, before.signature, after.signature);
  }
  return { rename, selection: { checked: true, unchanged: true, requests: after.requests } };
}

/**
 * Dry run of {@link renameRuntimeCredential}: the same validation and the same selection
 * check run inside a transaction that is always rolled back, so nothing is written.
 */
export function previewRuntimeCredentialRename(
  id: string,
  rawLabel: string,
  options: RuntimeCredentialRenameOptions = {},
): RuntimeCredentialRenameOutcome {
  ensureRuntimeCredentialTables();
  try {
    executeWrite(
      getDb(),
      (db) => {
        throw new PreviewRollback(applyRename(db, id, rawLabel, options));
      },
      { label: "runtime-credential-rename-preview" },
    );
  } catch (err) {
    if (err instanceof PreviewRollback) return err.outcome;
    throw err;
  }
  throw new Error("rename preview did not finish");
}

/**
 * Change only the display label of a credential. Id, secrets, fingerprint, status,
 * health, pool settings, `updated_at` and the session compatibility key are left
 * untouched, and the pool selection is computed before and after in the same
 * transaction: if it would differ, the rename is rolled back and refused.
 */
export function renameRuntimeCredential(
  id: string,
  rawLabel: string,
  options: RuntimeCredentialRenameOptions = {},
): {
  credential: RuntimeCredentialRecord;
  rename: RuntimeCredentialRename;
  selection: RuntimeCredentialRenameSelection;
} {
  ensureRuntimeCredentialTables();
  const value = executeWrite(getDb(), (db) => applyRename(db, id, rawLabel, options), {
    label: "runtime-credential-rename",
  });
  const credential = getRuntimeCredential(id);
  if (!credential) throw new Error(`Runtime credential not found: ${id}`);
  return { credential, rename: value.rename, selection: value.selection };
}
