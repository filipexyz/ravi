import { closeSync, openSync } from "node:fs";

// Bundled (minified, external source map) by profile.test.ts: its frames must be reported raw, on the bundle, never
// attributed to this source file.
export function hotOpenerForProfileTest(path: string, rounds: number): number {
  let opened = 0;
  for (let i = 0; i < rounds; i += 1) {
    closeSync(openSync(path, "r"));
    opened += 1;
  }
  return opened;
}
