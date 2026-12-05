import { closeSync, openSync } from "node:fs";

// Declares a function named like the method in method-worker.ts; it never runs in the test.
export function sibling(path: string): number {
  function r(p: string) {
    closeSync(openSync(p, "r"));
    return 1;
  }
  return r(path);
}
