import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { signalCodexTransportProcess } from "./codex-transport.js";
import { resolveCodexMcpIsolation } from "./codex-mcp-isolation.js";
import { buildRuntimeCredentialProfileEnv } from "./credential-profile-env.js";
import { claimProfileCheck, resetRuntimeCredentialHealth } from "./credential-store.js";
import type { RuntimeCredentialHealth, RuntimeCredentialRecord } from "./credential-types.js";
import { spawnProviderProcess } from "./provider-unavailable.js";

const windowUsage = z.object({ usedPercent: z.number().int().min(0).lt(100) });
const limits = z.object({
  primary: windowUsage,
  secondary: windowUsage.nullish(),
  rateLimitReachedType: z.null().optional(),
  spendControlReached: z.literal(false).nullish(),
});
// 0.179.0 explicitly forbids inferring permission from a reset or a percentage.
export const codexAccountUsage = z.object({
  ordinaryUsageAllowed: z.literal(true),
  rateLimits: limits,
  rateLimitsByLimitId: z.object({ codex: limits.optional() }).nullish(),
});

// No thread, turn, inherited API keys, provider output in logs, or auth file contents in Ravi.
export async function checkCodexAccount(home: string): Promise<boolean> {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: home };
  const cwd = "/";
  const isolation = resolveCodexMcpIsolation({ cwd, env });
  const child = spawnProviderProcess("codex", "codex", [...isolation.args, "app-server"], {
    cwd,
    // The CLI can be a wrapper. Own a separate process group for this check.
    detached: true,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  try {
    return await new Promise<boolean>((resolve) => {
      let next = 1;
      let buffer = "";
      let size = 0;
      let finished = false;
      const timer = setTimeout(() => finish(false), 8000);
      function finish(ok: boolean) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(ok);
      }
      const fail = () => finish(false);
      child.once("error", fail);
      child.once("exit", fail);
      if (!child.stdin || !child.stdout) return fail();
      const input = child.stdin;
      input.on("error", fail);
      child.stdout.on("error", fail);
      const send = (method: string, params: object, id?: number) =>
        input.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        size += chunk.length;
        if (size > 256 * 1024) return fail();
        buffer += chunk;
        let end = buffer.indexOf("\n");
        while (!finished && end >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          end = buffer.indexOf("\n");
          try {
            const msg = JSON.parse(line);
            if (msg.id === undefined && typeof msg.method === "string") continue;
            if (msg.id !== next || msg.method !== undefined || msg.error || !msg.result) return fail();
            if (next === 1) {
              next++;
              send("initialized", {});
              send("account/read", { refreshToken: false }, next);
            } else if (next === 2) {
              if (msg.result.account?.type !== "chatgpt") return fail();
              next++;
              send("account/rateLimits/read", {}, next);
            } else {
              finish(codexAccountUsage.safeParse(msg.result).success);
            }
          } catch {
            // no-cause: a malformed provider reply may contain account data.
            return fail();
          }
        }
      });
      send("initialize", { clientInfo: { name: "ravi", version: "0.0.0" } }, 1);
    });
  } finally {
    child.stdin?.destroy();
    child.stdout?.destroy();
    signalCodexTransportProcess(child, "SIGKILL");
  }
}

function revision(home: string, failedAt: number): string | undefined {
  try {
    const file = lstatSync(join(home, "auth.json"));
    if (file.isFile() && file.size > 0 && Math.floor(file.mtimeMs) > failedAt)
      return [file.dev, file.ino, file.mtimeMs, file.size].join("/");
  } catch {
    // no-cause: a missing or unreadable profile stays blocked without logging its path.
  }
  return undefined;
}

const pending = new Map<string, Promise<boolean>>();
/** Undefined skips this profile without spending the selection's one read. */
export function recoverCodexProfile(
  c: RuntimeCredentialRecord,
  h: RuntimeCredentialHealth | null,
  clock = Date.now,
  check = checkCodexAccount,
): Promise<boolean> | undefined {
  if (
    c.runtimeProvider !== "codex" ||
    !c.enabled ||
    c.sourceKind !== "provider-profile" ||
    (c.authMethod && c.authMethod !== "codex-profile" && c.authMethod !== "oauth") ||
    (c.status !== "invalid" && c.status !== "needs_reauth") ||
    c.lastErrorReason !== "auth_invalid" ||
    h?.lastFailureKind !== "auth_invalid" ||
    h.lastFailureAt === undefined ||
    c.bindings.length !== 1 ||
    c.bindings[0]?.sourceKind !== "provider-profile" ||
    c.bindings[0].targetKind !== "auth-profile" ||
    c.bindings[0].secretRef !== "file:" + c.authProfileRef
  )
    return undefined;
  const home = buildRuntimeCredentialProfileEnv("codex", c)?.CODEX_HOME;
  if (!home || !isAbsolute(home)) return undefined;
  const failedAt = h.lastFailureAt;
  const stamp = revision(home, failedAt);
  if (!stamp) return undefined;
  const key = JSON.stringify([c.id, c.fingerprint, h.requestCount, failedAt, stamp]);
  const existing = pending.get(key);
  if (existing) return existing;
  const claim = claimProfileCheck(c, h, stamp, clock);
  if (!claim) return undefined;
  const attempt = Promise.resolve()
    .then(async () => {
      try {
        if (!(await check(home))) return false;
      } catch {
        // no-cause: provider and profile errors are private and cannot establish recovery.
        return false;
      }
      // The login can change while BEGIN IMMEDIATE waits for another writer.
      return (
        resetRuntimeCredentialHealth(c.id, {
          credential: c,
          health: h,
          claim,
          isCurrentRevision: () => revision(home, failedAt) === stamp,
        }).credential.status === "healthy"
      );
    })
    .finally(() => pending.delete(key));
  pending.set(key, attempt);
  return attempt;
}
