import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { NATS_FIXTURE_FILE } from "../nats-target.js";

/** Only call on a fresh fixture with a listener the test started. Never infer this from NATS_URL. */
export function pinFixtureNats(state: string, url: string): void {
  writeFileSync(join(state, NATS_FIXTURE_FILE), url, { flag: "wx", mode: 0o600 });
}
