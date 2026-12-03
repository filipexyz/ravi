// A namespace import on purpose: callers of the flag (media send, Knowledge) sit in modules whose tests replace
// router-db with a partial mock, and a named import of a missing export fails at link time instead of reading `legacy`.
import * as routerDb from "../../router/router-db.js";

/**
 * Which implementation answers a permission question in one area. Every area starts on `legacy`, the code that decides
 * today. An area moves to `source` only in the PR that migrates it, once the parity replay shows no difference, and
 * only by an operator: the `permissions.` settings prefix is refused to any enforced scope (`settings set` and
 * `settings delete` both check it), so an agent or a contact can never flip it.
 */
export const PERMISSION_SOURCE_AREAS = ["turn", "gateway", "credentials", "automation", "owner", "writes"] as const;
export type PermissionSourceArea = (typeof PERMISSION_SOURCE_AREAS)[number];
export type PermissionSourceMode = "legacy" | "source";

export function permissionSourceSettingKey(area: PermissionSourceArea): string {
  return `permissions.source.${area}`;
}

/**
 * Anything but the exact value `source` is `legacy`: a typo, an empty value or an unreadable setting keeps the
 * behaviour of today, never the new path.
 */
export function permissionSourceMode(area: PermissionSourceArea): PermissionSourceMode {
  let value: string | null = null;
  try {
    value = routerDb.dbGetSetting(permissionSourceSettingKey(area));
  } catch {
    // no-cause: an unreadable setting means "not switched on", which is the unchanged behaviour (`legacy`).
    return "legacy";
  }
  return value === "source" ? "source" : "legacy";
}
