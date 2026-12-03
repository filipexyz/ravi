/**
 * App hooks on the turn (spec apps/hooks): an app declares in its manifest an operation the runtime calls on every
 * turn of an agent it is switched on for. PR 1 ships the prompt hook only: the app returns named blocks the runtime
 * puts in the turn's preamble. The app is trusted (decision of the operator, 02/12): the core neither reads nor
 * filters what it returns; the limits below exist only so a hook never takes the turn down.
 */

export const APP_HOOK_PROMPT_REQUEST_SCHEMA = "ravi.app.hook.prompt.request/v1";
export const APP_HOOK_PROMPT_RESPONSE_SCHEMA = "ravi.app.hook.prompt.response/v1";

/** The hooks a manifest may declare. */
export const APP_HOOK_NAMES = ["prompt", "toolBefore", "toolAfter"] as const;
export type AppHookName = (typeof APP_HOOK_NAMES)[number];

export const APP_TOOL_AFTER_REQUEST_SCHEMA = "ravi.app.hook.tool-after.request/v1";

export const APP_PROMPT_HOOK_DEFAULT_TIMEOUT_MS = 1_500;
export const APP_PROMPT_HOOK_MAX_TIMEOUT_MS = 5_000;
export const APP_PROMPT_HOOK_DEFAULT_ORDER = 100;
/** One block's text. */
export const APP_PROMPT_HOOK_MAX_BLOCK_BYTES = 16 * 1024;
/** Everything one app returns on stdout (the whole JSON). */
export const APP_PROMPT_HOOK_MAX_APP_BYTES = 64 * 1024;
/** All the apps' blocks in one turn; above it the app with the highest `order` is dropped first. */
export const APP_PROMPT_HOOK_MAX_TURN_BYTES = 96 * 1024;
export const APP_PROMPT_HOOK_MAX_BLOCKS = 16;
/** `toolAfter`: observes a finished tool call; the answer is ignored, so the limits only protect the machine. */
export const APP_TOOL_AFTER_HOOK_DEFAULT_TIMEOUT_MS = 2_000;
export const APP_TOOL_AFTER_HOOK_MAX_TIMEOUT_MS = 10_000;
/** The tool's output text the hook is told; above it the text is cut and `output.truncated` says so. */
export const APP_TOOL_AFTER_MAX_OUTPUT_BYTES = 64 * 1024;
/** The tool's input the hook is told; above it the input is replaced by a marker with its size. */
export const APP_TOOL_AFTER_MAX_INPUT_BYTES = 64 * 1024;
/** Runs of one app's `toolAfter` hook that may be going at once; the next call is dropped and traced. */
export const APP_TOOL_AFTER_MAX_IN_FLIGHT = 4;
export const APP_TOOL_AFTER_MAX_TOOL_PATTERNS = 32;
export const APP_TOOL_AFTER_MAX_PATTERN_LENGTH = 128;
export const APP_PROMPT_HOOK_BLOCK_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** How much of a failing hook's stderr the trace keeps. */
export const APP_HOOK_STDERR_TAIL_BYTES = 2 * 1024;
/**
 * A script hook runs in a fresh sandbox process (QuickJS on WebAssembly). The interpreter's own clock starts once the
 * process is up, so the host allows this much extra for the start: the turn waits at most `timeoutMs` plus this.
 */
export const APP_HOOK_SCRIPT_STARTUP_MS = 1_500;

/** How the hook's operation runs: `cli` is the app's own command, `script` is the QuickJS sandbox (store apps). */
export type AppHookOperationInterface = "cli" | "script";

export const APP_HOOK_TOOL_BEFORE_REQUEST_SCHEMA = "ravi.app.hook.tool-before.request/v1";
export const APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA = "ravi.app.hook.tool-before.response/v1";
export const APP_TOOL_BEFORE_HOOK_DEFAULT_TIMEOUT_MS = 500;
export const APP_TOOL_BEFORE_HOOK_MAX_TIMEOUT_MS = 2_000;
/**
 * The whole chain's time for one call, whatever the number of apps: two apps at their maximum. An app that would run
 * past it gets only what is left; one that finds nothing left is skipped like a failing hook.
 */
