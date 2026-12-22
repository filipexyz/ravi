// Minimal entry for Codex's PreToolUse Bash hook (`<bundle dir>/codex-hook.js context codex-bash-hook`).
//
// Codex starts one process per Bash tool call. Through the full CLI bundle that process loads the whole
// command registry (about 1.8 s of CPU and 400 MiB at peak, daemon study of 05/12/2026) only to forward the
// payload to the gateway. This entry runs the same gateway path the full CLI runs for this command
// (`registry.ts`, `isCodexBashHookCommand`) and nothing else:
//   - gateway configuration that cannot be read            -> deny ("invalid gateway configuration")
//   - a gateway                                            -> `dispatchRemoteCodexBashHook` (deny on any failure)
//   - no gateway but a runtime context key                 -> deny ("gateway unavailable")
//   - neither (an operator running the hook by hand)       -> deny: the hook only ever authorizes a runtime
//     context through the gateway, so there is nothing local to authorize against.
// Before any of that it does what the full CLI does first (`src/cli/env.ts`, then the guard in `src/cli/index.ts`):
//   - it reads `<state dir>/.env` with the CLI's precedence, so a gateway set only for the installation is reached;
//   - an app hook child without its own context key is refused (APP_HOOK_NO_RAVI_ACCESS) before any gateway
//     configuration or credential is read.
// It never allows anything by itself: the only allow is the gateway's own `{}` validated by the return schema.
// Arguments other than `context codex-bash-hook` (or the `codex-tool-hook` alias) are refused, so a wrong
// hooks.json fails closed instead of authorizing something else.
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { codexHookTransportFailure, dispatchRemoteCodexBashHook } from "./codex-hook-transport.js";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import {
  APP_HOOK_NO_RAVI_ACCESS_CODE,
  APP_HOOK_NO_RAVI_ACCESS_MESSAGE,
  runsInsideAppHookWithoutKey,
} from "./app-hook-env.js";
import { buildPreToolUseDenyResult } from "../bash/hook.js";
import { applyRaviEnvFile } from "./env-file.js";
import { requiresRemoteGateway, resolveRemoteGatewayConfig } from "./remote-gateway.js";

const HOOK_OPERATION = "context codex-bash-hook";
const HOOK_COMMANDS = new Set(["codex-bash-hook", "codex-tool-hook"]);

export async function runCodexHookEntry(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  try {
    applyRaviEnvFile(env, join(getRaviStateDir(env), ".env"), false);
    if (runsInsideAppHookWithoutKey(env)) {
      return buildPreToolUseDenyResult(`${APP_HOOK_NO_RAVI_ACCESS_CODE}: ${APP_HOOK_NO_RAVI_ACCESS_MESSAGE}`);
    }
    if (argv[0] !== "context" || !HOOK_COMMANDS.has(argv[1] ?? "") || argv.length !== 2) {
      return codexHookTransportFailure(`unexpected hook arguments: ${argv.join(" ")}`);
    }
    let config: Awaited<ReturnType<typeof resolveRemoteGatewayConfig>>;
    try {
      config = await resolveRemoteGatewayConfig(env, HOOK_OPERATION);
    } catch (error) {
      return codexHookTransportFailure(`invalid gateway configuration: ${errorDiagnostic(error).cause}`);
    }
    if (config) return await dispatchRemoteCodexBashHook(config, {});
    if (requiresRemoteGateway(env)) return codexHookTransportFailure("gateway unavailable");
    return codexHookTransportFailure("runtime context key is missing");
  } catch (error) {
    return codexHookTransportFailure(`hook entry failed: ${errorDiagnostic(error).cause}`);
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await runCodexHookEntry(process.argv.slice(2))));
}
