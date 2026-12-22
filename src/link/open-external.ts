import { spawn } from "node:child_process";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The link is opened only when it is a web page: https anywhere, http only on
 * this machine (a local Console). Anything else (a file path, `file:`, a
 * custom scheme, a value that looks like an option) is refused, so a link
 * that came back from a server can never make the opener run a program.
 */
export function safeExternalUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (error) {
    throw new Error("Refusing to open a link that is not a valid URL.", { cause: error });
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error(`Refusing to open a link with scheme ${parsed.protocol}: only https pages are opened.`);
  }
  return parsed.href;
}

/**
 * The program and arguments that open `url`. No shell is involved on any
 * platform: on Windows the URL goes to the URL handler directly instead of
 * through `cmd /c start`, which would read `&` and `|` in the link as commands.
 */
export function externalOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  const href = safeExternalUrl(url);
  if (platform === "darwin") return { command: "open", args: [href] };
  if (platform === "win32") return { command: "rundll32", args: ["url.dll,FileProtocolHandler", href] };
  return { command: "xdg-open", args: [href] };
}

/** What `openExternal` uses to start the opener; tests replace it. */
export interface OpenExternalDeps {
  spawn?: typeof spawn;
  platform?: NodeJS.Platform;
}

/**
 * Open a page in the operator's browser. Every opener in the CLI (`ravi login`,
 * connectors, gmail approvals, MCP login) goes through here, so the link is
 * checked by `safeExternalUrl` before any program starts.
 * Best effort: callers print the link first and ignore a failure.
 */
export function openExternal(url: string, deps: OpenExternalDeps = {}): Promise<void> {
  let target: { command: string; args: string[] };
  try {
    target = externalOpenCommand(url, deps.platform);
  } catch (error) {
    return Promise.reject(error);
  }
  const start = deps.spawn ?? spawn;
  return new Promise((resolve, reject) => {
    const child = start(target.command, target.args, { stdio: "ignore", detached: true });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
