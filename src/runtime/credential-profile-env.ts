/**
 * Credential profile environment helpers.
 *
 * Leaf module: pure helpers shared by the daemon request builder and the
 * runtime liveness probe. Keep it free of daemon imports so CLI paths (and
 * their test harnesses) can use the probe without dragging the full
 * runtime-request-builder graph.
 */

import { displayRuntimeCredentialLabel } from "./credential-label.js";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { RuntimeCredentialAttemptBinding } from "./credential-types.js";
import type { RuntimeProviderId } from "./types.js";

export function buildRuntimeCredentialProfileEnv(
  runtimeProviderId: RuntimeProviderId,
  binding: Pick<RuntimeCredentialAttemptBinding, "authProfileRef"> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const authProfileRef = binding?.authProfileRef?.trim();
  if (!authProfileRef) return undefined;
  const profilePath = expandHomePath(authProfileRef);
  if (runtimeProviderId === "codex") {
    return { CODEX_HOME: profilePath };
  }
  if (runtimeProviderId === "claude") {
    // Claude Code keys its stored login on whether CLAUDE_CONFIG_DIR is set, not
    // only on the directory it names. Naming the default directory explicitly
    // makes it look for a different login than the one the operator created by
    // logging in normally, so the default profile must stay implicit.
    if (!env.CLAUDE_CONFIG_DIR?.trim() && isDefaultClaudeProfilePath(profilePath)) return undefined;
    return { CLAUDE_CONFIG_DIR: profilePath };
  }
  return undefined;
}

function isDefaultClaudeProfilePath(profilePath: string): boolean {
  return resolve(profilePath) === resolve(homedir(), ".claude");
}

function expandHomePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return `${homedir()}${value.slice(1)}`;
  return value;
}

export interface RuntimeCredentialResolutionFailureContext {
  upstreamProvider?: string;
  agentId?: string;
}

/**
 * The pool's verdict in one line an agent can repass. Each refused credential
 * is named with its reason code and the plain cause (`detail`). The wording
 * avoids `<word containing credential/secret/token>:` and bracketed spans: the
 * CLI's diagnostic redactor treats those as secret assignments and replaced the
 * whole list with "[redacted:credentials]", which is how an RUNTIME_PROBE_FAILED
 * reached a customer with no cause at all.
 */
export function formatRuntimeCredentialResolutionFailure(
  runtimeProviderId: RuntimeProviderId,
  model: string | undefined,
  rejected: Array<{ label: string; reason: string; detail?: string }>,
  context: RuntimeCredentialResolutionFailureContext = {},
): string {
  const asked = [
    context.upstreamProvider ? `upstream ${context.upstreamProvider}` : null,
    context.agentId ? `agent ${context.agentId}` : null,
  ].filter(Boolean);
  const head = `No managed runtime credential could be resolved for provider ${runtimeProviderId}${model ? ` model ${model}` : ""}${asked.length ? ` (${asked.join(", ")})` : ""}.`;
  if (rejected.length === 0) return head;
  const shown = rejected.slice(0, 5).map((item) => {
    const code = safeReasonCode(item.reason);
    return item.detail
      ? `${displayRuntimeCredentialLabel(item.label)} refused (${code}) because the ${item.detail}`
      : `${displayRuntimeCredentialLabel(item.label)} refused (${code})`;
  });
  const more = rejected.length > shown.length ? `; ${rejected.length - shown.length} more refused` : "";
  return `${head} Pool refused ${rejected.length} entr${rejected.length === 1 ? "y" : "ies"} - ${shown.join("; ")}${more}.`;
}

/** Reason codes keep their words; separators become spaces so no `key:value` reads as a secret assignment. */
function safeReasonCode(reason: string): string {
  return reason
    .replace(/[:=[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
