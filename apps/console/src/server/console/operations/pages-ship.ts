// `ravi.pages.ship`: publish one HTML page on a route of the project's default
// Pages host, as the person, the way `ravi pages ship` does: the default host
// (created when the project has none), the page kit (theme, widgets, runtime),
// an upload session, a server-side PUT of `index.html`, then finalize with the
// route. MCP only, and always behind the surface's confirmation step.
// Files mode publishes a whole build instead: the preview opens an upload
// session for the listed files and hands out an upload link, the agent PUTs
// the bytes itself, and the confirmed call publishes what was uploaded.
// A 2026-07-28 client that declared file uploads (the files extension) lists
// the files as file inputs instead and never sees a link: the person confirms,
// the confirmed call opens the upload session and answers one upload target
// per file, and the retry publishes what arrived (`mcpFiles` of the registry).
// See `.ravi/specs/console/operations/SPEC.md` and
// `.ravi/specs/console/mcp-bridges/SPEC.md` (Files).

import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { CliApiError } from "@/server/cli/errors";
import { ConsoleApiError } from "@/server/console/api-error";
import { createPageSite } from "@/server/console/pages";
import type { JsonSchemaObject } from "@/server/console/pages/connectors/catalog";
import { runPageKitAs } from "@/server/console/pages/kit/service";
import { validateManifestFilePath, validateRoutePath } from "@/server/console/pages/policy";
import { projectOwnedPagesSlug } from "@/server/console/pages/project-owned";
import {
  assertPageUploadManifest,
  createPageObjectStorageFromEnv,
  createPageUploadSession,
  finalizePageUploadSession,
  pagePublishRepositoryForDb,
  pageUploadMaxFileBytes,
  type PageObjectStorage,
  type PagePublishContext,
  type PagePublishResult,
} from "@/server/console/pages/publish";
import { signUploadLinkToken, uploadLinkKeysFromEnv, uploadLinkUrl } from "@/server/console/pages/mcp-upload-link";
import { findAccessibleProjectRecord, type ProjectAccessWorkspace } from "@/server/console/project-access";
import { db, schema } from "@/server/db";

import type { BasesCaller } from "@/server/console/bases/context";
import type {
  OperationActor,
  OperationChangeLine,
  OperationPrepared,
  OperationSchemaOptions,
  OperationSurface,
  OperationUploadTarget,
} from "./types";
import { roleAllows } from "@/server/console/authorization";
import { noRole } from "@/server/console/authorization";
import type { MemberRole } from "@/server/console/authorization";

export const PAGES_SHIP_OPERATION_ID = "ravi.pages.ship";

/** Largest page an agent may send; the Worker's internal body cap is 256 KiB. */
export const PAGES_SHIP_MAX_HTML_CHARS = 200_000;


/** Runtime text defaults to pt-BR, so a `body` page the kit gave no language gets this one. */
const SHIP_BODY_FALLBACK_LANG = "pt-BR";
const ENTRYPOINT = "index.html";
const RAVI_BASES_USE_PREFIX = "ravi.bases.";
/** Files one files-mode ship lists; the upload session's own default cap. */
const SHIP_MAX_FILES = 1_000;
/** File inputs one call of the files extension lists: the per-call limit the design sets. */
export const SHIP_MAX_FILE_INPUTS = 10;
/** The FileInput `mimeType` a client sends for a type it does not know; the Pages content type then comes from the path. */
const UNKNOWN_MIME_TYPE = "application/octet-stream";

const VISIBILITIES = ["private", "protected_link", "public"] as const;
type ShipVisibility = (typeof VISIBILITIES)[number];

const shipFileSchema = z
  .object({
    path: z.string().trim().min(1).max(1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, "sha256 is 64 lowercase hex characters."),
    sizeBytes: z.number().int().min(0),
    contentType: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const pagesShipInputSchema = z
  .object({
    project: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(200),
    body: z.string().min(1).max(PAGES_SHIP_MAX_HTML_CHARS).optional(),
    html: z.string().min(1).max(PAGES_SHIP_MAX_HTML_CHARS).optional(),
    // Clients with a tool list cached from before files mode (and some that
    // stringify nested arguments) send the list as JSON text.
    files: z.preprocess(parseJsonText, z.array(shipFileSchema).min(1).max(SHIP_MAX_FILES)).optional(),
    entrypoint: z.string().trim().min(1).max(1024).optional(),
    route: z.string().trim().min(1).max(1024).optional(),
    visibility: z.enum(VISIBILITIES).optional(),
    theme: z.string().trim().min(1).max(401).optional(),
  })
  .strict()
  .refine((input) => [input.body, input.html, input.files].filter((value) => value !== undefined).length === 1, {
    message: "Send exactly one of body (an HTML fragment), html (a full document) or files (a build to upload).",
    path: ["body"],
  })
  .refine((input) => input.files !== undefined || input.entrypoint === undefined, {
    message: "entrypoint goes with files.",
    path: ["entrypoint"],
  })
  .refine((input) => input.files === undefined || input.theme === undefined, {
    message: "Files are published as uploaded: no theme or page kit. Leave theme out.",
    path: ["theme"],
  })
  .refine((input) => !input.files || input.files.some((file) => file.path === (input.entrypoint ?? ENTRYPOINT)), {
    message: "files must include the entrypoint (index.html unless entrypoint says otherwise).",
    path: ["files"],
  });

/** What a files-mode preview signs into its confirmation token: the upload session is found by the token id. */
const stagedShipInputSchema = z
  .object({
    project: z.string().min(1),
    title: z.string().min(1).max(200),
    route: z.string().min(1).max(1024),
    visibility: z.enum(VISIBILITIES),
    staged: z.literal(true),
    /** Staged by the files extension (an upload target per file), not by an upload link: only the failure text differs. */
    upload: z.literal("files_extension").optional(),
  })
  .strict();

export type PagesShipInput = z.infer<typeof pagesShipInputSchema>;

/**
 * The input schema of `ravi_pages_ship`. With `filesExtension` (a 2026-07-28 client that declared file uploads) `files` is a
 * list of the extension's file inputs, marked with `x-mcp-file` on the array items (never on the schema root), and `paths`
 * gives each file's path in the site at the same index; every other client gets the manifest form with sha256 and size.
 */
export function pagesShipJsonSchema(_surface: OperationSurface, options: OperationSchemaOptions = {}): JsonSchemaObject {
  const schema = pagesShipManifestJsonSchema();
  if (!options.filesExtension) return schema;
  const { files: _manifestFiles, ...rest } = schema.properties as Record<string, unknown>;
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    properties[key] = value;
    // Keeps today's order of the properties, with `paths` right after `files`.
    if (key === "html") Object.assign(properties, filesExtensionProperties());
  }
  return { ...schema, properties };
}

function filesExtensionProperties(): Record<string, unknown> {
  return {
    files: {
      type: "array",
      minItems: 1,
      maxItems: SHIP_MAX_FILE_INPUTS,
      description:
        "A whole build to publish as uploaded (no theme or page kit), instead of body or html: one file per item, and its path inside the site at the same index of paths. Your client uploads the bytes after the person confirms, so they never go through the tool call.",
      items: {
        type: "object",
        "x-mcp-file": { maxSize: pageUploadMaxFileBytes() },
        required: ["id", "mimeType", "size", "digest"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128 },
          mimeType: { type: "string", minLength: 1, maxLength: 200 },
          size: { type: "integer", minimum: 0 },
          name: { type: "string" },
          digest: {
            type: "object",
            required: ["algorithm", "value"],
            properties: {
              algorithm: { type: "string", const: "sha-256" },
              value: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
            },
          },
          data: { type: "string" },
        },
      },
    },
    paths: {
      type: "array",
      minItems: 1,
      maxItems: SHIP_MAX_FILE_INPUTS,
      description: "The path inside the site of each file, at the same index as files (index.html, assets/app.js).",
      items: { type: "string", minLength: 1, maxLength: 1024 },
    },
  };
}

