// The extension points of the run lifecycle, shared by start, launch, sync,
// finish, deploy and the tick. Each hook lives in the module that owns its
// feature; this file only wires them, so features never edit each other's
// code paths. Hooks run as the run's person and never call the provider unless
// they say so.

import type { CloudContext, CloudDeps, ResolvedCloudDeps } from "./access";
import type { CloudAgentsCliResult } from "./cli";
import type { CloudAgentConfig, CloudAgentRow } from "./deploy";
import type { CloudRunRow } from "./lifecycle";
import type { CloudAgentProvider, ProviderEvent } from "./providers/types";
import type { CloudRunTrigger } from "./types";

/** An extra route group under `/api/cli/cloud-agents/...`; null when it does not match. */
export type CloudRoute = (
  ctx: CloudContext,
  method: string,
  segments: readonly string[],
  body: unknown,
  query: URLSearchParams,
) => Promise<CloudAgentsCliResult | null>;

/** What a run start knows before any row or provider call. Checks throw a CloudAgentsError. */
export type CloudRunStartCheck = {
  ctx: CloudContext;
  deps: ResolvedCloudDeps;
  project: { id: string; slug: string; organizationId: string };
  agent: CloudAgentRow;
  config: CloudAgentConfig;
  trigger: CloudRunTrigger;
  budgetUsdCents: number;
};

/** A run being launched: the vault and the provider of its organization. */
export type CloudRunLaunch = {
  ctx: CloudContext;
  deps: ResolvedCloudDeps;
  provider: CloudAgentProvider;
  run: CloudRunRow;
  agent: CloudAgentRow;
  config: CloudAgentConfig;
};

/** One sync page of provider events, after approvals were created. */
export type CloudRunEventsPage = {
  run: CloudRunRow;
  deps: ResolvedCloudDeps;
  provider: CloudAgentProvider;
  events: readonly ProviderEvent[];
  agentName: string;
};

/** The tick's guarded step: a failure counts as an error and returns the fallback. */
export type CloudTickStep = <T>(fallback: T, run: () => Promise<T>) => Promise<T>;

export type CloudTickInput = {
  cloudDeps: CloudDeps;
  deps: ResolvedCloudDeps;
  late: () => boolean;
  step: CloudTickStep;
};
