/**
 * The Console control read contract, applied in one place: the gateway, as soon as the request is known to come under
 * a `console-control` key. Whoever holds the key (the relay, or anyone calling the gateway with it directly) gets the
 * same answer: a body with anything off the read's input is refused before the command runs, and what comes back is
 * the read's contract only (`reads.ts`). The relay does not cut answers on its own.
 */
import { isTagSchemaReady } from "../tags/tag-db.js";
import { consoleReadForPath, projectReadAnswer, readErrorBody, refuseReadInput } from "./reads.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function codeOnly(status: number, code: string): Response {
  return new Response(readErrorBody(code), { status, headers: JSON_HEADERS });
}

/**
 * Run a read under the control key through the contract. `run` executes the command and returns its gateway answer.
 * Refusals before it runs: a path off the contract (403 `CONSOLE_CONTROL_REFUSED`), a body off the read's input
 * (400 `INVALID_REQUEST`), and a tag store this process has not prepared at boot (503 `STATE_NOT_READY`): the reads
 * look tags up, and a first tag read would migrate the store, which a read must never do.
 */
export async function consoleControlGatewayRead(
  pathname: string,
  rawBody: string,
  run: () => Promise<Response>,
): Promise<Response> {
  const read = consoleReadForPath(pathname);
  if (!read) return codeOnly(403, "CONSOLE_CONTROL_REFUSED");
  if (refuseReadInput(read, rawBody.length > 0 ? rawBody : undefined)) return codeOnly(400, "INVALID_REQUEST");
  if (!isTagSchemaReady()) return codeOnly(503, "STATE_NOT_READY");
  const answer = await run();
  const projected = projectReadAnswer(read, answer.status, await answer.text());
  return new Response(projected.body, { status: projected.status, headers: JSON_HEADERS });
}
