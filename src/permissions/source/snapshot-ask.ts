import { logger } from "../../utils/logger.js";
import type { ContextCapability } from "../../router/router-db.js";
import { getSnapshotPermissionSource } from "./local-snapshot.js";
import { permissionSourceMode, type PermissionSourceArea } from "./mode.js";
import { PermissionSourceError, type CapabilityCandidate } from "./types.js";

const log = logger.child("permissions:source");

/**
 * The migration seam of a "can this snapshot do any of these?" check. While the area's flag is `legacy` (the default)
 * it returns `null` and the caller keeps the code that decides today, untouched. When an operator has switched the flag
 * to `source` it asks the permission source and returns its yes or no.
 *
 * A failed or malformed question is a NO and is logged: for a check that can only open a door ("may this turn send
 * media?", "show the knowledge section?"), refusing is the safe side of a failed read (invariant I6: a failure is
 * never a yes). The flag is read on every call, so switching it back is immediate.
 */
export function askSnapshotSource(
  area: PermissionSourceArea,
  capabilities: readonly ContextCapability[],
  candidates: readonly CapabilityCandidate[],
): boolean | null {
  if (permissionSourceMode(area) !== "source") return null;
  try {
    return getSnapshotPermissionSource().decide({ kind: "snapshot-any", capabilities, candidates }).allowed;
  } catch (error) {
    if (error instanceof PermissionSourceError) {
      log.warn("The permission source could not answer a snapshot check; refusing", {
        area,
        code: error.code,
        error: error.message,
      });
      return false;
    }
    throw error;
  }
}
