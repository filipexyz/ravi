/**
 * Where a hook runs (spec apps/hooks, "Where it runs"): on every turn of an agent that has it. A local app (repo,
 * plugin, `$RAVI_HOME`) has it where the operator switched it on; a store app has it on the agents it is exposed to
 * (`ravi apps allow`), unless the hook was switched off for that agent. A wildcard grant never counts as either:
 * only the exposure the owner approved for that agent, or the hook the operator switched on.
 */
import { storeExposureFor } from "../store/gate.js";
import { listReceipts, readReceipt } from "../store/receipts.js";
import { type AppHookBinding, isAppHookMuted, listAppHookBindings } from "./bindings.js";
import type { AppHookActivation, AppHookName } from "./types.js";

export interface ActiveAppHook extends AppHookBinding {
  readonly via: AppHookActivation;
}

/** Whether the app was installed from the store: its hook then follows the exposure, not a switch. */
export function isStoreApp(appId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return readReceipt(appId, env) !== null;
  } catch {
    // no-cause: an unreadable receipt means the app is treated as a store app (the stricter reading): its hook never
    // runs from a switch alone, only from an exposure that can be read.
    return true;
  }
}

/** The store apps whose `hook` runs for `agentId`: active, exposed to the agent, declaring the hook, not switched off. */
export function listExposedStoreHooks(
  agentId: string,
  hook: AppHookName,
  env: NodeJS.ProcessEnv = process.env,
): ActiveAppHook[] {
  const out: ActiveAppHook[] = [];
  for (const receipt of listReceipts(env)) {
    if (receipt.state !== "active") continue;
    if (!receipt.exposedTo.includes(agentId)) continue;
    if (!Object.hasOwn(receipt.grants.hooks ?? {}, hook)) continue;
    if (isAppHookMuted(receipt.id, agentId, hook)) continue;
    out.push({
      appId: receipt.id,
      agentId,
      hook,
      enabledAt: Date.parse(receipt.installedAt) || 0,
      enabledBy: "exposure",
      // Not pinned here: the store's exposure is what the owner approved, and it is cleared on any change.
      manifestSha256: "",
      command: "",
      via: "exposure",
    });
  }
  return out;
}

/**
 * Whether a switched-on binding runs now. A local app's does. A store app's prompt hook follows its exposure, never a
 * binding; any other hook of a store app (`toolAfter`) needs its binding AND the app still active and shown to that
 * agent, read at the moment of use: an exposure that was taken away, a quarantine or an uninstall stops it at once.
 */
export function bindingRuns(binding: AppHookBinding, env: NodeJS.ProcessEnv = process.env): boolean {
  const exposure = storeExposureFor(binding.appId, binding.agentId, env);
  if (exposure === "not-store") return true;
  return binding.hook !== "prompt" && exposure === "exposed";
}

/** The switched-on bindings of `hook` for `agentId` that run now (see `bindingRuns`). */
export function listRunnableBindings(
  agentId: string,
  hook: AppHookName,
  env: NodeJS.ProcessEnv = process.env,
): AppHookBinding[] {
  return listAppHookBindings({ agentId })
    .filter((binding) => binding.hook === hook)
    .filter((binding) => bindingRuns(binding, env));
}

/** Every hook that runs for `agentId`: the switched-on local apps plus the exposed store apps (once per app). */
export function listActiveAppHooks(
  agentId: string,
  hook: AppHookName,
  env: NodeJS.ProcessEnv = process.env,
): ActiveAppHook[] {
  const switched = listRunnableBindings(agentId, hook, env)
    // A store app's prompt hook never runs from a switch: it follows the exposure the owner approved.
    .map((binding): ActiveAppHook => ({ ...binding, via: "hooks-on" }));
  const exposed = listExposedStoreHooks(agentId, hook, env);
  const seen = new Set(switched.map((entry) => entry.appId));
  return [...switched, ...exposed.filter((entry) => !seen.has(entry.appId))];
}

/** Every hook that runs on any agent, for `apps hooks list`: the switched-on local apps and the exposed store apps. */
export function listAllActiveAppHooks(env: NodeJS.ProcessEnv = process.env): ActiveAppHook[] {
  const out: ActiveAppHook[] = listAppHookBindings()
    .filter((binding) => bindingRuns(binding, env))
    .map((binding): ActiveAppHook => ({ ...binding, via: "hooks-on" }));
  const agents = new Set<string>();
  for (const receipt of listReceipts(env)) for (const agent of receipt.exposedTo) agents.add(agent);
  for (const agentId of [...agents].sort()) out.push(...listExposedStoreHooks(agentId, "prompt", env));
  return out.sort(
    (left, right) =>
      left.appId.localeCompare(right.appId) ||
      left.agentId.localeCompare(right.agentId) ||
      left.hook.localeCompare(right.hook),
  );
}