function pagesShipManifestJsonSchema(): JsonSchemaObject {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      project: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        description: "Project slug or id the page is published in. Use ravi.projects.list to find one.",
      },
      title: { type: "string", minLength: 1, maxLength: 200, description: "Page title. It does not create a host." },
      body: {
        type: "string",
        minLength: 1,
        maxLength: PAGES_SHIP_MAX_HTML_CHARS,
        description: "An HTML body fragment, wrapped in a simple HTML5 document with the title. Send this or html, not both.",
      },
      html: {
        type: "string",
        minLength: 1,
        maxLength: PAGES_SHIP_MAX_HTML_CHARS,
        description: "A full HTML document, published as is (after the page kit). Send this or body, not both.",
      },
      files: {
        type: "array",
        minItems: 1,
        maxItems: SHIP_MAX_FILES,
        description:
          "A whole build to publish as uploaded (no theme or page kit), instead of body or html. List every file with its sha256 and size; the preview returns an upload link: GET it for one PUT URL and the headers per file, PUT each file's bytes there (curl -T), or to its relayUrl on the Console when the storage host is out of reach, then confirm. Use this for large pages and multi-file sites, so the bytes never go through the tool call.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["path", "sha256", "sizeBytes"],
          properties: {
            path: { type: "string", minLength: 1, maxLength: 1024, description: "Path inside the site, such as index.html or assets/app.js." },
            sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "sha256 of the file's bytes, lowercase hex." },
            sizeBytes: { type: "integer", minimum: 0 },
            contentType: { type: "string", minLength: 1, maxLength: 200, description: "Defaults from the extension." },
          },
        },
      },
      entrypoint: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        description: "With files: the file the route serves. Defaults to index.html.",
      },
      route: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        description: "Route on the project's default host, such as /relatorio. Defaults to / (the project home). Publishing replaces what that route shows; list routes with ravi.pages.published.list first.",
      },
      visibility: {
        type: "string",
        enum: [...VISIBILITIES],
        description: "Who can open the route. Defaults to private (signed-in members). Use public only when the person asked for it.",
      },
      theme: {
        type: "string",
        minLength: 1,
        maxLength: 401,
        description: "A Library theme ref, or none. Defaults to the project theme, else the organization theme.",
      },
    },
    required: ["project", "title"],
  };
}

/** The confirmation card's lines: the project, title, route, visibility and the start of the page. */
export function describePagesShip(raw: Record<string, unknown>): OperationChangeLine[] {
  const lines: OperationChangeLine[] = [{ label: "ação", value: "publicar uma página no Ravi Pages" }];
  if (typeof raw.project === "string") lines.push({ label: "projeto", value: raw.project });
  if (typeof raw.title === "string") lines.push({ label: "título", value: preview(raw.title) });
  const route = typeof raw.route === "string" && raw.route.trim() ? raw.route.trim() : "/";
  lines.push({ label: "rota", value: `${route} (substitui o que essa rota mostra hoje)` });
  lines.push({ label: "visibilidade", value: visibilityLabel(typeof raw.visibility === "string" ? raw.visibility : "private") });
  const content = typeof raw.body === "string" ? raw.body : typeof raw.html === "string" ? raw.html : null;
  if (content) lines.push({ label: "conteúdo", value: preview(content) });
  const files = parseJsonText(raw.files);
  if (Array.isArray(files)) {
    const sizes = files.map((file) => (file && typeof file === "object" ? Number((file as Record<string, unknown>).sizeBytes) : 0));
    const total = sizes.reduce((sum, size) => sum + (Number.isFinite(size) ? size : 0), 0);
    const entrypoint = typeof raw.entrypoint === "string" && raw.entrypoint.trim() ? raw.entrypoint.trim() : ENTRYPOINT;
    lines.push({
      label: "arquivos",
      value: `${files.length} ${files.length === 1 ? "arquivo" : "arquivos"}, ${formatBytes(total)}, entrada ${entrypoint}, publicados como enviados (sem tema)`,
    });
  }
  return lines;
}

