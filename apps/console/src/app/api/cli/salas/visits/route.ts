import { randomUUID } from "node:crypto";

import { CliApiError, cliApiError } from "@/server/cli/errors";
import { cliFailure, cliSuccess } from "@/server/cli/http";
import { controlSalasVisit } from "@/server/console/salas/visits";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    return cliSuccess(await controlSalasVisit(request), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Never send a submitted link, database arguments or credential to the error logger.
    const failure = error instanceof CliApiError ? error : cliApiError(503, "SERVER_UNAVAILABLE");
    const response = cliFailure(failure, randomUUID());
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
