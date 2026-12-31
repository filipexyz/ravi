import { cliApiError } from "@/server/cli/errors";
import { InstallationGatewayError, isGeneration } from "@/server/console/installation-gateway";

/** The module's refusals as the CLI error contract; anything else is rethrown unchanged. */
export function asCliGatewayError(error: unknown): unknown {
  if (error instanceof InstallationGatewayError) return cliApiError(error.status, error.code, error.message);
  return error;
}

/** A query parameter present exactly once, or null (absent or repeated). */
export function singleParam(url: URL, name: string): string | null {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? values[0]! : null;
}

/**
 * The generation a poll names: present once, written in canonical decimal (no sign, leading zero, exponent or fraction),
 * and a positive safe integer. Anything else is refused before any write.
 */
export function parseGenerationParam(url: URL): number {
  const raw = singleParam(url, "generation");
  const value = raw !== null && /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!isGeneration(value)) throw cliApiError(400, "PAYLOAD_INVALID", "generation is required, once, as a positive integer.");
  return value;
}
