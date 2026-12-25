import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError, refusalDetails, refusalFromPayload } from "@/server/cli/errors";
import { cliFailure, cliSuccess, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { ConsoleApiError } from "@/server/console/api-error";
import { createProject } from "@/server/console/projects";
import { listProjects } from "@/server/console/read-model";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const requestId = requestIdFrom(request);

  try {
    const auth = await authenticateCliRequest(request, requestId);
    if (!auth.scopes.includes("console.projects.read")) {
      return cliFailure(cliApiError(403, "PROJECT_ACCESS_DENIED"), requestId);
    }

    return cliSuccess(await listProjects(workspaceFromCliAuth(auth)));
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

export async function POST(request: NextRequest) {
  const requestId = requestIdFrom(request);

  try {
    const auth = await authenticateCliRequest(request, requestId);
    if (!auth.scopes.includes("console.projects.link")) {
      return cliFailure(cliApiError(403, "PROJECT_ACCESS_DENIED"), requestId);
    }

    return cliSuccess(
      await createProject({
        body: await readJsonBody(request, requestId),
        requestId,
        workspace: workspaceFromCliAuth(auth),
      }),
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof ConsoleApiError) {
      return cliFailure(projectCliError(error), requestId);
    }
    return cliFailure(error, requestId);
  }
}

function workspaceFromCliAuth(auth: Awaited<ReturnType<typeof authenticateCliRequest>>) {
  const role = auth.membership.role;
  if (!role) {
    throw cliApiError(403, "PROJECT_ACCESS_DENIED");
  }

  return {
    mode: "workos" as const,
    user: auth.user,
    organization: auth.organization,
    membership: { ...auth.membership, role },
  };
}

function projectCliError(error: ConsoleApiError) {
  if (error.payload.error === "slug_unavailable") {
    // The class of refusal, never the policy behind it: taken and reserved read the same.
    return cliApiError(
      400,
      "PAYLOAD_INVALID",
      undefined,
      refusalDetails({ reason: "slug_unavailable", field: "slug" }),
    );
  }
  if (error.payload.error === "invalid_request" || error.payload.error === "validation_failed") {
    return cliApiError(400, "PAYLOAD_INVALID", undefined, refusalFromPayload(error.payload));
  }
  if (error.payload.error === "forbidden") {
    return cliApiError(
      403,
      "PROJECT_ACCESS_DENIED",
      undefined,
      refusalFromPayload(error.payload),
    );
  }
  return cliApiError(503, "SERVER_UNAVAILABLE");
}