export const APP_TOOL_BEFORE_CHAIN_MAX_MS = 4_000;
/** Everything one app returns on stdout for one tool call (a modified input included). */
export const APP_TOOL_BEFORE_HOOK_MAX_APP_BYTES = 1024 * 1024;
/** `block` and `respond` text the model reads; longer answers are refused whole, never cut. */
export const APP_TOOL_BEFORE_HOOK_MAX_TEXT_BYTES = 64 * 1024;
/** A `match.tools` entry: a canonical tool name, `*`, or a prefix ending in `*` (`mcp__ravi__*`). */
export const APP_TOOL_MATCH_PATTERN = /^(\*|[A-Za-z0-9_.:-]+\*?)$/;

export interface AppToolBeforeHookDeclaration {
  readonly operation: string;
  readonly timeoutMs: number;
  readonly order: number;
  /** Canonical tool names (or `prefix*`) the app wants to see; null = every tool. */
  readonly tools: readonly string[] | null;
}

export type AppToolBeforeDecision =
  | { readonly decision: "continue" }
  | { readonly decision: "modify"; readonly input: Record<string, unknown> }
  | { readonly decision: "block"; readonly reason: string }
  | { readonly decision: "respond"; readonly result: string };

export type AppToolBeforeHookOutcome =
  | { readonly ok: true; readonly decision: AppToolBeforeDecision; readonly ms: number }
  | Extract<AppPromptHookOutcome, { ok: false }>;

/** One tool call the hook is told about (stdin): the turn's context plus the tool and the chain so far. */
export interface AppToolBeforeHookRequest {
  readonly schema: typeof APP_HOOK_TOOL_BEFORE_REQUEST_SCHEMA;
  readonly requestId: string;
  readonly app: { readonly id: string; readonly version: string | null };
  readonly agent: { readonly id: string };
  readonly session: { readonly name: string; readonly key: string | null };
  readonly tool: {
    readonly callId: string | null;
    /** The name the provider used (`exec_command`, `bash`, `Bash`, `mcp__ravi__…`). */
    readonly name: string;
    /** The canonical name `match.tools` is matched against (`Bash` for every shell). */
    readonly canonical: string;
    readonly input: Record<string, unknown>;
  };
  readonly chain: { readonly position: number; readonly modifiedBy: readonly string[] };
}

export interface AppPromptHookDeclaration {
  /** An operation of the same manifest, `interface: "cli"` or `"script"`. Reserved: it never runs as `ravi <app> <op>`. */
  readonly operation: string;
  readonly interface: AppHookOperationInterface;
  /** The script file of the package, for `interface: "script"`. */
  readonly script: string | null;
  readonly timeoutMs: number;
  readonly order: number;
  /**
   * Whether the hook gets a context key to call Ravi live (PR 6): a child of this turn's authority cut to the app's
   * `context.allow`, revoked when the hook ends. Off unless the manifest says `"context": true`.
   */
  readonly context: boolean;
}

/** Why a hook runs for an agent: switched on by the operator, or the store app is exposed to that agent. */
export type AppHookActivation = "hooks-on" | "exposure";

export type AppHookFailureCode =
  | "APP_HOOK_TIMEOUT"
  | "APP_HOOK_FAILED"
  | "APP_HOOK_OUTPUT_INVALID"
  | "APP_HOOK_OUTPUT_TOO_LARGE"
  | "APP_HOOK_SPAWN_FAILED"
  /** The manifest or the hook's command changed after the hook was switched on: it waits for a new approval. */
  | "APP_HOOK_MANIFEST_CHANGED"
  /** The hook did not run on this turn (loop guard); recorded in the trace, never shown to the model. */
  | "APP_HOOK_SKIPPED"
  /** `toolAfter`: too many runs of this app were still going; this call was not handed over. */
  | "APP_HOOK_DROPPED";

export interface AppPromptHookBlock {
  readonly name: string;
  readonly text: string;
}

/** `turn` is the default and means no cache; the other scopes say who may reuse a cached answer. */
export const APP_PROMPT_HOOK_CACHE_SCOPES = ["turn", "session", "chat", "actor", "agent"] as const;
export type AppPromptHookCacheScope = (typeof APP_PROMPT_HOOK_CACHE_SCOPES)[number];
export const APP_PROMPT_HOOK_MAX_CACHE_TTL_SEC = 3_600;

/** What the app asked for in `cache` of its answer (spec apps/hooks, "Cache e custo de token"). */
export interface AppPromptHookCache {
  readonly ttlSec: number;
  readonly scope: AppPromptHookCacheScope;
}

