// The Console operation registry: what an agent may do in the Console, as one
// person, through which surface. It is the first slice of the action registry
// (`.ravi/specs/console/action-registry`) and feeds the Page chat agent and
// the Console mode of mcp.ravi.so. See `.ravi/specs/console/operations/SPEC.md`.

import type { MemberRole } from "@/server/console/authorization/roles";
import type { JsonSchemaObject } from "@/server/console/pages/connectors/catalog";

export type OperationClass = "read" | "write" | "destructive";

/**
 * Where the call comes from: the agent inside a Page chat, or an MCP client signed in as the person. `mcp_skills` is the
 * Library skills an MCP client receives through the skills extension (`library-skills.ts`): an operation of that surface is
 * never a tool, so it is never in `tools/list` and `tools/call` never reaches it.
 */
export type OperationSurface = "page_chat" | "mcp" | "mcp_skills";

/** The site a Page chat conversation happens on. */
export type OperationSite = {
  id: string;
  organizationId: string;
  projectId: string;
  defaultHostname: string;
  defaultVisibility: "public" | "private" | "protected_link" | "password";
  activeReleaseId: string | null;
};

/**
 * The person an operation runs as. Every operation runs with this person's own
 * rights (project access, Bases view grants, marked pages); the agent never
 * has rights of its own.
 */
export type OperationActor = {
  kind: "member" | "guest";
  organizationId: string;
  userId: string;
  email: string | null;
  /** The member's organization role, loaded with its actions; null for a guest. */
  orgRole: MemberRole | null;
  surface: OperationSurface;
  requestId: string;
  /** Page chat only: the site of the conversation. */
  site: OperationSite | null;
  /** Page chat only: the `pages_sessions.id` (never the token) the person wrote with. */
  pagesSessionId: string | null;
  /** Page chat only: the room of the conversation, where a cloud run started there delivers its result. */
  roomId?: string | null;
  /**
   * A cloud agent run token: the only project this call may read or change.
   * Every operation refuses anything that resolves to another project.
   */
  boundProjectId?: string | null;
};

export type OperationDefinition = {
  id: string;
  title: string;
  description: string;
  /**
   * The description MCP clients read, when the one the operation shares with the Page chat agent speaks of the Page chat
   * (a catalog operation's "shared with this Pages site"). Like every MCP description it starts with the action and the
   * object and names the nouns people search tools by (`src/server/mcp/tool-descriptions.test.ts`). Defaults to
   * `description`.
   */
  mcpDescription?: string;
  class: OperationClass;
  /** Writes always wait for the person's click (Page chat) or an explicit confirm call (MCP). */
  needsConfirmation: boolean;
  surfaces: readonly OperationSurface[];
  /** Guests (people outside the org given a page) may call it. */
  guests: boolean;
  /**
   * JSON Schema of the input as the agent sees it on `surface`. `filesExtension` (MCP only) asks for the variant an operation
   * with `mcpFiles` lists to a 2026-07-28 client that declared file uploads; every other operation ignores it.
   */
  inputSchema: (surface: OperationSurface, options?: OperationSchemaOptions) => JsonSchemaObject;
  /** Checks a write's input before a confirmation is offered; throws a ZodError or ConsoleApiError. */
  validateInput?: (input: Record<string, unknown>) => void;
  /**
   * MCP previews only, after `validateInput`: prepares what the confirmed call
   * needs (an upload session to fill, say) and returns the input that call
   * runs with, signed into the confirmation token, plus the card's lines.
   * Returns null to keep the plain preview. `tokenId` becomes the run's
   * `idempotencySeed`.
   */
  prepareConfirmation?: (call: OperationPrepareCall) => Promise<OperationPrepared | null>;
  /**
   * MCP only, read by the Console mode for a 2026-07-28 request from a person's bridge that declared URL elicitation: a check
   * that runs after `validateInput` and before the confirmation, and names a Console page where the person can fix what the
   * call is missing (an organization secret). Null when nothing is missing. Throws (a ConsoleApiError) when the call cannot go on
   * and this person cannot fix it there. Every other call never consults it.
   */
  preflight?: (actor: OperationActor, input: Record<string, unknown>) => Promise<OperationPreflightNeed | null>;
  /**
   * MCP only, read by the Console mode for a 2026-07-28 request from a person's bridge that declared the tasks extension: the
   * confirmed call answers with a task the client polls instead of its result. `cloud_run`: the call runs at once and the task
   * follows the run its output names, read through `ravi.cloud_agents.runs.get` on each poll. `background`: the call runs after
   * the answer, under a lease, and the task holds its result. Every other call never consults it. On an operation with
   * `mcpFiles`, `background` applies only to the call that runs after the upload; its other calls answer as without tasks.
   */
  mcpTask?: OperationMcpTaskKind;
  /**
   * MCP only, read by the Console mode for a 2026-07-28 request from a person's bridge that declared file uploads (the files
   * extension, `io.modelcontextprotocol/files`): the operation takes the extension's file inputs, and its client uploads their
   * bytes out of band after the person confirmed. Every other call never consults it.
   */
  mcpFiles?: OperationMcpFiles;
};

