/**
 * Plans for asking the installation owner to install or trust an app, built
 * from what is on disk now. Channel-free: the request goes through the grant
 * request core, which offers it to the owner on whatever channel reaches them.
 */
import { isAbsolute } from "node:path";
import { getAppManifest } from "./service.js";
import {
  diffConnections,
  type PreparedChange,
  planRollback,
  prepareLocalInstall,
  prepareOfficialInstall,
  prepareOfficialUpdate,
  type StoreOperationContext,
  stageOfficialChange,
  stagedDirFor,
} from "./store/install.js";
import { dbGetAgent } from "../router/router-db.js";
import { sha256Hex } from "./store/package.js";
import { readReceipt } from "./store/receipts.js";
import { manifestFileSha256, trustedManifestSha256 } from "./trust.js";
import { describeGrantsDiff } from "../permissions/grant-requests/apply-app.js";
import { safeLabel } from "../permissions/grant-requests/labels.js";
import { listOpenGrantRequests } from "../permissions/grant-requests/store.js";
import {
  type AppAllowGrantPlan,
  type AppInstallGrantPlan,
  type AppTrustGrantPlan,
  type GrantRequestRequester,
  isAppInstallGrantPlan,
} from "../permissions/grant-requests/types.js";

export class AppRequestPlanError extends Error {
  constructor(
    readonly code:
      | "APP_TRUST_NOT_REQUESTED"
      | "APP_SOURCE_NOT_ABSOLUTE"
      | "APP_SOURCE_INVALID"
      | "APP_ALLOW_AGENT_INVALID"
      | "APP_ALLOW_AGENT_NOT_FOUND"
      | "APP_OFFICIAL_REQUESTS_PENDING"
      | "APP_NOT_INSTALLED",
    message: string,
    readonly suggestedAction: string,
  ) {
    super(message);
    this.name = "AppRequestPlanError";
  }
}

/**
 * An agent the plan would show the app to must exist now: an exposure to an id
 * nobody holds would hand the app to whoever creates that agent later.
 */
function assertAgentExists(agent: string): void {
  if (dbGetAgent(agent)) return;
  throw new AppRequestPlanError(
    "APP_ALLOW_AGENT_NOT_FOUND",
    `There is no agent "${agent}" on this installation; nothing was requested.`,
    "Pass an agent id that `ravi agents list` shows.",
  );
}