export type PagesShipDeps = {
  findProject?: typeof findAccessibleProjectRecord;
  findDefaultSite?: (projectId: string) => Promise<ShipSite | null>;
  createDefaultSite?: (input: {
    actor: OperationActor;
    project: { id: string; slug: string };
    visibility: ShipVisibility;
  }) => Promise<ShipSite>;
  runKit?: typeof runPageKitAs;
  /** The registry's `basesCallerForActor`, passed in so this module never imports the registry. */
  basesCaller: (actor: OperationActor) => BasesCaller;
  findUploadSessionId?: (input: {
    context: PagePublishContext;
    projectId: string;
    idempotencyKey: string;
  }) => Promise<{ id: string; status: string; fileManifestJson?: unknown } | null>;
  /** Files mode: the upload link of a preview's upload session. Defaults to a Console link signed with the MCP keys. */
  uploadLink?: (input: { uploadSessionId: string; organizationId: string; userId: string; expiresAtMs: number }) => string;
  createUploadSession?: typeof createPageUploadSession;
  finalize?: typeof finalizePageUploadSession;
  storage?: PageObjectStorage;
  fetch?: typeof fetch;
  now?: () => number;
  /**
   * Called right before a staged publish creates the default host (when the project has none) and finalizes (the registry's
   * `beforeCommit`): throws to change nothing, as a task cancelled meanwhile does.
   */
  beforeCommit?: () => Promise<void>;
};

type ShipSite = { id: string; slug: string; defaultHostname: string; defaultVisibility: string };

export type PagesShipOutput = {
  url: string | null;
  route: string;
  visibility: string;
  title: string;
  host: string;
  siteSlug: string;
  artifactId: string;
  releaseId: string | null;
  createdHost: boolean;
  uses?: string[];
  warnings?: string[];
};

/**
 * Publishes the page as `actor`. Called only by the registry after the
 * person confirmed; `seed` (the confirmation token id) keys the publish, so
 * the same confirmation never publishes twice (MCP also spends the token
 * before the run).
 */
export async function runPagesShip(
  actor: OperationActor,
  raw: Record<string, unknown>,
  seed: string | undefined,
  deps: PagesShipDeps,
): Promise<PagesShipOutput> {
  const orgRole = shipRole(actor);
  if (raw.staged === true) return runStagedPagesShip(actor, stagedShipInputSchema.parse(raw), seed, deps);
  const parsed = pagesShipInputSchema.parse(raw);
  if (parsed.files) throw invalid("files", "Files are published in two steps: call without confirmationToken for the upload link first.");
  const route = shipRoute(parsed.route);
  const visibility = shipVisibility(actor, parsed.visibility);
  const project = await shipProject(actor, orgRole, parsed.project, deps);
  const { site, createdHost } = await shipSite(actor, project, visibility, deps);

  const document = parsed.body !== undefined ? wrapHtml5Document(parsed.title, parsed.body) : parsed.html!;
  let kit;
  try {
    kit = await (deps.runKit ?? runPageKitAs)({
      context: {
        user: { id: actor.userId },
        organization: { id: actor.organizationId },
        membership: { role: orgRole },
        bases: deps.basesCaller(actor),
      },
      body: {
        project: project.id,
        site: site.slug,
        route: route.path,
        visibility,
        theme: parsed.theme ?? null,
        files: [{ path: ENTRYPOINT, html: document }],
      },
    });
  } catch (error) {
    throw kitError(error);
  }
  const kitErrors = kit.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (kitErrors.length > 0) {
    throw invalid(
      parsed.body !== undefined ? "body" : "html",
      kitErrors
        .slice(0, 5)
        .map((diagnostic) => diagnostic.message)
        .join(" "),
    );
  }
  const kitFile = kit.files.find((file) => file.path === ENTRYPOINT);
  let html = kitFile?.changed && typeof kitFile.html === "string" ? kitFile.html : document;
  // Only the wrapper this operation wrote gets the fallback language; a full document keeps its own.
  if (parsed.body !== undefined) html = withHtmlLang(html, SHIP_BODY_FALLBACK_LANG);

  const uses = [...new Set(kit.uses)].sort();
  // A public route never gets the Pages session that ravi.bases.* connectors need.
  const basesUses = uses.filter((use) => use.startsWith(RAVI_BASES_USE_PREFIX));
  if (visibility === "public" && basesUses.length > 0) {
    throw invalid(
      "visibility",
      `A public route cannot show live Bases data (${basesUses.join(", ")}). Keep it private for members, or publish a snapshot without <ravi-view> tags for outsiders.`,
    );
  }

  const context = publishContext(actor, orgRole);
  const storage = deps.storage ?? createPageObjectStorageFromEnv();
  const bytes = Buffer.from(html, "utf8");
  const packageManifest = {
    entrypoint: ENTRYPOINT,
    files: [{ path: ENTRYPOINT, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength, contentType: "text/html; charset=utf-8" }],
    ...(uses.length > 0 ? { uses } : {}),
  };
  const idempotencyKey = seed ? shipIdempotencyKey(actor, seed) : null;
  const finalizeInput = (uploadSessionId: string) => ({
    uploadSessionId,
    idempotencyKey,
    packageManifest,
    artifact: { name: parsed.title },
    publish: {
      siteRef: site.id,
      activate: true,
      replaceRelease: false,
      reason: "ravi.pages.ship (MCP)",
      visibility,
      route: { path: route.path, visibility },
      ...(uses.length > 0 ? { uses } : {}),
      ...(kit.presentation ? { presentation: kit.presentation } : {}),
    },
    source: { tool: "mcp ravi.pages.ship" },
  });
  const finalize = deps.finalize ?? finalizePageUploadSession;

  let result: PagePublishResult;
  try {
    // A replayed confirmation finds its own finished upload and returns that publish.
    const previous = idempotencyKey
      ? await (deps.findUploadSessionId ?? findUploadSessionId)({ context, projectId: project.id, idempotencyKey })
      : null;
    if (previous?.status === "finalized") {
      result = await finalize({ context, input: finalizeInput(previous.id), requestId: actor.requestId, storage });
    } else {
      const session = await (deps.createUploadSession ?? createPageUploadSession)({
        context,
        input: { projectRef: project.id, siteRef: site.id, idempotencyKey, packageManifest },
        requestId: actor.requestId,
        storage,
      });
      const fetchImpl = deps.fetch ?? fetch;
      for (const file of uploadPolicyFiles(session.uploadPolicy)) {
        // The metadata-only driver (local development) keeps no bytes.
        if (file.method !== "PUT" || !file.url) continue;
        const response = await fetchImpl(file.url, { method: "PUT", headers: file.headers, body: bytes });
        if (!response.ok) throw new ConsoleApiError(502, { error: "publish_storage_failed" });
      }
      result = await finalize({
        context,
        input: finalizeInput(session.uploadSession.id),
        requestId: actor.requestId,
        storage,
      });
    }
  } catch (error) {
    throw publishFailure(error);
  }

  return shipOutput({ result, route: route.path, visibility, title: parsed.title, site, createdHost, uses, warnings: kit.warnings });
}

