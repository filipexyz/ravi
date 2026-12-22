import { createLocalPermissionSource } from "./local.js";
import type { PermissionSource } from "./types.js";

let instance: PermissionSource | null = null;

/**
 * The local permission source for questions about a snapshot a caller already holds (`snapshot-any`). It has no
 * person-turn calculation wired, so it never reaches into the runtime and can be imported from anywhere without an
 * import cycle. A person-turn question to it fails with `AUTHORITY_UNAVAILABLE`; use `getLocalPermissionSource()`.
 */
export function getSnapshotPermissionSource(): PermissionSource {
  instance ??= createLocalPermissionSource({});
  return instance;
}

/** For tests only: answer snapshot questions with another source (one that cannot answer, for a failed read). Refused anywhere but a test run. */
export function setSnapshotPermissionSourceForTests(source: PermissionSource | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("setSnapshotPermissionSourceForTests is for tests only");
  instance = source;
}
