import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const NATS_FIXTURE_FILE = ".fixture-nats-url";

/**
 * An inherited URL (including one loaded from .env) never opts source code into a broker.
 * Bind a single loopback listener to the selected fixture, outside the environment. A
 * subprocess losing either selection fails closed, even when running outside bun test.
 */
export function isFixtureBroker(url: string, state: string | undefined): boolean {
  const port = /^nats:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(url)?.[1];
  if (!state || !isAbsolute(state) || !port || Number(port) < 1024 || Number(port) > 65535 || port === "4222")
    return false;
  try {
    return readFileSync(join(state, NATS_FIXTURE_FILE), "utf8") === url;
  } catch {
    // no-cause: Missing, unreadable or invalid fixture selection always means offline.
    return false;
  }
}

export function natsTargetOptions(url: string, installed: boolean, env: NodeJS.ProcessEnv = process.env) {
  if (installed && env.NODE_ENV !== "test") return { servers: url };
  if (!isFixtureBroker(url, env.RAVI_STATE_DIR)) {
    throw new Error("NATS_ISOLATION_REQUIRED: use the review launcher or select a dedicated fixture broker");
  }
  return { servers: url, ignoreClusterUpdates: true, reconnect: false };
}