/**
 * Files mode, at the preview: checks the person may publish in the project,
 * opens an upload session for the listed files (keyed by the confirmation
 * token id) and returns the upload link. The confirmed call runs the returned
 * input, which the token carries. Uploads only stage bytes: nothing is
 * published before the person confirms.
 */
export async function preparePagesShipUpload(
  call: { actor: OperationActor; input: Record<string, unknown>; tokenId: string; expiresAtMs: number },
  deps: PagesShipDeps,
): Promise<OperationPrepared | null> {
  if (call.input.files === undefined) return null;
  const { actor } = call;
  const orgRole = shipRole(actor);
  const parsed = pagesShipInputSchema.parse(call.input);
  const files = parsed.files!;
  const route = shipRoute(parsed.route);
  const visibility = shipVisibility(actor, parsed.visibility);
  // Before the session: the confirmed call finalizes the session's stored manifest, which could never accept such a path.
  assertPathsDecodeOnce(parsed.entrypoint ?? ENTRYPOINT, files, "files");
  const project = await shipProject(actor, orgRole, parsed.project, deps);

  const context = publishContext(actor, orgRole);
  let session;
  try {
    session = await (deps.createUploadSession ?? createPageUploadSession)({
      context,
      input: {
        projectRef: project.id,
        idempotencyKey: shipIdempotencyKey(actor, call.tokenId),
        packageManifest: {
          entrypoint: parsed.entrypoint ?? ENTRYPOINT,
          files: files.map((file) => ({
            path: file.path,
            sha256: file.sha256,
            sizeBytes: file.sizeBytes,
            ...(file.contentType ? { contentType: file.contentType } : {}),
          })),
        },
      },
      requestId: actor.requestId,
      storage: deps.storage,
    });
  } catch (error) {
    throw publishFailure(error);
  }
  const link = (deps.uploadLink ?? defaultUploadLink)({
    uploadSessionId: session.uploadSession.id,
    organizationId: actor.organizationId,
    userId: actor.userId,
    expiresAtMs: call.expiresAtMs,
  });
  return {
    input: { project: project.id, title: parsed.title, route: route.path, visibility, staged: true },
    changes: describePagesShip({ ...call.input, project: parsed.project }),
    // The model uploads before the person confirms, so the link is a step for it, never a line of a form shown to the person.
    callerSteps: [
      {
        label: "envio",
        value: `antes de confirmar, GET ${link} devolve um PUT (url e headers) por arquivo; envie cada arquivo com esses headers (curl -T). Sem acesso ao armazenamento, faça PUT dos bytes em ${link}/<path> (relayUrl, até 4 MB por arquivo). Os arquivos só ficam guardados; nada é publicado sem a confirmação.`,
      },
    ],
  };
}

/**
 * How the arguments of a call carry files: none (`body` or `html`), the files extension's file inputs (`files` items with an
 * `id`, or `paths`), or the manifest form (`files` items with `path`, `sha256` and `sizeBytes`).
 */
export function pagesShipFilesIn(input: Record<string, unknown>): "none" | "file_inputs" | "own" {
  if (input.paths !== undefined) return "file_inputs";
  const files = parseJsonText(input.files);
  if (files === undefined) return "none";
  if (Array.isArray(files) && files.some((item) => isRecord(item) && ("id" in item || "digest" in item || "mimeType" in item))) {
    return "file_inputs";
  }
  return "own";
}

/** A file input without `data` and with a size above zero: its bytes would go out of band, which needs the files extension. */
export function pagesShipNeedsUpload(input: Record<string, unknown>): boolean {
  const files = parseJsonText(input.files);
  if (!Array.isArray(files)) return false;
  return files.some((item) => isRecord(item) && item.data === undefined && !(typeof item.size === "number" && item.size === 0));
}

const DIGEST_VALUE = /^[A-Za-z0-9_-]{43}$/;
// A header value: no control characters, so a client sends it as listed.
const MIME_TYPE = /^[^\u0000-\u001f\u007f]{1,200}$/;

/**
 * The manifest form of arguments that list the files as file inputs: `{path: paths[i], sha256: hex of the base64url digest,
 * sizeBytes: size, contentType: mimeType}` (no content type for `application/octet-stream`, so the path decides). Inline
 * `data` is refused (no inline size is advertised: the bytes are uploaded), and so are paths that do not align, a duplicate id
 * and a digest that is not one SHA-256. `files` and `paths` must be real arrays, never JSON text: the Worker matches each
 * upload target to a file input of the arguments as sent, so a list it cannot read would leave a confirmed call with no way
 * to upload. The rest of the arguments is kept as is, for the operation's own validation.
 */