/** The plan for letting one agent see and run one installed store app, from its receipt now. */
export function buildAppAllowPlan(
  appId: string,
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): AppAllowGrantPlan {
  const agent = agentId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent)) {
    throw new AppRequestPlanError(
      "APP_ALLOW_AGENT_INVALID",
      `"${agentId}" is not an agent id.`,
      "Pass the agent id as `ravi agents list` shows it.",
    );
  }
  assertAgentExists(agent);
  const receipt = readReceipt(appId, env);
  if (!receipt) {
    throw new AppRequestPlanError(
      "APP_NOT_INSTALLED",
      `${appId} is not installed from the store, so there is nothing to show to ${agent}.`,
      "Install it first: ravi apps install --from <absolute folder> --execute (the owner approves it).",
    );
  }
  return {
    profile: "app-allow",
    appId: receipt.id,
    appLabel: safeLabel(receipt.id, receipt.id),
    agentId: agent,
    version: receipt.version,
    treeHash: receipt.treeHash,
    appClass: receipt.class,
    contextAllow: [...receipt.grants.contextAllow].sort(),
    operations: Object.entries(receipt.grants.operations)
      .map(([id, operation]) => ({ id, mutating: operation.mutating === true }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    ...(Object.keys(receipt.grants.hooks ?? {}).length > 0 ? { hooks: { ...receipt.grants.hooks } } : {}),
  };
}

export function buildAppTrustPlan(appId: string, env: NodeJS.ProcessEnv = process.env): AppTrustGrantPlan {
  const record = getAppManifest(appId, { env });
  if (!record.valid || record.manifest?.sandbox?.callableFromRestrictedTurns !== true) {
    throw new AppRequestPlanError(
      "APP_TRUST_NOT_REQUESTED",
      `App ${record.id} has no valid manifest requesting sandbox.callableFromRestrictedTurns, so there is nothing to trust.`,
      `Fix the manifest (${record.path}) to request sandbox.callableFromRestrictedTurns, or install the revised folder with: ravi apps install --from <absolute folder> --trust --execute`,
    );
  }
  const id = record.manifest.id;
  const declared = record.manifest.operations;
  const entries =
    declared && typeof declared === "object" && !Array.isArray(declared)
      ? Object.entries(declared as Record<string, unknown>)
      : [];
  const operations = entries
    .map(([operationId, operation]) => ({
      id: operationId,
      mutating:
        typeof operation === "object" && operation !== null && (operation as { mutating?: unknown }).mutating === true,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return {
    profile: "app-trust",
    appId: id,
    appLabel: safeLabel(record.manifest.name ?? id, id),
    manifestPath: record.path,
    manifestSha256: manifestFileSha256(record.path),
    trustedBeforeSha256: trustedManifestSha256(id, env),
    operations,
  };
}

/**
 * The sha256 of the folder's manifest as the store will write it. Package files
 * are read and written as UTF-8 text (`readPackageDir`, `storePackage`), so this
 * equals `manifestFileSha256` of the installed file; a manifest that is not
 * valid UTF-8 would hash differently and its trust fails closed ("not the
 * approved one").
 */
function manifestShaOf(files: readonly { path: string; content: string }[]): { manifestSha256?: string } {
  const manifest = files.find((file) => file.path === "ravi.app.json");
  return manifest ? { manifestSha256: sha256Hex(manifest.content) } : {};
}

export function buildAppInstallPlan(
  input: { sourceDir: string; allowCode: boolean; trust: boolean; allowAgents: readonly string[] },
  env: NodeJS.ProcessEnv = process.env,
): AppInstallGrantPlan {
  if (!isAbsolute(input.sourceDir)) {
    throw new AppRequestPlanError(
      "APP_SOURCE_NOT_ABSOLUTE",
      `--from must be an absolute folder path on the host (got ${input.sourceDir}): the install runs in the daemon, not in your working directory.`,
      "Pass the absolute path of the app folder, the one that holds ravi.app.json.",
    );
  }
  // The path is shown to the owner on the approval prompt: a control character could forge a line there.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(input.sourceDir)) {
    throw new AppRequestPlanError(
      "APP_SOURCE_INVALID",
      "--from contains a control character (a line break, tab or similar); nothing was requested.",
      "Pass the folder path as one plain line, the one that holds ravi.app.json.",
    );
  }
  const allowAgents = allowAgentsOf(input.allowAgents);
  const prepared = prepareLocalInstall(input.sourceDir, { allowCode: input.allowCode }, { env });
  const installed = readReceipt(prepared.plan.id, env);
  const diff = describeGrantsDiff(prepared.plan.grantsDiff);
  const dropped = exposureDropped(prepared, env);
  return {
    profile: "app-install",
    appId: prepared.plan.id,
    appLabel: safeLabel(prepared.plan.id, prepared.plan.id),
    sourceDir: input.sourceDir,
    version: prepared.plan.version,
    treeHash: prepared.plan.treeHash,
    ...manifestShaOf(prepared.files),
    appClass: prepared.plan.class,
    allowCode: input.allowCode,
    from: installed ? { version: installed.version, treeHash: installed.treeHash } : null,
    grantsAdded: diff.added,
    grantsRemoved: diff.removed,
    ...credentialProvidersOf(diffConnections(installed?.grants ?? null, prepared.plan.grants)),
    ...(dropped.length > 0 ? { exposureDropped: dropped } : {}),
    allowAgents,
    trust: input.trust,
  };
}

function allowAgentsOf(input: readonly string[]): string[] {
  const allowAgents = [...new Set(input.map((agent) => agent.trim()).filter(Boolean))].sort();
  for (const agent of allowAgents) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agent)) {
      throw new AppRequestPlanError(
        "APP_ALLOW_AGENT_INVALID",
        `--allow names an invalid agent id: ${agent}.`,
        "Pass agent ids, comma-separated, as `ravi agents list` shows them.",
      );
    }
    assertAgentExists(agent);
  }
  return allowAgents;
}

/** The credential providers a change adds or drops, on the plan only when there is one: the card names every one. */
function credentialProvidersOf(providers: {
  added: string[];
  removed: string[];
}): Pick<AppInstallGrantPlan, "credentialProviders"> {
  return providers.added.length > 0 || providers.removed.length > 0 ? { credentialProviders: providers } : {};
}

/** The agents that see the app now and would stop seeing it with this change. */
function exposureDropped(prepared: { plan: { id: string; exposedTo: readonly string[] } }, env: NodeJS.ProcessEnv) {
  const before = readReceipt(prepared.plan.id, env)?.exposedTo ?? [];
  return before.filter((agent) => !prepared.plan.exposedTo.includes(agent)).sort();
}

/** Official requests one asker may keep waiting for the owner at once (each one stages a copy). */
export const OFFICIAL_REQUESTS_PENDING_MAX = 3;

function sameAsker(left: GrantRequestRequester, right: GrantRequestRequester): boolean {
  if (left.agentId || right.agentId) return left.agentId === right.agentId;
  return left.sessionName !== undefined && left.sessionName === right.sessionName;
}

