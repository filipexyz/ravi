import { closeSync, openSync } from "node:fs";

// An object method: the sampler names its frame `r`, the same short name as a function in method-sibling.ts.
const worker = {
  r(path: string, rounds: number) {
    let opened = 0;
    for (let i = 0; i < rounds; i += 1) {
      closeSync(openSync(path, "r"));
      opened += 1;
    }
    return opened;
  },
};

export function work(path: string, rounds: number): number {
  return worker.r(path, rounds);
}