export function pagesShipFromFileInputs(input: Record<string, unknown>): Record<string, unknown> {
  const { files, paths, ...rest } = input;
  if (typeof files === "string") throw invalid("files", "Send files as an array of file inputs, not as JSON text.");
  if (typeof paths === "string") throw invalid("paths", "Send paths as an array of strings, not as JSON text.");
  if (!Array.isArray(files) || files.length === 0 || files.length > SHIP_MAX_FILE_INPUTS) {
    throw invalid("files", `List 1 to ${SHIP_MAX_FILE_INPUTS} files.`);
  }
  if (!Array.isArray(paths) || paths.length !== files.length || !paths.every((path) => typeof path === "string")) {
    throw invalid("paths", "paths must give one path per file, at the same index as files.");
  }
  const ids = new Set<string>();
  const manifest = files.map((item, index) => {
    const at = `files.${index}`;
    if (!isRecord(item)) throw invalid(at, "Each file is a file input: id, mimeType, size and digest.");
    if (item.data !== undefined) {
      throw invalid(at, "Inline file data is not accepted. Leave data out: your client uploads the file after the person confirms.");
    }
    const { id, mimeType, size, digest } = item;
    if (typeof id !== "string" || id.length === 0 || id.length > 128) throw invalid(`${at}.id`, "id is 1 to 128 characters.");
    if (ids.has(id)) throw invalid(`${at}.id`, "Each file has its own id.");
    ids.add(id);
    if (typeof mimeType !== "string" || !MIME_TYPE.test(mimeType)) throw invalid(`${at}.mimeType`, "mimeType is a media type.");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw invalid(`${at}.size`, "size is the file's length in bytes.");
    return { path: paths[index] as string, sha256: sha256HexOfDigest(digest, `${at}.digest`), sizeBytes: size, mimeType };
  });
  return {
    ...rest,
    files: manifest.map(({ mimeType, ...file }) => (mimeType.trim().toLowerCase() === UNKNOWN_MIME_TYPE ? file : { ...file, contentType: mimeType })),
  };
}

/** `{algorithm: "sha-256", value}` with the value in base64url without padding (32 bytes), as lowercase hex. */
function sha256HexOfDigest(digest: unknown, field: string): string {
  if (!isRecord(digest) || digest.algorithm !== "sha-256" || typeof digest.value !== "string" || !DIGEST_VALUE.test(digest.value)) {
    throw invalid(field, "digest is {algorithm: \"sha-256\", value: the SHA-256 of the file in base64url without padding}.");
  }
  const bytes = Buffer.from(digest.value, "base64url");
  // Only the canonical encoding: another spelling of the same bytes would hash the arguments differently.
  if (bytes.byteLength !== 32 || bytes.toString("base64url") !== digest.value) {
    throw invalid(field, "digest.value is not one SHA-256 in base64url without padding.");
  }
  return bytes.toString("hex");
}

/**
 * Files extension, before the person is asked: the checks that need no bytes (the role, the route and visibility, the
 * manifest as the upload session will check it, write access to the project, a cloud run's project). `input` is already in
 * the manifest form. Nothing is staged: a manifest the session would refuse (a duplicate or unsafe path, a file, total size
 * or count over the limits) is refused here, so the person is never asked to confirm a publish that cannot open.
 */
export async function checkPagesShipFiles(actor: OperationActor, input: Record<string, unknown>, deps: PagesShipDeps): Promise<void> {
  const orgRole = shipRole(actor);
  const parsed = pagesShipInputSchema.parse(input);
  shipRoute(parsed.route);
  shipVisibility(actor, parsed.visibility);
  checkShipManifest(parsed.entrypoint ?? ENTRYPOINT, parsed.files ?? []);
  await shipProject(actor, orgRole, parsed.project, deps);
}

function checkShipManifest(entrypoint: string, files: NonNullable<PagesShipInput["files"]>) {
  assertPathsDecodeOnce(entrypoint, files, "paths");
  try {
    assertPageUploadManifest({ entrypoint, files: files.map(manifestFile) });
  } catch (error) {
    const code = error instanceof ConsoleApiError && typeof error.payload.error === "string" ? error.payload.error : "";
    if (code === "publish_quota_exceeded") {
      throw invalid("files", "These files are over the Pages upload limits (size of one file, total size or number of files).");
    }
    if (code === "publish_validation_failed") {
      throw invalid("paths", "Each path is a distinct relative file path (no '..', no leading '/'), and one of them is the entrypoint.");
    }
    throw publishFailure(error);
  }
}

/**
 * The session keeps each path decoded, and the finalize normalizes that stored path again, so a path whose decoded form
 * decodes again differently ("100%25.css", "a%2520.css") opens a session that can never publish. Refused before any
 * session is opened, on the field of the caller's form (`paths` of the files extension, `files` of the manifest form).
 */
function assertPathsDecodeOnce(entrypoint: string, files: NonNullable<PagesShipInput["files"]>, field: "paths" | "files") {
  if ([entrypoint, ...files.map((file) => file.path)].some((path) => !decodesToStablePath(path))) {
    throw invalid(field, "Each path is decoded once: after decoding its percent-encoding, it holds no '%' sequence that would decode again.");
  }
}

/** True when the path normalizes and its normalized form normalizes to itself. A path that does not normalize at all is left to the manifest check. */
function decodesToStablePath(path: string): boolean {
  const once = validateManifestFilePath(path);
  if (!once.ok) return true;
  const twice = validateManifestFilePath(once.path);
  return twice.ok && twice.path === once.path;
}

function manifestFile(file: NonNullable<PagesShipInput["files"]>[number]) {
  return { path: file.path, sha256: file.sha256, sizeBytes: file.sizeBytes, ...(file.contentType ? { contentType: file.contentType } : {}) };
}

/**
 * Files extension, after the person confirmed: opens an upload session for the file inputs of `input`, keyed by `seed` (the
 * id of the token the retry sends back, which expires at `expiresAtMs`) and expiring at `sessionExpiresAtMs` (later than that
 * token, so a retry it accepts still finds the session at the finalize), and answers one PUT target per file, by the file
 * input's id. The retry runs the returned input, which publishes what arrived; until then nothing is published. Targets never
 * carry a header the files draft forbids, and a storage that gives no upload URL (the metadata driver of local development) is
 * unavailable here.
 */
