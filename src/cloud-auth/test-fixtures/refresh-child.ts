/**
 * One local process holding the Console login in memory and refreshing it,
 * as the daemon, the channel runner or a one-off command does. Prints the
 * outcome as one JSON line. Run by `refresh-race.test.ts` as a real process.
 */
import { sleep } from "bun";
import { ConsoleApiClient, refreshCredentialsForStore } from "../client.js";
import { CloudAuthError } from "../errors.js";
import { deleteCloudCredentials, writeCloudCredentials } from "../storage.js";
import type { CloudCredentials } from "../types.js";

const held = JSON.parse(process.env.RAVI_TEST_HELD_CREDENTIALS ?? "null") as CloudCredentials;
const startAt = Number(process.env.RAVI_TEST_START_AT ?? "0");
const client = new ConsoleApiClient({ consoleUrl: held.consoleUrl, actorContact: () => null });
if (startAt > Date.now()) await sleep(startAt - Date.now());
try {
  const refreshed = await refreshCredentialsForStore({
    client,
    credentials: held,
    write: writeCloudCredentials,
    delete: deleteCloudCredentials,
  });
  console.log(JSON.stringify({ ok: true, refreshToken: refreshed.refreshToken }));
} catch (error) {
  console.log(
    JSON.stringify({
      ok: false,
      code: error instanceof CloudAuthError ? error.code : "UNKNOWN",
      message: String(error),
    }),
  );
}
