/**
 * Apply an owner-approved app plan: trust an installed manifest for restricted
 * turns, or install an app from a local folder (and optionally show it to agents
 * and trust it). Channel-free: the adapters only render the plan and hand back
 * the verified decision.
 *
 * Every plan pins what the owner saw (the manifest sha256, the folder's tree
 * hash, the version it replaces). The plan is re-read here, at approval time,
 * and anything that moved since the request is refused with nothing applied.
 */
import { isAbsolute } from "node:path";
import { getAppManifest } from "../../apps/service.js";
import {
  commitChange,
  commitRollback,
  type PreparedChange,
  planRollback,
  prepareLocalInstall,
  prepareStagedOfficialChange,
  pruneStagedChanges,
  setExposure,
  type GrantsDiff,
  type StoreOperationContext,
} from "../../apps/store/install.js";
import { AppStoreError } from "../../apps/store/types.js";
import { dbGetAgent } from "../../router/router-db.js";
import { readReceipt } from "../../apps/store/receipts.js";
import { sha256Hex } from "../../apps/store/package.js";
import {
  AppTrustManifestMismatchError,
  manifestFileSha256,
  trustApp,
  trustedManifestSha256,
} from "../../apps/trust.js";
import type { RaviAppManifestRecord } from "../../apps/types.js";
import type { AppAllowGrantPlan, AppInstallGrantPlan, AppTrustGrantPlan } from "./types.js";
import { clearAppHookMutes } from "../../apps/hooks/bindings.js";

/**
 * Trust the manifest only if it is the sha the owner approved. Only that
 * mismatch becomes "changed after the request"; any other failure (disk,
 * permissions, an invalid manifest) keeps its own cause. A plan from before the
 * install plan pinned its manifest has no sha and is trusted as installed.
 */
function trustWithApprovedSha(
  record: RaviAppManifestRecord,
  env: NodeJS.ProcessEnv,
  approvedSha256: string | undefined,
): { readonly changed: boolean } {
  try {
    return trustApp(record, env, undefined, approvedSha256);
  } catch (error) {
    if (error instanceof AppTrustManifestMismatchError) {
      throw new AppPlanStaleError(`${error.message} The manifest changed after the request; ask again.`);
    }
    throw error;
  }
}

/** The approved plan no longer matches what is on disk: nothing was applied. */
export class AppPlanStaleError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AppPlanStaleError";
  }
}

/**
 * Flatten a store grants diff into the lines an approver reads. The credential providers come first: the card lists a
 * dozen entries, and an app may declare more operations than that.
 */
export function describeGrantsDiff(
  diff: GrantsDiff | null,
  connections: { added: readonly string[]; removed: readonly string[] } = { added: [], removed: [] },
): { added: string[]; removed: string[] } {
  const providers = {
    added: connections.added.map((entry) => `credential provider ${entry}`),
    removed: connections.removed.map((entry) => `credential provider ${entry}`),
  };
  if (!diff) return providers;
  return {
    added: [
      ...providers.added,
      ...diff.contextAllow.added.map((entry) => `context ${entry}`),
      ...diff.operations.added.map((entry) => `operation ${entry}`),
      ...diff.operations.changed.map((entry) => `operation ${entry} (changed)`),
      ...diff.hooks.added.map((entry) => `turn hook ${entry}`),
      ...diff.hooks.changed.map((entry) => `turn hook ${entry} (changed)`),
    ],
    removed: [
      ...providers.removed,
      ...diff.contextAllow.removed.map((entry) => `context ${entry}`),
      ...diff.operations.removed.map((entry) => `operation ${entry}`),
      ...diff.hooks.removed.map((entry) => `turn hook ${entry}`),
    ],
  };
}

function restrictedTurnsRequested(record: RaviAppManifestRecord): boolean {
  return record.valid && record.manifest?.sandbox?.callableFromRestrictedTurns === true;
}

/** Whether the app's current manifest is the one already trusted. */
export function appTrustHeld(plan: AppTrustGrantPlan, env: NodeJS.ProcessEnv = process.env): boolean {
  return trustedManifestSha256(plan.appId, env) === plan.manifestSha256;
}

/**
 * Trust the manifest the owner approved. Refused, with nothing written, when
 * the app's manifest moved or changed after the request, or no longer asks for
 * restricted-turn calls.
 */
