import { authenticateCliRequest } from "@/server/cli/auth";
import { cliFailure, cliSuccess, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { handleGithubOwner } from "@/server/console/github-owner/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { access: "write" });
    const body = await readJsonBody(request, requestId, { maxBytes: 400_000 });
    const result = await handleGithubOwner({ ...auth, requestId }, body, {
      reauthenticate: async () => ({
        ...await authenticateCliRequest(request, requestId, { access: "write", touch: false }),
        requestId,
      }),
    });
    return cliSuccess(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const response = cliFailure(error, requestId);
    response.headers.set("cache-control", "no-store");
    return response;
  }
}