export async function openPagesShipFileUpload(
  call: { actor: OperationActor; input: Record<string, unknown>; seed: string; expiresAtMs: number; sessionExpiresAtMs: number },
  deps: PagesShipDeps,
): Promise<{ input: Record<string, unknown>; uploads: OperationUploadTarget[] }> {
  const { actor } = call;
  const orgRole = shipRole(actor);
  const fileIds = fileInputIds(call.input);
  const parsed = pagesShipInputSchema.parse(pagesShipFromFileInputs(call.input));
  const files = parsed.files;
  if (!files) throw invalid("files", "List the files to publish.");
  const route = shipRoute(parsed.route);
  const visibility = shipVisibility(actor, parsed.visibility);
  const project = await shipProject(actor, orgRole, parsed.project, deps);

  // Never shorter than the token: the session must still take the retry the token accepts.
  const ttlSeconds = Math.floor((Math.max(call.sessionExpiresAtMs, call.expiresAtMs) - (deps.now ?? Date.now)()) / 1000);
  if (ttlSeconds <= 0) throw new ConsoleApiError(503, { error: "operation_unavailable" });
  let session;
  try {
    session = await (deps.createUploadSession ?? createPageUploadSession)({
      context: publishContext(actor, orgRole),
      input: {
        projectRef: project.id,
        idempotencyKey: shipIdempotencyKey(actor, call.seed),
        packageManifest: {
          entrypoint: parsed.entrypoint ?? ENTRYPOINT,
          files: files.map((file) => ({
            path: file.path,
            sha256: file.sha256,
            sizeBytes: file.sizeBytes,
            ...(file.contentType ? { contentType: file.contentType } : {}),
          })),
        },
      },
      requestId: actor.requestId,
      storage: deps.storage,
      ttlSeconds,
    });
  } catch (error) {
    throw publishFailure(error);
  }

  const policy = session.uploadPolicy;
  const policyFiles = uploadPolicyFiles(policy);
  const expiresAt = typeof policy.expiresAt === "string" ? policy.expiresAt : new Date(call.sessionExpiresAtMs).toISOString();
  const uploads = files.map((file, index): OperationUploadTarget => {
    // The session lists each path as it keeps it (normalized, percent-encoding decoded), so the pairing uses that path too.
    const normalized = validateManifestFilePath(file.path);
    const path = normalized.ok ? normalized.path : file.path;
    const matches = policyFiles.filter((candidate) => candidate.path === path);
    const target = matches.length === 1 ? matches[0]! : null;
    if (!target || target.method !== "PUT" || !uploadTargetUrl(target.url) || !uploadTargetHeadersAllowed(target.headers)) {
      throw new ConsoleApiError(503, { error: "operation_unavailable", reason: "upload_targets_unavailable" });
    }
    return { fileId: fileIds[index]!, url: target.url!, method: "PUT", headers: target.headers, credentials: "omit", expiresAt };
  });
  return {
    input: { project: project.id, title: parsed.title, route: route.path, visibility, staged: true, upload: "files_extension" },
    uploads,
  };
}

function fileInputIds(input: Record<string, unknown>): string[] {
  const files = input.files;
  return Array.isArray(files) ? files.map((item) => (isRecord(item) && typeof item.id === "string" ? item.id : "")) : [];
}

/** An absolute https URL without userinfo: the only target the files draft lets a client follow with `credentials: "omit"`. */
function uploadTargetUrl(value: string | null): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/**
 * Headers the files draft forbids on a target (a client must refuse the whole answer): credentials, the Fetch standard's
 * forbidden request headers, and the proxy and method-override headers. The Worker checks the same list.
 */
const FORBIDDEN_TARGET_HEADER =
  /^(?:authorization|cookie|cookie2|set-cookie|accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|forwarded|x-original-url|x-rewrite-url|x-http-method|x-http-method-override|x-method-override|proxy-.*|sec-.*|x-forwarded-.*)$/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;

export function uploadTargetHeadersAllowed(headers: Record<string, string>): boolean {
  const entries = Object.entries(headers);
  return (
    entries.length <= 16 &&
    entries.every(
      ([name, value]) => HEADER_NAME.test(name) && !FORBIDDEN_TARGET_HEADER.test(name) && value.length <= 4096 && !/[\r\n\u0000]/.test(value),
    )
  );
}

/** Files mode, confirmed: publishes the preview's upload session as uploaded, on the route. */
async function runStagedPagesShip(
  actor: OperationActor,
  parsed: z.infer<typeof stagedShipInputSchema>,
  seed: string | undefined,
  deps: PagesShipDeps,
): Promise<PagesShipOutput> {
  const orgRole = shipRole(actor);
  if (!seed) throw invalid("files", "Files are published only through a confirmed preview.");
  const route = shipRoute(parsed.route);
  shipVisibility(actor, parsed.visibility);
  const project = await shipProject(actor, orgRole, parsed.project, deps);
  const context = publishContext(actor, orgRole);
  const idempotencyKey = shipIdempotencyKey(actor, seed);
  const session = await (deps.findUploadSessionId ?? findUploadSessionId)({ context, projectId: project.id, idempotencyKey });
  if (!session || !session.fileManifestJson || typeof session.fileManifestJson !== "object") {
    throw invalid("files", "This preview's upload session is gone. Call again without confirmationToken for a new upload link.");
  }
  // The last point where a cancelled task (the files extension's background run) changes nothing: before the default host
  // may be created and before the finalize. A task's guard claims the task here, so a later cancel no longer applies to it.
  await deps.beforeCommit?.();
  const { site, createdHost } = await shipSite(actor, project, parsed.visibility, deps);
  let result: PagePublishResult;
  try {
    result = await (deps.finalize ?? finalizePageUploadSession)({
      context,
      input: {
        uploadSessionId: session.id,
        idempotencyKey,
        packageManifest: session.fileManifestJson as Parameters<typeof finalizePageUploadSession>[0]["input"]["packageManifest"],
        artifact: { name: parsed.title },
        publish: {
          siteRef: site.id,
          activate: true,
          replaceRelease: false,
          reason: "ravi.pages.ship (MCP, files)",
          visibility: parsed.visibility,
          route: { path: route.path, visibility: parsed.visibility },
        },
        source: { tool: "mcp ravi.pages.ship" },
      },
      requestId: actor.requestId,
      storage: deps.storage ?? createPageObjectStorageFromEnv(),
    });
  } catch (error) {
    throw stagedPublishFailure(error, parsed.upload === "files_extension");
  }
  return shipOutput({ result, route: route.path, visibility: parsed.visibility, title: parsed.title, site, createdHost, uses: [], warnings: [] });
}

