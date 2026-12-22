import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { distributionRoot } from "../distribution/releases.js";

const sha = (seed: string) => seed.repeat(64).slice(0, 64);

/** A transaction journal as `begin` leaves it: the update is in flight, and a bundle outside it is not admitted. */
export function pendingJournal(state: string): void {
  const directory = distributionRoot(state);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(directory, "pending.json"),
    JSON.stringify({
      schema: 1,
      nonce: "entry-guard-test",
      pair: { from: sha("a"), to: sha("b"), active: sha("a") },
      candidate: { pin: { sha256: sha("b") }, bundleHash: sha("c") },
      phase: "stopping",
      previous: [{ name: "ravi", status: "online", pid: 4242, createdAt: 1 }],
      storeHash: sha("d"),
      globalBundle: null,
      removing: [],
      snapshot: null,
    }),
    { mode: 0o600 },
  );
}

/** A thread fence upgrade in progress: the interlock the maintenance guard looks for. */
export function pendingFence(state: string): void {
  const directory = join(state, "runtime-maintenance");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "interlock"), "");
}
