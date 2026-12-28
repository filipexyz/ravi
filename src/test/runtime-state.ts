import {
  loadPricingCatalog,
  resetPricingCatalogForTests,
  type PricingCatalogSnapshot,
} from "../costs/pricing-catalog.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "./ravi-state.js";

/**
 * The host prewarms pricing without awaiting it, even for a turn with no usage.
 * Fill the real default cache before starting the loop so prewarm and accounting
 * both hit the same local snapshot. No global fetch mock or background writer.
 */
export async function createIsolatedRuntimeState(
  prefix: string,
  entries: PricingCatalogSnapshot["entries"] = {},
): Promise<string> {
  const stateDir = await createIsolatedRaviState(prefix);
  try {
    const snapshot = await loadPricingCatalog({ fetchImpl: async () => Response.json(entries) });
    if (!snapshot) throw new Error("Failed to initialize the isolated runtime pricing catalog");
    return stateDir;
  } catch (error) {
    await cleanupIsolatedRuntimeState(stateDir);
    throw error;
  }
}

export async function cleanupIsolatedRuntimeState(stateDir?: string | null): Promise<void> {
  if (!stateDir) return;
  // Drop the per-directory snapshots while we still hold the isolated state lock.
  resetPricingCatalogForTests();
  await cleanupIsolatedRaviState(stateDir);
}
