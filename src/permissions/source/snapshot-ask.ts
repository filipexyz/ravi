import { logger } from "../../utils/logger.js";
import type { ContextCapability } from "../../router/router-db.js";
import { getSnapshotPermissionSource } from "./local-snapshot.js";
import { PermissionSourceError, type CapabilityCandidate, type PermissionSource } from "./types.js";

const log = logger.child("permissions:source");

/**
 * "Can this snapshot do any of these?", asked of the permission source: the one place that decides the media-send
 * availability, the Knowledge section of the prompt, the Console bridge's capability checks (over the set the Console
 * delegated, never the provider chain) and the credential broker's two checks (the issued set and the live ceiling of the
 * agent). There is no second path. An incomplete candidate (an empty permission, object type or object id) is a no: a
 * caller that can be handed one refuses it first (`isCompleteCandidate`), with its own reason.
 *
 * A source that cannot answer is a NO, logged with its cause: the checks that ask build a turn's prompt and its actions
 * and must not break it, and a door that can only be opened ("may this turn send media?") stays shut on a failed read
 * (invariant I6: a failure is never a yes). An error that is not a permission failure is raised, never hidden.
 */
export function askSnapshotSource(
  capabilities: readonly ContextCapability[],
  candidates: readonly CapabilityCandidate[],
  source: PermissionSource = getSnapshotPermissionSource(),
): boolean {
  try {
    return source.decide({ kind: "snapshot-any", capabilities, candidates }).allowed;
  } catch (error) {
    if (error instanceof PermissionSourceError) {
      log.warn("The permission source could not answer a snapshot check; refusing", {
        code: error.code,
        error: error.message,
      });
      return false;
    }
    throw error;
  }
}
