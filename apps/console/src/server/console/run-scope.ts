// The cloud run a Console call is made for. The Console MCP sets it around
// every operation a cloud run token calls (`callAsCloudRun`), so code deep in a
// write (an inbox item recorded in a Bases row transaction, a page comment
// reply) knows a run wrote it: event triggers drop such events as `self_event`
// and `ravi.channels.deliver` finds the run's conversation. Nothing else
// carries the run: the operation actor only knows the run's project.

import { AsyncLocalStorage } from "node:async_hooks";

export type CloudRunScope = {
  /** The active runs the call may belong to; one when the Worker sent the token id. */
  runIds: readonly string[];
  /** The run token's project. */
  projectId: string;
};

const storage = new AsyncLocalStorage<CloudRunScope>();

/** Runs `fn` as a call of these cloud runs. */
export function inCloudRunScope<T>(scope: CloudRunScope, fn: () => T): T {
  return storage.run({ runIds: [...scope.runIds], projectId: scope.projectId }, fn);
}

/** The cloud run scope of the current call, or null for a person's own call. */
export function currentCloudRunScope(): CloudRunScope | null {
  return storage.getStore() ?? null;
}
