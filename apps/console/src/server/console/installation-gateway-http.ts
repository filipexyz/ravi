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

/** The member call's body cap: one legal call (path and a body of `CALL_MAX_BODY`), with JSON escapes worst case. */
export const MEMBER_CALL_MAX_BYTES = 420 * 1024;

/**
 * Reads a JSON body counting bytes as they arrive, and stops reading as soon as the count passes `maxBytes` (a
 * declared `content-length` above it is refused before reading). Nothing past the cap is buffered, chunked or not.
 */
export async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 }> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return { ok: false, status: 413 };
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = request.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, status: 400 };
    }
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) };
  } catch {
    return { ok: false, status: 400 };
  }
}

/** The CLI routes' form: the bounded read, refusals in the CLI error contract. */
export async function readBoundedCliJson(request: Request, maxBytes: number): Promise<unknown> {
  const read = await readBoundedJson(request, maxBytes);
  if (read.ok) return read.value;
  if (read.status === 413) throw cliApiError(413, "PAYLOAD_INVALID", "Request body is too large.");
  throw cliApiError(400, "PAYLOAD_INVALID", "Request body must be valid JSON.");
}
