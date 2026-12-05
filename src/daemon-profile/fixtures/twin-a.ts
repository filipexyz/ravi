import { closeSync, openSync } from "node:fs";

// Same shape in twin-a.ts and twin-b.ts: the minifier gives both inner functions the same short name.
export function twinA(path: string, rounds: number): number {
  let opened = 0;
  function inner(p: string) {
    closeSync(openSync(p, "r"));
    return 1;
  }
  for (let i = 0; i < rounds; i += 1) opened += inner(path);
  return opened;
}
