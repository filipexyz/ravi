import { readFileSync } from "node:fs";
import { chromium } from "playwright";

/**
 * The capture browser as its own process (and, in the standalone install, its own container): a Playwright browser
 * server the Pages runtime connects to, so Chromium's sandbox (which needs user and network namespaces) runs under a
 * seccomp profile that only this container gets. The runtime that serves sites keeps the default profile.
 *
 * The boundary is the network, not the path. A Playwright browser server answers `GET /json` with its WebSocket path,
 * so whoever reaches the port can drive the browser. In the standalone install it listens on a network that only the
 * Pages runtime (which drives it) and the proxy (through which it opens sites) join. The path
 * (RAVI_PAGES_CAPTURE_WS_PATH) still has to match exactly for a connection.
 *
 * RAVI_PAGES_CAPTURE_HOST_RULES (`MAP *.<pages-domain> <proxy address>`) points every site host at the proxy, so the
 * browser needs no resolver.
 */
function setting(name: string, required = false) {
  const file = process.env[`${name}_FILE`]?.trim();
  const value = (file ? readFileSync(file, "utf8") : process.env[name])?.trim();
  if (required && !value) throw new Error(`Missing ${name}`);
  return value;
}

export function captureServerOptions(env: (name: string, required?: boolean) => string | undefined = setting) {
  const wsPath = env("RAVI_PAGES_CAPTURE_WS_PATH", true)!;
  if (!/^\/[A-Za-z0-9_-]{32,128}$/.test(wsPath)) throw new Error("pages_capture_ws_path_invalid");
  const tlsSpki = env("RAVI_PAGES_BROWSER_TLS_SPKI");
  const hostRules = env("RAVI_PAGES_CAPTURE_HOST_RULES");
  if (hostRules && !/^MAP \*\.[a-z0-9.-]+ (\d{1,3}\.){3}\d{1,3}$/.test(hostRules)) throw new Error("pages_capture_host_rules_invalid");
  if (tlsSpki && !tlsSpki.split(",").every((pin) => /^[A-Za-z0-9+/]{43}=$/.test(pin))) throw new Error("pages_capture_tls_pin_invalid");
  return {
    host: env("RAVI_PAGES_CAPTURE_BIND") ?? "0.0.0.0",
    port: Number(env("RAVI_PAGES_CAPTURE_PORT") ?? 9223),
    wsPath,
    headless: true,
    chromiumSandbox: true,
    executablePath: env("RAVI_PAGES_BROWSER_EXECUTABLE"),
    args: [
      ...(tlsSpki ? [`--ignore-certificate-errors-spki-list=${tlsSpki}`] : []),
      ...(hostRules ? [`--host-resolver-rules=${hostRules}`] : []),
    ],
  };
}

export async function startCaptureServer() {
  const options = captureServerOptions();
  const server = await chromium.launchServer(options);
  console.info("pages_capture_server_started", { port: options.port });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void server.close().finally(() => process.exit(0)); });
  return server;
}

if (import.meta.main) {
  startCaptureServer().catch((error) => {
    console.error("pages_capture_server_failed", error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