export type AppPromptHookOutcome =
  | {
      readonly ok: true;
      readonly blocks: readonly AppPromptHookBlock[];
      readonly ms: number;
      /** The cache the app asked for; absent when it asked for none. */
      readonly cache?: AppPromptHookCache;
      /** `hit` when the blocks came from the core's cache and the app was not called. */
      readonly cacheState?: "hit" | "miss";
    }
  | {
      readonly ok: false;
      readonly code: AppHookFailureCode;
      /** The cause, said so the agent and the operator can act on it (spec quality/error-contract). */
      readonly cause: string;
      /** The short reason the model reads in the unavailable line. */
      readonly reason: string;
      readonly ms: number;
      readonly exitCode?: number | null;
      readonly stderrTail?: string;
    };

/** The turn the hook is told about (stdin), see the spec for every field. */
export interface AppPromptHookRequest {
  readonly schema: typeof APP_HOOK_PROMPT_REQUEST_SCHEMA;
  readonly requestId: string;
  readonly app: { readonly id: string; readonly version: string | null };
  readonly turn: { readonly kind: AppHookTurnKind; readonly text: string; readonly at: string };
  readonly agent: { readonly id: string };
  readonly session: { readonly name: string; readonly key: string | null };
  readonly chat: {
    readonly id: string | null;
    readonly canonicalId: string | null;
    readonly kind: "dm" | "group" | null;
    /** Opaque: repeated as the channel reported it; the core decides nothing by it. */
    readonly channel: string | null;
    readonly threadId: string | null;
  } | null;
  readonly actor: {
    readonly type: "contact" | "agent" | "automation" | "system" | "unknown";
    readonly contactId: string | null;
    readonly agentId: string | null;
    readonly displayName: string | null;
    readonly operator: boolean;
  };
}

export type AppHookTurnKind =
  | "chat"
  | "relay"
  | "cron"
  | "trigger"
  | "task"
  | "observer"
  | "followup"
  | "heartbeat"
  | "cli"
  | "decision";

/**
 * Set to "1" in every hook child (and never inherited from the daemon): a `ravi` command run from inside a hook fails
 * closed with APP_HOOK_NO_RAVI_ACCESS instead of falling back to the operator's default credential or terminal path.
 * The context key for hooks is a later version (design PR 6).
 */
export const APP_HOOK_PROCESS_ENV = "RAVI_APP_HOOK";

export interface AppToolAfterHookDeclaration {
  /** An operation of the same manifest, `interface: "cli"`. Reserved: it never runs as `ravi <app> <op>`. */
  readonly operation: string;
  readonly timeoutMs: number;
  /** Tool names the app wants to see (`match.tools`): canonical names, or a prefix ending in `*`. Empty = every tool. */
  readonly tools: readonly string[];
}

/** What a `toolAfter` run came to. The answer is ignored, so success carries only the time. */
export type AppToolAfterHookOutcome =
  | { readonly ok: true; readonly ms: number }
  | {
      readonly ok: false;
      readonly code: AppHookFailureCode;
      readonly cause: string;
      readonly ms: number;
      readonly exitCode?: number | null;
      readonly stderrTail?: string;
    };

/** The finished tool call the `toolAfter` hook is told about (stdin). */
export interface AppToolAfterHookRequest {
  readonly schema: typeof APP_TOOL_AFTER_REQUEST_SCHEMA;
  readonly requestId: string;
  readonly app: { readonly id: string; readonly version: string | null };
  readonly turn: { readonly kind: AppHookTurnKind; readonly at: string };
  readonly agent: { readonly id: string };
  readonly session: { readonly name: string; readonly key: string | null };
  readonly chat: AppPromptHookRequest["chat"];
  readonly actor: {
    readonly type: AppPromptHookRequest["actor"]["type"];
    readonly contactId: string | null;
    readonly agentId: string | null;
  };
  readonly tool: {
    readonly callId: string;
    readonly name: string;
    /** The name the core resolves (`Bash` for the pi `bash` and the codex `exec_command`). */
    readonly canonical: string;
    /** The input the tool ran with, or `{ "truncated": true, "bytes": N }` when it passed the limit. */
    readonly input: unknown;
    readonly output: { readonly text: string; readonly truncated: boolean; readonly bytes: number };
    readonly isError: boolean;
    readonly durationMs: number | null;
    /** Apps that changed or answered this call before it ran (`toolBefore`, a later PR). Empty until then. */
    readonly interceptedBy: readonly string[];
  };
}
