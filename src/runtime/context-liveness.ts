import { dbGetContext, type ContextRecord } from "../router/router-db.js";
import { isJobContinuationContext } from "./job-continuation-meta.js";

/**
 * Whether a context a caller holds in memory is still live: neither the copy nor
 * its stored row is revoked or expired. In-process authorization (host tools,
 * `source: "tool"` command access, child issue) works from a cached record that
 * revocation does not touch, so it asks the store here. A context with no
 * stored row (built in memory) is judged by its own fields.
 */
export function isRuntimeContextLive(
  context: Pick<ContextRecord, "contextId" | "revokedAt" | "expiresAt"> & { metadata?: Record<string, unknown> | null },
  now = Date.now(),
  options: { allowJobContinuation?: boolean } = {},
): boolean {
  const ended = (
    record: Pick<ContextRecord, "revokedAt" | "expiresAt"> & { metadata?: Record<string, unknown> | null },
  ) =>
    Boolean((record.revokedAt && record.revokedAt <= now) || (record.expiresAt && record.expiresAt <= now)) ||
    // A turn context held for a running detached job (`jobs/continuation.ts`)
    // is dead to every consumer except the CLI command gate, which opts in.
    (!options.allowJobContinuation && isJobContinuationContext(record));
  if (ended(context)) return false;
  const stored = context.contextId ? dbGetContext(context.contextId) : null;
  return !stored || !ended(stored);
}
