import { logger } from "../../utils/logger.js";
import { getLocalPermissionSource } from "./local-default.js";
import { permissionSourceMode, type PermissionSourceArea } from "./mode.js";
import { PermissionSourceError, type ResourceSubject } from "./types.js";

const log = logger.child("permissions:source");

/**
 * The migration seam of a resource check ("may this subject do `permission` on this object?"), the sibling of
 * `askSnapshotSource`. While the area's flag is `legacy` (the default) it returns `null` and the caller keeps the code
 * that decides today, untouched. With the flag at `source` it asks the permission source and returns its yes or no.
 *
 * A failed or malformed question is a NO and is logged (invariant I6: a failure is never a yes). A source error that is
 * not a permission failure is raised, never hidden.
 */
export function askResourceSource(
  area: PermissionSourceArea,
  subject: ResourceSubject,
  permission: string,
  objectType: string,
  objectId: string,
): boolean | null {
  if (permissionSourceMode(area) !== "source") return null;
  try {
    return getLocalPermissionSource().decide({ kind: "resource-access", subject, permission, objectType, objectId })
      .allowed;
  } catch (error) {
    if (error instanceof PermissionSourceError) {
      log.warn("The permission source could not answer a resource check; refusing", {
        area,
        code: error.code,
        error: error.message,
      });
      return false;
    }
    throw error;
  }
}
