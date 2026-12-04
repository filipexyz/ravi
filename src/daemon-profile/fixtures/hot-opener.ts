import { closeSync, openSync } from "node:fs";

// Bundled (minified, external source map) by profile.test.ts: the sampled frame must resolve to this file.
export function hotOpenerForProfileTest(path: string, rounds: number): number {
  let opened = 0;
  for (let i = 0; i < rounds; i += 1) {
    closeSync(openSync(path, "r"));
    opened += 1;
  }
  return opened;
}
