// Builds a URL on the Console API from a configured path and refuses any result that leaves the base origin.
//
// `new URL(path, base)` drops the base when `path` is absolute ("https://other.example/x") or protocol-relative
// ("//other.example/x"), and the `*_PATH` variables of this Worker are plain configuration. Every call that attaches a
// control token or a signed header to the result must build its URL here, so a mistyped or malicious path variable
// fails closed instead of sending the credential to another host.
//
// Keep the copies in `workers/pages/src`, `workers/mail/src` and `workers/mcp/src` byte-identical: each Worker ships
// on its own (the self-host image copies only `workers/pages`), and `console-endpoint.test.ts` fails when they drift.

export class ConsoleEndpointOriginError extends Error {
  constructor() {
    super("console endpoint leaves the configured Console origin");
    this.name = "ConsoleEndpointOriginError";
  }
}

export function consoleEndpoint(path: string, base: string): URL {
  const baseUrl = new URL(base);
  const endpoint = new URL(path, baseUrl);
  if (endpoint.origin !== baseUrl.origin || endpoint.username !== "" || endpoint.password !== "") {
    throw new ConsoleEndpointOriginError();
  }
  return endpoint;
}
