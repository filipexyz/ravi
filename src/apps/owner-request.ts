/**
 * Plans for asking the installation owner to install or trust an app, built
 * from what is on disk now. Channel-free: the request goes through the grant
 * request core, which offers it to the owner on whatever channel reaches them.
 */
import { isAbsolute } from "node:path";
import { getAppManifest } from "./service.js";
import { prepareLocalInstall } from "./store/install.js";
import { sha256Hex } from "./store/package.js";
import { readReceipt } from "./store/receipts.js";
import { manifestFileSha256, trustedManifestSha256 } from "./trust.js";
import { describeGrantsDiff } from "../permissions/grant-requests/apply-app.js";
import { safeLabel } from "../permissions/grant-requests/labels.js";
import type { AppAllowGrantPlan, AppInstallGrantPlan, AppTrustGrantPlan } from "../permissions/grant-requests/types.js";

export class AppRequestPlanError extends Error {
  constructor(
    readonly code:
      | "APP_TRUST_NOT_REQUESTED"
      | "APP_SOURCE_NOT_ABSOLUTE"
      | "APP_SOURCE_INVALID"
      | "APP_ALLOW_AGENT_INVALID"
      | "APP_NOT_INSTALLED",
    message: string,
    readonly suggestedAction: string,
  ) {
    super(message);
    this.name = "AppRequestPlanError";
  }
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
  const allowAgents = [...new Set(input.allowAgents.map((agent) => agent.trim()).filter(Boolean))].sort();
  for (const agent of allowAgents) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agent)) {
      throw new AppRequestPlanError(
        "APP_ALLOW_AGENT_INVALID",
        `--allow names an invalid agent id: ${agent}.`,
        "Pass agent ids, comma-separated, as `ravi agents list` shows them.",
      );
    }
  }
  const prepared = prepareLocalInstall(input.sourceDir, { allowCode: input.allowCode }, { env });
  const installed = readReceipt(prepared.plan.id, env);
  const diff = describeGrantsDiff(prepared.plan.grantsDiff);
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
    allowAgents,
    trust: input.trust,
  };
}
