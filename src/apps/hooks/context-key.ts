/**
 * The context key an app hook may get to call Ravi live (spec apps/hooks, PR 6). Opt-in per hook
 * (`hooks.prompt.context: true`). The key is a child of the authority this very turn runs with, cut down to the
 * app's own `context.allow`: what the turn cannot do is dropped, so the hook never holds more than the turn, and
 * never more than its manifest says. It lives only while the hook runs and is revoked, with everything derived from
 * it, as soon as the hook ends.
 *
 * Loop guard: a turn that a hook's key started (a relay or an execute sent by the hook) does not run app hooks again,
 * so a hook that writes to a session cannot feed itself.
 *
 * Channel-free: nothing here reads the channel.
 */
import { dbGetContext, type ContextCapability, type ContextRecord } from "../../router/router-db.js";
import { getSessionByName } from "../../router/index.js";
import { issueRuntimeContext, revokeRuntimeContext } from "../../runtime/context-registry.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { resolveRuntimePromptSource } from "../../runtime/runtime-request-builder.js";
import { issueTurnAuthorityForAppHook } from "../../runtime/runtime-request-context.js";
import { resolveRuntimeTurnOrigin } from "../../runtime/turn-origin.js";
import { askResourceSourceOrRefuse } from "../../permissions/source/resource-ask.js";
import { tryParseRaviAppCapability } from "../command.js";
import type { RaviAppManifestRecord } from "../types.js";
import { appHookErrorCause } from "./runner.js";

/** The kind of the context a hook gets. A turn whose caller has this kind in its lineage is a hook loop. */
export const APP_HOOK_CONTEXT_KIND = "app-hook";
/** How far up the lineage the loop guard looks; deeper chains are refused as loops. */
const MAX_LINEAGE_DEPTH = 16;

export interface AppHookContextKey {
  readonly contextKey: string;
  readonly contextId: string;
  /** The capabilities the hook holds, `permission:objectType:objectId`. */
  readonly capabilities: readonly string[];
  /** `context.allow` entries the turn could not grant, so the hook did not get them. */
  readonly dropped: readonly string[];
  /** Revokes the key and the borrowed turn authority, with their children. Never throws. */
  revoke(): void;
}

export type AppHookContextKeyResult =
  | { readonly ok: true; readonly key: AppHookContextKey }
  | { readonly ok: false; readonly reason: string };

export interface AppHookContextKeyDeps {
  issueAuthority?: typeof issueTurnAuthorityForAppHook;
  issueChild?: typeof issueRuntimeContext;
  revoke?: typeof revokeRuntimeContext;
  session?: typeof getSessionByName;
  resolveSource?: typeof resolveRuntimePromptSource;
}

/** A hook run without a key, and why: the one way this module says no. */
function noKey(reason: string): AppHookContextKeyResult {
  return { ok: false, reason };
}

function formatCapability(capability: ContextCapability): string {
  return `${capability.permission}:${capability.objectType}:${capability.objectId}`;
}

/**
 * Issues the key for one hook run, or says why there is none. Never throws: a hook that asked for a key and gets none
 * still runs, without it, and the trace says why.
 */
