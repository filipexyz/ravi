// The wiring of the extension points in `extensions.ts`: which feature hooks
// run, in which order, at each point of a run's life. Features own their
// modules; only this file lists them.

import type { ResolvedCloudDeps } from "./access";
import { capRoutes, assertWithinCaps, checkCapsAfterRun, runCapsTick } from "./caps";
import { assertAgentApproved, catalogRoutes } from "./catalog";
import { assertCreditsCover, chargeRunCredits, creditRoutes } from "./credits";
import { deliverRunResult } from "./delivery";
import type { CloudRoute, CloudRunEventsPage, CloudRunStartCheck, CloudTickInput } from "./extensions";
import { deleteRunFiles } from "./inputs";
import type { CloudRunRow } from "./lifecycle";
import { memoryRoutes } from "./memory";
import { handleOutcomeEvents } from "./outcomes";
import { expireCloudQuestions, handleQuestionEvents, questionRoutes } from "./questions";
import { assertRunSecrets, secretRoutes } from "./secrets";
import { settingsRoutes } from "./settings";
import { emitRunThreadUpdate, threadRoutes } from "./threads";
import { processCloudTriggers, triggerRoutes } from "./triggers";
import { webhookRoutes } from "./webhooks";
import { assertWorkerOnline, runWorkersTick, workerRoutes } from "./workers";
import { handleWorkflowEvents } from "./workflows";

/** Checked before the contract routes of `cli.ts`, first match wins. */
export const CLOUD_PRODUCT_ROUTES: readonly CloudRoute[] = [
  webhookRoutes,
  threadRoutes,
  questionRoutes,
  secretRoutes,
  memoryRoutes,
  triggerRoutes,
  creditRoutes,
  capRoutes,
  settingsRoutes,
  catalogRoutes,
  workerRoutes,
];

/** Before a run's row exists: approval, caps, credits, worker, secrets. Throws the first refusal. */
export async function checkRunStart(check: CloudRunStartCheck) {
  await assertAgentApproved(check);
  await assertWithinCaps(check);
  // Where it runs (a worker, the Ravi provider) before what it costs.
  await assertWorkerOnline(check);
  await assertCreditsCover(check);
  await assertRunSecrets(check);
}

/** One sync page of events, after approvals: questions, outcomes, workflows. */
export async function handleProductEvents(page: CloudRunEventsPage) {
  await handleQuestionEvents(page);
  await handleOutcomeEvents(page);
  await handleWorkflowEvents(page);
}

/** A run reached a terminal status. Each hook is isolated: one failure never blocks the others. */
export async function afterRunFinished(run: CloudRunRow, deps: ResolvedCloudDeps, agentName: string) {
  await isolated("deliver result", () => deliverRunResult(run, deps, agentName));
  await isolated("thread update", () => emitRunThreadUpdate(run, deps));
  await isolated("charge credits", () => chargeRunCredits(run, deps));
  await isolated("check caps", () => checkCapsAfterRun(run, deps));
  await isolated("delete files", () => deleteRunFiles(run, deps));
}

/** An active run changed status (running, waiting for approval or input). */
export async function afterRunStatusChanged(run: CloudRunRow, deps: ResolvedCloudDeps) {
  await isolated("thread update", () => emitRunThreadUpdate(run, deps));
}

export type CloudProductTickResult = { questionsExpired: number; triggerRuns: number; caps: number; workers: number };

export async function runProductTick(input: CloudTickInput): Promise<CloudProductTickResult> {
  const questionsExpired = await input.step(0, () => expireCloudQuestions(input.deps));
  const workers = await input.step(0, () => runWorkersTick(input));
  const caps = await input.step(0, () => runCapsTick(input));
  const triggerRuns = await input.step(0, () => processCloudTriggers(input));
  return { questionsExpired, triggerRuns, caps, workers };
}

async function isolated(what: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    console.error(`cloud agents ${what} failed`, { message: error instanceof Error ? error.message : "unknown" });
  }
}