export function applyAppTrustPlan(
  plan: AppTrustGrantPlan,
  env: NodeJS.ProcessEnv = process.env,
): { readonly changed: boolean } {
  let record: RaviAppManifestRecord;
  try {
    record = getAppManifest(plan.appId, { env });
  } catch (error) {
    throw new AppPlanStaleError(
      `App ${plan.appId} cannot be read any more (${error instanceof Error ? error.message : String(error)}); nothing was applied.`,
    );
  }
  if (record.path !== plan.manifestPath) {
    throw new AppPlanStaleError(
      `App ${plan.appId} now comes from ${record.path}, not ${plan.manifestPath}; nothing was applied. Ask again.`,
    );
  }
  let sha: string;
  try {
    sha = manifestFileSha256(record.path);
  } catch (error) {
    throw new AppPlanStaleError(
      `The manifest of ${plan.appId} cannot be read (${error instanceof Error ? error.message : String(error)}); nothing was applied.`,
    );
  }
  if (sha !== plan.manifestSha256) {
    throw new AppPlanStaleError(
      `The manifest of ${plan.appId} changed after the request (sha256 ${sha.slice(0, 12)}, approved ${plan.manifestSha256.slice(0, 12)}); nothing was applied. Ask again.`,
    );
  }
  if (!restrictedTurnsRequested(record)) {
    throw new AppPlanStaleError(
      `The manifest of ${plan.appId} does not request sandbox.callableFromRestrictedTurns, or is invalid; nothing was applied.`,
    );
  }
  return { changed: trustWithApprovedSha(record, env, plan.manifestSha256).changed };
}

/**
 * Install the folder the owner approved, show it to the agents the plan names,
 * and trust it when the plan says so. The folder is read again and its tree hash
 * must equal the approved one; the installed version must still be the one the
 * plan replaces.
 */
/** Tests point the apply at a signed test source; production always uses the official one. */
let storeSourceForTest: Pick<StoreOperationContext, "source" | "fetcher" | "now"> | undefined;
export function setAppStoreSourceForTest(source?: Pick<StoreOperationContext, "source" | "fetcher" | "now">): void {
  storeSourceForTest = source;
}

function preparedFromFolder(plan: AppInstallGrantPlan, env: NodeJS.ProcessEnv): PreparedChange {
  const prepared = prepareLocalInstall(plan.sourceDir, { allowCode: plan.allowCode }, { env });
  if (prepared.plan.id !== plan.appId) {
    throw new AppPlanStaleError(
      `The folder now holds app ${prepared.plan.id}, not ${plan.appId}; nothing was applied.`,
    );
  }
  if (prepared.plan.treeHash !== plan.treeHash) {
    throw new AppPlanStaleError(
      `The folder ${plan.sourceDir} changed after the request (tree ${prepared.plan.treeHash.slice(0, 12)}, approved ${plan.treeHash.slice(0, 12)}); nothing was applied. Ask again.`,
    );
  }
  return prepared;
}

/** The official version downloaded and verified when asked, applied from the store's staged copy. */
function preparedFromStagedCopy(plan: AppInstallGrantPlan, env: NodeJS.ProcessEnv): PreparedChange {
  try {
    return prepareStagedOfficialChange(
      plan.appId,
      plan.sourceDir,
      { version: plan.version, treeHash: plan.treeHash },
      { ...storeSourceForTest, env },
    );
  } catch (error) {
    if (
      error instanceof AppStoreError &&
      (error.code === "APP_PACKAGE_INVALID" || error.code === "APP_PACKAGE_MISSING")
    ) {
      throw new AppPlanStaleError(`${error.message} Nothing was applied; ask again.`, { cause: error });
    }
    throw error;
  }
}

