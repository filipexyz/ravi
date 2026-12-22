/**
 * Upstream provider a managed credential request carries.
 *
 * Leaf module: the daemon request builder, the runtime liveness probe and the
 * `runtime credentials select` preview all derive the upstream here, so the
 * three ask the pool the SAME question. A credential pinned to an upstream
 * (`upstreamProvider: "anthropic"`) is only eligible for a request that names
 * that upstream; a caller that forgot to derive it saw the credential refused
 * as `upstream_mismatch` while a real turn would have used it.
 */

import type { RuntimeProviderId } from "./types.js";

export function resolveRuntimeCredentialUpstreamProvider(
  runtimeProviderId: RuntimeProviderId,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const selector = model?.trim();
  const slashIndex = selector?.indexOf("/") ?? -1;
  if (selector && slashIndex > 0 && slashIndex < selector.length - 1) {
    return selector.slice(0, slashIndex);
  }
  if (runtimeProviderId === "pi") {
    return env.RAVI_PI_PROVIDER?.trim() || env.PI_PROVIDER?.trim() || "openai";
  }
  if (runtimeProviderId === "codex") {
    return env.RAVI_CODEX_PROVIDER?.trim() || env.CODEX_PROVIDER?.trim() || "openai";
  }
  if (runtimeProviderId === "claude") {
    return (
      env.RAVI_CLAUDE_UPSTREAM_PROVIDER?.trim() ||
      env.CLAUDE_CODE_PROVIDER?.trim() ||
      env.ANTHROPIC_PROVIDER?.trim() ||
      "anthropic"
    );
  }
  return undefined;
}