/**
 * A turn stages files in the store before anyone approves. One asker may keep
 * only a few official requests waiting, so no agent can fill the staging
 * folder; the owner's "yes" or "no", or the 10-minute expiry, frees room.
 */
function assertOfficialRequestRoom(askedBy: GrantRequestRequester): void {
  const waiting = listOpenGrantRequests(Date.now()).filter(
    (request) =>
      isAppInstallGrantPlan(request.plan) &&
      request.plan.origin === "official" &&
      sameAsker(request.requester, askedBy),
  );
  if (waiting.length < OFFICIAL_REQUESTS_PENDING_MAX) return;
  throw new AppRequestPlanError(
    "APP_OFFICIAL_REQUESTS_PENDING",
    `${waiting.length} official app requests from this agent are already waiting for the owner (${waiting
      .map((request) => (isAppInstallGrantPlan(request.plan) ? request.plan.appId : "?"))
      .join(", ")}); nothing was downloaded or requested.`,
    "Wait for the owner to decide (or for the requests to expire in 10 minutes), then ask again.",
  );
}

/**
 * The plan for installing or updating an app from the official index. Built in
 * the turn, which may wait on the network: the version is picked, downloaded
 * and verified against the signed index now, and its files are kept in the
 * store's staging folder, so the owner's approval applies exactly them without
 * downloading anything.
 */
export async function buildOfficialAppPlan(
  input: {
    id: string;
    version?: string;
    skipCooldown?: boolean;
    allowAgents: readonly string[];
    trust: boolean;
    /** Show the plan only: the index cache is not saved and nothing is staged. */
    dryRun?: boolean;
    /** Who asks: bounds how many official requests (and staged copies) they keep waiting. */
    askedBy?: GrantRequestRequester;
  },
  ctx: StoreOperationContext = {},
): Promise<AppInstallGrantPlan | { upToDate: true; id: string; version: string }> {
  const env = ctx.env ?? process.env;
  const allowAgents = allowAgentsOf(input.allowAgents);
  if (input.dryRun !== true && input.askedBy) assertOfficialRequestRoom(input.askedBy);
  const installed = readReceipt(input.id, env);
  let prepared: PreparedChange;
  if (installed) {
    const update = await prepareOfficialUpdate(
      input.id,
      { version: input.version, skipCooldown: input.skipCooldown === true, persist: input.dryRun !== true },
      ctx,
    );
    if ("upToDate" in update) return update;
    prepared = update;
  } else {
    prepared = await prepareOfficialInstall(input.id, { version: input.version, persist: input.dryRun !== true }, ctx);
  }
  const stagedDir = input.dryRun === true ? stagedDirFor(prepared.plan, ctx) : stageOfficialChange(prepared, ctx);
  const diff = describeGrantsDiff(prepared.plan.grantsDiff);
  const dropped = exposureDropped(prepared, env);
  return {
    profile: "app-install",
    origin: "official",
    appId: prepared.plan.id,
    appLabel: safeLabel(prepared.plan.id, prepared.plan.id),
    sourceDir: stagedDir,
    version: prepared.plan.version,
    treeHash: prepared.plan.treeHash,
    ...manifestShaOf(prepared.files),
    appClass: prepared.plan.class,
    allowCode: false,
    from: installed ? { version: installed.version, treeHash: installed.treeHash } : null,
    grantsAdded: diff.added,
    grantsRemoved: diff.removed,
    ...credentialProvidersOf(diffConnections(installed?.grants ?? null, prepared.plan.grants)),
    ...(dropped.length > 0 ? { exposureDropped: dropped } : {}),
    ...(installed && input.skipCooldown === true ? { skipCooldown: true } : {}),
    allowAgents,
    trust: input.trust,
  };
}

/** The plan for going back to the earlier version the store kept, as the receipt says now. */
export function buildAppRollbackPlan(id: string, ctx: StoreOperationContext = {}): AppInstallGrantPlan {
  const env = ctx.env ?? process.env;
  const rollback = planRollback(id, ctx);
  const diff = describeGrantsDiff(rollback.grantsDiff);
  const dropped = exposureDropped({ plan: rollback }, env);
  return {
    profile: "app-install",
    origin: "rollback",
    appId: rollback.id,
    appLabel: safeLabel(rollback.id, rollback.id),
    sourceDir: rollback.packagePath,
    version: rollback.version,
    treeHash: rollback.treeHash,
    appClass: rollback.class,
    allowCode: rollback.class === "code",
    from: rollback.from,
    grantsAdded: diff.added,
    grantsRemoved: diff.removed,
    ...credentialProvidersOf(diffConnections(readReceipt(rollback.id, env)?.grants ?? null, rollback.grants)),
    ...(dropped.length > 0 ? { exposureDropped: dropped } : {}),
    allowAgents: [],
    trust: false,
  };
}
