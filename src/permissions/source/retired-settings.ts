import { dbDeleteSetting, dbGetSetting } from "../../router/router-db.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";

const log = logger.child("permissions:retired-settings");

/**
 * Settings that guarded a permission behaviour during its migration and no longer mean anything: the behaviour is how
 * the system works now, with no switch. Each is deleted at boot so nobody reads a row that looks like it still decides
 * something. One key per line: a migration PR adds the key of the flag it removes.
 *
 * Deleting is safe whatever the value was: the new behaviour is the old `on`, and an installation that had it off (the
 * default) gets the same behaviour as every other one, which is the point of having no flag.
 */
export const RETIRED_PERMISSION_SETTINGS: readonly string[] = [
  "permissions.block.revokes",
  "permissions.no_owner.close_dm",
];

export interface RetireSettingsDeps {
  readonly keys?: readonly string[];
  readonly getSetting?: (key: string) => string | null;
  readonly deleteSetting?: (key: string) => boolean;
}

export interface RetireSettingsResult {
  /** Keys that were present and are gone now. */
  readonly removed: readonly string[];
  /** Keys that could not be read or deleted, with the cause: they stay, and the next boot tries again. */
  readonly failed: ReadonlyArray<{ readonly key: string; readonly cause: string }>;
}

/**
 * Delete the retired settings. Idempotent (a second run removes nothing), exact keys only (never a prefix: the live
 * `permissions.*` settings stay), and it never throws: a failed key is reported and tried again at the next boot.
 */
export function retirePermissionSettings(deps: RetireSettingsDeps = {}): RetireSettingsResult {
  const getSetting = deps.getSetting ?? dbGetSetting;
  const deleteSetting = deps.deleteSetting ?? dbDeleteSetting;
  const removed: string[] = [];
  const failed: Array<{ key: string; cause: string }> = [];
  for (const key of deps.keys ?? RETIRED_PERMISSION_SETTINGS) {
    try {
      if (getSetting(key) === null) continue;
      if (deleteSetting(key)) removed.push(key);
    } catch (error) {
      const diagnostic = errorDiagnostic(error);
      failed.push({ key, cause: diagnostic.cause });
      log.warn("A retired permission setting could not be deleted; it stays and the next boot tries again", {
        key,
        error: diagnostic,
      });
    }
  }
  if (removed.length > 0) log.info("Retired permission settings deleted", { keys: removed });
  return { removed, failed };
}