export function issueAppHookContextKey(
  input: {
    app: RaviAppManifestRecord;
    appId: string;
    agentId: string;
    sessionName: string;
    prompt: RuntimeLaunchPrompt;
    timeoutMs: number;
  },
  deps: AppHookContextKeyDeps = {},
): AppHookContextKeyResult {
  const declared = input.app.manifest?.context?.allow;
  if (!Array.isArray(declared) || declared.length === 0) return noKey("the app declares no context.allow");
  // Fails closed (review of #1260, N3): one entry that is not an explicit capability means no key at all, never a
  // key cut to the entries that parsed. `ravi apps check` refuses such a manifest; this guards a manifest edited later.
  const allow: string[] = [];
  for (const [index, entry] of declared.entries()) {
    if (typeof entry !== "string" || entry.includes("*") || !tryParseRaviAppCapability(entry)) {
      return noKey(
        `context.allow[${index}] (${JSON.stringify(entry)}) is not an explicit capability, so the hook gets no key; fix the manifest and check it with: ravi apps check ${input.appId}`,
      );
    }
    allow.push(entry);
  }
  const session = (deps.session ?? getSessionByName)(input.sessionName);
  if (!session) return noKey(`session ${input.sessionName} not found`);

  let authority: ContextRecord;
  try {
    authority = (deps.issueAuthority ?? issueTurnAuthorityForAppHook)({
      agentId: input.agentId,
      sessionKey: session.sessionKey,
      sessionName: input.sessionName,
      prompt: input.prompt,
      resolvedSource: (deps.resolveSource ?? resolveRuntimePromptSource)(input.prompt, session),
      appId: input.appId,
    });
  } catch (error) {
    return noKey(
      `the turn's authority could not be derived: ${appHookErrorCause(error, "apps.hooks.context.authority")}`,
    );
  }
  const revoke = deps.revoke ?? revokeRuntimeContext;
  const revokeAuthority = () => {
    try {
      revoke(authority.contextId, { cascade: true, reason: "app_hook_finished" });
    } catch {
      // no-cause: revocation is best effort here; the authority and its child expire on their own short TTL.
    }
  };

  // The ceiling: the app's own list, cut to what this turn can do. An entry the turn cannot grant is dropped, never
  // widened.
  const granted: ContextCapability[] = [];
  const dropped: string[] = [];
  for (const entry of allow) {
    const capability = tryParseRaviAppCapability(entry);
    if (
      capability &&
      askResourceSourceOrRefuse({ kind: "context", context: authority }, capability.permission, capability.objectType, [
        capability.objectId,
      ])
    ) {
      granted.push(capability);
    } else {
      dropped.push(entry);
    }
  }
  if (granted.length === 0) {
    revokeAuthority();
    return noKey(`this turn grants none of the app's context.allow (${dropped.join(", ")})`);
  }

  let child: ContextRecord;
  try {
    child = (deps.issueChild ?? issueRuntimeContext)({
      parent: authority,
      cliName: `app-hook:${input.appId}`,
      kind: APP_HOOK_CONTEXT_KIND,
      capabilities: granted,
      inheritCapabilities: false,
      // The hook is killed at its timeout; the key does not need to outlive it by much.
      ttlMs: input.timeoutMs + 5_000,
      metadata: { appId: input.appId, hook: "prompt", source: "app-hook" },
    });
  } catch (error) {
    revokeAuthority();
    return noKey(`the hook key could not be issued: ${appHookErrorCause(error, "apps.hooks.context.issue")}`);
  }

  return {
    ok: true,
    key: {
      contextKey: child.contextKey,
      contextId: child.contextId,
      capabilities: granted.map(formatCapability),
      dropped,
      revoke: revokeAuthority,
    },
  };
}

/** Whether a context, or any context it descends from, is an app hook's. Exported for the tests. */
export function isAppHookLineage(
  contextId: string | undefined,
  read: (id: string) => ContextRecord | null = dbGetContext,
): boolean {
  let cursor = contextId;
  for (let depth = 0; cursor && depth < MAX_LINEAGE_DEPTH; depth += 1) {
    let record: ContextRecord | null;
    try {
      record = read(cursor);
    } catch (error) {
      // Fails closed (review of #1260, N4): a lineage that cannot be read cannot prove the turn is not a loop.
      throw new Error(
        `the context ${cursor} in the turn's origin could not be read: ${appHookErrorCause(error, "apps.hooks.loop_guard")}`,
      );
    }
    if (!record) throw new Error(`the context ${cursor} in the turn's origin no longer exists`);
    if (record.kind === APP_HOOK_CONTEXT_KIND || record.metadata?.appHookAuthority) return true;
    const parent = record.metadata?.parentContextId;
    cursor = typeof parent === "string" ? parent : undefined;
  }
  // Deeper than any real chain: refuse it as a loop rather than walk on.
  return Boolean(cursor);
}

/**
 * Whether this turn was started by an app hook's key (directly or through its children). Throws when the origin's
 * lineage cannot be read; the caller then runs no hook (the guard fails closed).
 */
export function isAppHookLoopTurn(
  prompt: RuntimeLaunchPrompt,
  read: (id: string) => ContextRecord | null = dbGetContext,
): boolean {
  const origin = resolveRuntimeTurnOrigin(prompt._turnOrigin);
  return isAppHookLineage(origin?.callerContextId, read);
}
