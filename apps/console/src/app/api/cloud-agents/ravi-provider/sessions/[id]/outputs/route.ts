import { type NextRequest } from "next/server";

import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliSuccess, requestIdFrom } from "@/server/cli/http";
import { RAVI_OUTPUT_MAX_BYTES } from "@/server/console/cloud-agents/providers/ravi";
import { raviCallbackDepsFromEnv, uploadRaviSessionOutput } from "@/server/console/cloud-agents/providers/ravi-callbacks";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * A Ravi provider sandbox uploads one output file: the raw bytes as the body,
 * its name in `x-ravi-output-name`, at most 20 MB. Bearer: the session token.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  const requestId = requestIdFrom(request);
  try {
    const { id } = await context.params;
    const length = request.headers.get("content-length");
    if (length && Number(length) > RAVI_OUTPUT_MAX_BYTES) throw cliApiError(413, "PAYLOAD_INVALID", "An output file is at most 20 MB.");
    const bytes = new Uint8Array(await request.arrayBuffer());
    const result = await uploadRaviSessionOutput(
      id,
      request.headers.get("authorization"),
      { name: request.headers.get("x-ravi-output-name"), contentType: request.headers.get("content-type"), bytes },
      raviCallbackDepsFromEnv(),
    );
    return cliSuccess(result, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return cliFailure(error, requestId);
  }
}