export type OperationSchemaOptions = { filesExtension?: boolean };

/**
 * How an operation takes files through the files extension. The Console mode runs the flow: the confirmation of the arguments
 * as sent, then `openUpload` (`upload_required`), then the retry that runs the input `openUpload` returned
 * (`console/mcp-bridges`, "Files").
 */
export type OperationMcpFiles = {
  /** How the arguments carry files: none, the extension's file inputs, or the operation's own shape (which these clients never use). */
  filesIn: (input: Record<string, unknown>) => "none" | "file_inputs" | "own";
  /** Whether a file input asks to send its bytes out of band (no `data`, a size above zero). */
  needsUpload: (input: Record<string, unknown>) => boolean;
  /** The operation's own input for arguments with file inputs; throws `payload_invalid` (inline data, paths that do not align). */
  toOperationInput: (input: Record<string, unknown>) => Record<string, unknown>;
  /** The checks that need no bytes (role, project, a cloud run's project), run before the person is asked. */
  precheck: (actor: OperationActor, input: Record<string, unknown>) => Promise<void>;
  /**
   * After the person confirmed: stages the files of `input` (the arguments with file inputs) in an upload session keyed by
   * `seed` (the id of the token the retry sends back, which expires at `expiresAtMs`) that expires at `sessionExpiresAtMs`,
   * later than the token, and returns the input the retry runs plus one target per file.
   */
  openUpload: (call: {
    actor: OperationActor;
    input: Record<string, unknown>;
    seed: string;
    expiresAtMs: number;
    sessionExpiresAtMs: number;
  }) => Promise<{ input: Record<string, unknown>; uploads: OperationUploadTarget[] }>;
};

/** Where a client sends one file's bytes (the files extension's `UploadTarget`, PUT form only). Never shown to the model. */
export type OperationUploadTarget = {
  fileId: string;
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  credentials: "omit";
  expiresAt: string;
};

/** How a confirmed MCP call becomes a task (`console/mcp-bridges`, "Tasks"). */
export type OperationMcpTaskKind = "cloud_run" | "background";

/**
 * What a preflight found missing. `message` is shown to the person with the link; `path` is an app path inside the
 * organization (`/p/<projectId>/cloud/secrets`), which the Console mode turns into a link on its own origin. `refusal` is the
 * error payload (status 409) answered when the person came back and it is still missing. None of them carries a secret.
 */
export type OperationPreflightNeed = {
  message: string;
  path: string;
  refusal: { error: string; reason: string };
};

export type OperationPrepareCall = {
  actor: OperationActor;
  input: Record<string, unknown>;
  tokenId: string;
  expiresAtMs: number;
};

export type OperationPrepared = {
  input: Record<string, unknown>;
  changes: OperationChangeLine[];
  /**
   * What the caller (the model) must do itself before anyone confirms, such as the upload link of a files-mode
   * `ravi.pages.ship`: the files are uploaded first, then the call is confirmed. Shown after `changes` in a token preview and
   * never in a form a client shows the person, so a client that declared `elicitation.form` gets the preview and its token
   * first, and the token it sends back opens the form (`console/mcp-bridges`, route 2).
   */
  callerSteps?: OperationChangeLine[];
};

/**
 * How a confirmed MCP write was confirmed, recorded on its audit event: the route (`token` for a preview and a resent
 * `confirmationToken`, `elicitation` for a form the client showed), the token's `jti` and the OAuth client row. Never the token.
 */
export type OperationConfirmationAudit = {
  via: "token" | "elicitation";
  jti: string;
  oauthClientId: string | null;
};

export type OperationRunResult = {
  id: string;
  class: OperationClass;
  output: unknown;
};

/** One line of what a write will change, shown on the confirmation card. */
export type OperationChangeLine = { label: string; value: string };

/** One call of an operation handler, after the registry's checks. */
export type OperationCall = {
  actor: OperationActor;
  input: Record<string, unknown>;
  /** The confirmation seed of a write (a confirmation token id, an approval id). */
  idempotencySeed?: string;
};

/**
 * An operation that runs its own service instead of the Pages connectors
 * catalog. Areas group them in their own module (`bases-admin.ts`,
 * `cloud-agents.ts`, ...) and the registry lists and dispatches them.
 */
export type OperationHandler = {
  definition: OperationDefinition;
  /**
   * A cloud run token (a project-bound actor) may call it: `run` resolves
   * every project through `resolveOperationProject` or `keepInBoundProject`,
   * so nothing outside the run's project is read or changed.
   */
  projectBound: boolean;
  run: (call: OperationCall) => Promise<unknown>;
  /** The confirmation card's lines for a write, from the validated input. */
  describeChange?: (input: Record<string, unknown>) => OperationChangeLine[];
};
