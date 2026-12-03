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

/**
 * For tests: stand in for the shared instance with a double. Prefer this to `mock.module`, which outlives the test file
 * and leaks into every other file of the same test process.
 */
export function setSnapshotPermissionSourceForTests(source: PermissionSource | null): void {
  instance = source;
}

/** For tests: forget the shared instance (and its counters). */
export function resetSnapshotPermissionSourceForTests(): void {
  instance = null;
}
