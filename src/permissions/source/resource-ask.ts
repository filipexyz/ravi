import { logger } from "../../utils/logger.js";
import { getLocalPermissionSource } from "./local-default.js";
import { permissionSourceMode, type PermissionSourceArea } from "./mode.js";
import { PermissionSourceError, type PermissionSource, type ResourceSubject } from "./types.js";

const log = logger.child("permissions:source");

/**
 * The migration seam of a resource check ("may this subject do `permission` on this object?"), the sibling of
 * `askSnapshotSource`. While the area's flag is `legacy` (the default) it returns `null` and the caller keeps the code
 * that decides today, untouched. With the flag at `source` it asks the permission source and returns its yes or no.
 *
 * A source that cannot answer is NOT turned into "permission denied": the `PermissionSourceError` (with its code and the
 * real cause) is logged and raised, so the command says "authority unavailable" and not "no permission" (invariant I6:
 * a failure is neither a yes nor a no). The check that asks is a command or a gate, never the turn's prompt, so raising is
 * the honest answer there (the prompt-side seam, `askSnapshotSource`, refuses instead).
 */
export function askResourceSource(
  area: PermissionSourceArea,
  subject: ResourceSubject,
  permission: string,
  objectType: string,
  objectIds: readonly string[],
  source?: PermissionSource,
): boolean | null {
  if (permissionSourceMode(area) !== "source") return null;
  try {
    return (source ?? getLocalPermissionSource()).decide({
      kind: "resource-access",
      subject,
      permission,
      objectType,
      objectIds,
    }).allowed;
  } catch (error) {
    if (error instanceof PermissionSourceError) {
      log.warn("The permission source could not answer a resource check", {
        area,
        code: error.code,
        error: error.message,
      });
    }
    throw error;
  }
}