function shipRole(actor: OperationActor): MemberRole {
  if (actor.kind !== "member" || !actor.orgRole || !roleAllows(actor.orgRole, "organization.pages.publish")) {
    throw forbidden("Only owners, admins and developers of the organization publish Pages.");
  }
  return actor.orgRole;
}

function shipRoute(raw: string | undefined) {
  const route = validateRoutePath(raw ?? "/");
  if (!route.ok) throw invalid("route", "Not a Pages route path; use something like / or /relatorio.");
  return route;
}

function shipVisibility(actor: OperationActor, raw: ShipVisibility | undefined): ShipVisibility {
  const visibility = raw ?? "private";
  // K13: what a cloud run ships stays inside the organization (private, or a protected link).
  if (actor.boundProjectId && visibility === "public") throw forbidden("A cloud run never publishes publicly.");
  return visibility;
}

async function shipProject(actor: OperationActor, orgRole: MemberRole, ref: string, deps: PagesShipDeps) {
  const workspace: ProjectAccessWorkspace = {
    user: { id: actor.userId },
    organization: { id: actor.organizationId },
    membership: { role: orgRole },
  };
  const project = await (deps.findProject ?? findAccessibleProjectRecord)(workspace, ref, "write");
  if (!project || project.status === "deleted") throw forbidden("The person cannot publish in this project.");
  if (actor.boundProjectId && project.id !== actor.boundProjectId) {
    throw forbidden("An agent run works only in its own project.");
  }
  return project;
}

async function shipSite(
  actor: OperationActor,
  project: { id: string; slug: string },
  visibility: ShipVisibility,
  deps: PagesShipDeps,
): Promise<{ site: ShipSite; createdHost: boolean }> {
  const site = await (deps.findDefaultSite ?? findDefaultSite)(project.id);
  if (site) return { site, createdHost: false };
  return { site: await (deps.createDefaultSite ?? createDefaultSite)({ actor, project, visibility }), createdHost: true };
}

function publishContext(actor: OperationActor, orgRole: MemberRole): PagePublishContext {
  return { actorId: actor.userId, actorType: "user", membershipRole: orgRole, organizationId: actor.organizationId };
}

function shipIdempotencyKey(actor: OperationActor, seed: string) {
  return `mcp-ship:${sha256Hex(Buffer.from(`${actor.userId}:${seed}`)).slice(0, 40)}`;
}