export function applyAppInstallPlan(
  plan: AppInstallGrantPlan,
  env: NodeJS.ProcessEnv = process.env,
): { readonly changed: boolean; readonly version: string; readonly trusted: boolean; readonly exposedTo: string[] } {
  if (!isAbsolute(plan.sourceDir)) {
    throw new AppPlanStaleError(`The folder ${plan.sourceDir} is not an absolute path; nothing was applied.`);
  }
  const installed = readReceipt(plan.appId, env);
  const installedNow = installed ? { version: installed.version, treeHash: installed.treeHash } : null;
  const unchanged = installedNow?.treeHash === plan.treeHash;
  if (!unchanged && (installedNow?.treeHash ?? null) !== (plan.from?.treeHash ?? null)) {
    throw new AppPlanStaleError(
      `The installed ${plan.appId} changed after the request (now ${installedNow ? `${installedNow.version}` : "not installed"}, the plan replaces ${plan.from ? plan.from.version : "nothing"}); nothing was applied. Ask again.`,
    );
  }
  if (!unchanged) {
    const origin = plan.origin ?? "folder";
    if (origin === "rollback") {
      const rollback = planRollback(plan.appId, { ...storeSourceForTest, env });
      if (rollback.treeHash !== plan.treeHash || rollback.packagePath !== plan.sourceDir) {
        throw new AppPlanStaleError(
          `The version ${plan.appId} would roll back to is now ${rollback.version}, not ${plan.version}; nothing was applied. Ask again.`,
        );
      }
      commitRollback(rollback, { ...storeSourceForTest, env });
    } else {
      const prepared = origin === "official" ? preparedFromStagedCopy(plan, env) : preparedFromFolder(plan, env);
      // Fail before writing anything: a manifest that is not the approved one must not end up installed and untrusted.
      if (plan.trust && plan.manifestSha256 !== undefined) {
        const manifest = prepared.files.find((file) => file.path === "ravi.app.json");
        const sha = manifest ? sha256Hex(manifest.content) : null;
        if (sha !== plan.manifestSha256) {
          throw new AppPlanStaleError(
            `The manifest in ${plan.sourceDir} is not the approved one; nothing was installed or trusted. Ask again.`,
          );
        }
      }
      commitChange(prepared, { ...storeSourceForTest, env });
      // Another pending request may use the same staged copy: it stays until the TTL, and old ones go now.
      if (origin === "official") pruneStagedChanges({ ...storeSourceForTest, env });
    }
  }
  const exposedTo = new Set(readReceipt(plan.appId, env)?.exposedTo ?? []);
  for (const agent of plan.allowAgents) {
    const { receipt } = setExposure(plan.appId, agent, true, { env, expectedTreeHash: plan.treeHash });
    for (const entry of receipt.exposedTo) exposedTo.add(entry);
  }
  let trusted = false;
  if (plan.trust) {
    const record = getAppManifest(plan.appId, { env });
    if (!restrictedTurnsRequested(record)) {
      throw new AppPlanStaleError(
        `${plan.appId} was installed, but its manifest does not request sandbox.callableFromRestrictedTurns: it was not trusted.`,
      );
    }
    try {
      trustWithApprovedSha(record, env, plan.manifestSha256);
    } catch (error) {
      if (unchanged) throw error;
      // This approval wrote the install (and any exposure): say so, so the owner does not read "nothing happened".
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${plan.appId} ${plan.version} was installed but not trusted: ${detail}`, { cause: error });
    }
    trusted = true;
  }
  return { changed: !unchanged, version: plan.version, trusted, exposedTo: [...exposedTo].sort() };
}

/** Everything the install plan would do is already in place. */
export function appInstallHeld(plan: AppInstallGrantPlan, env: NodeJS.ProcessEnv = process.env): boolean {
  const installed = readReceipt(plan.appId, env);
  if (installed?.treeHash !== plan.treeHash) return false;
  if (!plan.allowAgents.every((agent) => installed.exposedTo.includes(agent))) return false;
  if (!plan.trust) return true;
  try {
    const record = getAppManifest(plan.appId, { env });
    return trustedManifestSha256(plan.appId, env) === manifestFileSha256(record.path);
  } catch {
    // no-cause: an unreadable installed manifest is not trusted, so the plan still has work to do.
    return false;
  }
}

/**
 * Show the installed app to the agent the owner approved. The installed tree
 * hash must still be the one in the plan: a different version (or none) applies
 * nothing.
 */
export function applyAppAllowPlan(
  plan: AppAllowGrantPlan,
  env: NodeJS.ProcessEnv = process.env,
): { readonly changed: boolean; readonly exposedTo: string[] } {
  const receipt = readReceipt(plan.appId, env);
  if (!receipt) {
    throw new AppPlanStaleError(`${plan.appId} is no longer installed; nothing was applied.`);
  }
  if (receipt.treeHash !== plan.treeHash) {
    throw new AppPlanStaleError(
      `${plan.appId} changed after the request (now ${receipt.version}, approved ${plan.version}); nothing was applied. Ask again.`,
    );
  }
  if (!dbGetAgent(plan.agentId)) {
    throw new AppPlanStaleError(`Agent ${plan.agentId} no longer exists; nothing was applied.`);
  }
  try {
    // The tree hash is checked again on the same receipt read that writes the exposure.
    const { receipt: next, changed } = setExposure(plan.appId, plan.agentId, true, {
      env,
      expectedTreeHash: plan.treeHash,
    });
    // The card told the owner which hooks start with this exposure: an old "switch off" does not outlive a fresh allow.
    clearAppHookMutes({ appId: plan.appId, agentId: plan.agentId });
    return { changed, exposedTo: [...next.exposedTo].sort() };
  } catch (error) {
    if (error instanceof AppStoreError && error.code === "APP_CHANGED") {
      throw new AppPlanStaleError(`${error.message} It changed after the request; ask again.`, { cause: error });
    }
    throw error;
  }
}

/** The agent already sees this exact version of the app. */
export function appAllowHeld(plan: AppAllowGrantPlan, env: NodeJS.ProcessEnv = process.env): boolean {
  const receipt = readReceipt(plan.appId, env);
  return receipt?.treeHash === plan.treeHash && receipt.exposedTo.includes(plan.agentId);
}
