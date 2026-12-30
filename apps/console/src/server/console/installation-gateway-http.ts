import { cliApiError } from "@/server/cli/errors";
import { InstallationGatewayError } from "@/server/console/installation-gateway";

/** The module's refusals as the CLI error contract; anything else is rethrown unchanged. */
export function asCliGatewayError(error: unknown): unknown {
  if (error instanceof InstallationGatewayError) return cliApiError(error.status, error.code, error.message);
  return error;
}