function shipOutput(input: {
  result: PagePublishResult;
  route: string;
  visibility: ShipVisibility;
  title: string;
  site: ShipSite;
  createdHost: boolean;
  uses: string[];
  warnings: string[];
}): PagesShipOutput {
  const { result, route, visibility, site, uses } = input;
  const publishedRoute = result.routes.find((candidate) => candidate.path === route) ?? null;
  const effectiveVisibility = publishedRoute?.visibility ?? visibility;
  const warnings = [...input.warnings];
  if (effectiveVisibility !== visibility) {
    warnings.push(`The route is ${effectiveVisibility}, not ${visibility}: the host's default visibility (${site.defaultVisibility}) wins.`);
  }
  return {
    url: result.url ?? `https://${site.defaultHostname}${route === "/" ? "/" : route}`,
    route,
    visibility: effectiveVisibility,
    title: input.title,
    host: site.defaultHostname,
    siteSlug: site.slug,
    artifactId: result.artifact.id,
    releaseId: result.release?.id ?? null,
    createdHost: input.createdHost,
    ...(uses.length > 0 ? { uses } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function defaultUploadLink(input: { uploadSessionId: string; organizationId: string; userId: string; expiresAtMs: number }) {
  const keys = uploadLinkKeysFromEnv();
  if (!keys) throw new ConsoleApiError(503, { error: "operation_unavailable", reason: "upload_link_not_configured" });
  return uploadLinkUrl(signUploadLinkToken(input, keys));
}

/**
 * The `body` document. `<html>` has no `lang` on purpose: the page kit sets
 * the theme's locale, and the pt-BR fallback applies when it did not.
 * Same wrapper as `ravi pages ship --body`.
 */
export function wrapHtml5Document(title: string, body: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
</head>
<body>
${body.trim()}
</body>
</html>
`;
}

const HTML_OPEN_TAG = /<html\b[^>]*>/i;
const LANG_ATTRIBUTE = /\slang\s*=/i;

/** The document with `lang` on its first `<html>` tag, or unchanged when that tag already has one. */
export function withHtmlLang(html: string, lang: string): string {
  const match = HTML_OPEN_TAG.exec(html);
  if (!match || LANG_ATTRIBUTE.test(match[0])) return html;
  const at = match.index + "<html".length;
  return `${html.slice(0, at)} lang="${lang}"${html.slice(at)}`;
}

async function findDefaultSite(projectId: string): Promise<ShipSite | null> {
  const [site] = await db
    .select({
      id: schema.pageSites.id,
      slug: schema.pageSites.slug,
      defaultHostname: schema.pageSites.defaultHostname,
      defaultVisibility: schema.pageSites.defaultVisibility,
    })
    .from(schema.pageSites)
    .where(and(eq(schema.pageSites.projectId, projectId), eq(schema.pageSites.isDefault, true), eq(schema.pageSites.status, "active")))
    .limit(1);
  return site ?? null;
}

/** The project's default host `<org>-<project>`, as `ravi pages ship` creates it on a project's first page. */
async function createDefaultSite(input: {
  actor: OperationActor;
  project: { id: string; slug: string };
  visibility: ShipVisibility;
}): Promise<ShipSite> {
  const [organization] = await db
    .select({ slug: schema.organizations.slug })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, input.actor.organizationId))
    .limit(1);
  if (!organization?.slug) throw invalid("project", "This project has no default Pages host and none can be named.");
  const slug = projectOwnedPagesSlug({ organizationSlug: organization.slug, projectSlug: input.project.slug });
  if (/^ravi(?:-|$)/.test(slug)) {
    throw invalid("project", `This project has no default Pages host, and ${slug} is a reserved name. Create the host in the Console first.`);
  }
  const site = await createPageSite({
    input: { slug, isDefault: true, defaultVisibility: input.visibility },
    projectRef: input.project.id,
    requestId: input.actor.requestId,
    workspace: {
      mode: "workos",
      user: { id: input.actor.userId },
      organization: { id: input.actor.organizationId },
      membership: { role: input.actor.orgRole ?? noRole(input.actor.organizationId) },
    } as Parameters<typeof createPageSite>[0]["workspace"],
  });
  return { id: site.id, slug: site.slug, defaultHostname: site.defaultHostname, defaultVisibility: site.defaultVisibility };
}

async function findUploadSessionId(input: { context: PagePublishContext; projectId: string; idempotencyKey: string }) {
  const session = await pagePublishRepositoryForDb().findUploadSessionByIdempotencyKey({
    organizationId: input.context.organizationId,
    projectId: input.projectId,
    actorType: input.context.actorType,
    actorId: input.context.actorId,
    idempotencyKey: input.idempotencyKey,
  });
  return session ? { id: session.id, status: session.status, fileManifestJson: session.fileManifestJson } : null;
}

function uploadPolicyFiles(policy: Record<string, unknown>) {
  const files = Array.isArray(policy.files) ? policy.files : [];
  return files.flatMap((file) => {
    if (!file || typeof file !== "object") return [];
    const record = file as Record<string, unknown>;
    const headers =
      record.headers && typeof record.headers === "object" && !Array.isArray(record.headers)
        ? Object.fromEntries(
            Object.entries(record.headers as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
          )
        : {};
    return [
      {
        path: typeof record.path === "string" ? record.path : null,
        method: typeof record.method === "string" ? record.method : null,
        url: typeof record.url === "string" ? record.url : null,
        headers,
      },
    ];
  });
}

/**
 * The MCP Worker turns only the registry's own codes into tool errors the
 * model can act on, so publish errors leave as `operation_forbidden`,
 * `payload_invalid` (with the reason in `fieldErrors`) or `operation_unavailable`.
 */
function publishFailure(error: unknown): ConsoleApiError {
  if (!(error instanceof ConsoleApiError)) return new ConsoleApiError(503, { error: "operation_unavailable" });
  const code = typeof error.payload.error === "string" ? error.payload.error : "";
  if (code === "publish_forbidden") return forbidden("The person cannot publish in this project.");
  if (code === "publish_unread_comments") {
    const fieldErrors = error.payload.fieldErrors;
    const message =
      fieldErrors && typeof fieldErrors === "object" && typeof (fieldErrors as Record<string, unknown>).comments === "string"
        ? String((fieldErrors as Record<string, unknown>).comments)
        : "This route has unread Page comments.";
    return invalid("route", `${message} The person reads them in the Ravi Console, then publish again.`);
  }
  if (code === "publish_site_unavailable") return invalid("project", "The project's default Pages host is not active.");
  if (code === "operation_forbidden" || code === "payload_invalid" || code === "operation_unavailable") return error;
  if (error.status >= 500) return new ConsoleApiError(503, { error: "operation_unavailable" });
  return invalid("publish", `The Console refused the publish (${code || "publish_failed"}).`);
}

/**
 * A missing upload is the agent's to fix. The confirmation token was spent by this call (it confirms one run), so the agent
 * asks for a new preview, uploads every file through its link and has the person confirm again.
 */
function stagedPublishFailure(error: unknown, filesExtension: boolean): ConsoleApiError {
  if (error instanceof ConsoleApiError) {
    const code = typeof error.payload.error === "string" ? error.payload.error : "";
    if (code === "publish_upload_missing" || code === "publish_storage_failed" || code === "publish_validation_failed") {
      return invalid(
        "files",
        filesExtension
          ? `The uploaded files do not match the ones listed (${code}). Nothing was published, and this upload is used up. To try again, call ravi_pages_ship again with the files: the person confirms again and your client uploads every file again.`
          : `The uploaded files do not match the preview (${code}). Nothing was published, and this confirmationToken is used up. Call again without confirmationToken for a new preview and upload link, PUT every file from that link with its headers, then ask the person to confirm again.`,
      );
    }
  }
  return publishFailure(error);
}

function kitError(error: unknown): ConsoleApiError {
  if (error instanceof CliApiError) {
    if (error.status === 403) return forbidden("The person cannot publish in this project.");
    if (error.status === 404) return invalid("project", error.message);
    if (error.status < 500) return invalid("html", error.message);
    return new ConsoleApiError(503, { error: "operation_unavailable" });
  }
  if (error instanceof ConsoleApiError) return publishFailure(error);
  return new ConsoleApiError(503, { error: "operation_unavailable" });
}

function forbidden(reason: string) {
  return new ConsoleApiError(403, { error: "operation_forbidden", reason });
}

function invalid(field: string, message: string) {
  return new ConsoleApiError(400, { error: "payload_invalid", fieldErrors: { [field]: message } });
}

function visibilityLabel(visibility: string) {
  if (visibility === "public") return "pública (qualquer pessoa com o link)";
  if (visibility === "protected_link") return "link protegido";
  return "privada (só membros com acesso)";
}

function preview(value: string) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

function parseJsonText(value: unknown) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sha256Hex(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
