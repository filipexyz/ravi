// The organization's published Library skills as the MCP skills extension serves them (`io.modelcontextprotocol/skills`):
// `ravi.library.skills.list`, `ravi.library.skills.get` and `ravi.library.skills.read`, on their own surface `mcp_skills`.
// They are never tools: no other surface lists them, so `tools/list` never shows them and `tools/call` never reaches them.
// The MCP Console mode (`src/server/mcp/console-skills.ts`) runs them through `runOperation` as the person, so every request
// is gated, rate limited and audited like a tool call; that adapter serves only people's bridges and checks the token's
// skills scope first.
//
// What they serve: the current published, non-archived skills of the organization and of every project the person reads
// (the selection of Library search and show), when the person's role has the Library and the organization's switch is on
// (`mcp_org_settings`, on without a row). An entry's frontmatter comes from the SDK's `skillEntry` over `SKILL.md`, which also
// checks that the frontmatter name is the slug; its manifest comes from the stored per-file sha256 and byte length, so a page
// of 50 skills loads only their `SKILL.md` texts. A skill that fails those checks is left out and counted. A file is read only
// when it is in its skill's current manifest, and its text is returned as stored, so it hashes to the advertised digest.
// See `.ravi/specs/console/library/SPEC.md` (Skills over MCP) and `.ravi/specs/console/mcp-bridges/SPEC.md` (Skills).

import { z } from "zod";

import type { ConsoleFeatureKey } from "@/features/console/types";
import { ConsoleApiError } from "@/server/console/api-error";
import type { LibrarySkillFileMeta, LibrarySkillKey, LibrarySkillProject, LibrarySkillRecord } from "@/server/console/library/mcp-skills";
import type { JsonSchemaObject } from "@/server/console/pages/connectors/catalog";
import type { ProjectAccessWorkspace } from "@/server/console/project-access";

import { consoleFeatureEnabled, workspaceOf } from "./context";
import type { OperationActor, OperationDefinition, OperationHandler } from "./types";

export const LIBRARY_SKILLS_LIST_OPERATION_ID = "ravi.library.skills.list";
export const LIBRARY_SKILLS_GET_OPERATION_ID = "ravi.library.skills.get";
export const LIBRARY_SKILLS_READ_OPERATION_ID = "ravi.library.skills.read";

/** Entries per `skills/list` page. */
export const LIBRARY_SKILLS_PAGE_SIZE = 50;

/** The `_meta` key of an entry: where the skill comes from in the Library. */
export const LIBRARY_SKILL_META_KEY = "bot.ravi/library";

const SKILL_SCHEME = "skill://";
const ENTRY_FILE = "SKILL.md";
/** A Library slug (`library/files.ts` `LIBRARY_SLUG_PATTERN`). */
const SLUG = "[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?";
/** A project slug as it may sit in an address unencoded: URI unreserved characters only. Others are not served. */
const PROJECT_SEGMENT = /^[A-Za-z0-9._~-]{1,200}$/;
/** A stored file path (`library/files.ts` `isSafeLibraryPath`): no empty, `.` or `..` segment. */
const FILE_PATH = /^[A-Za-z0-9._\-/]{1,255}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_URI_CHARS = 2048;
const MAX_CURSOR_CHARS = 512;
const CURSOR_PREFIX = "rsk1.";

const ORG_SKILL_URI = new RegExp(`^skill://org/(${SLUG})/SKILL\\.md$`);
const PROJECT_SKILL_URI = new RegExp(`^skill://project/([^/]{1,200})/(${SLUG})/SKILL\\.md$`);
const ORG_FILE_URI = new RegExp(`^skill://org/(${SLUG})/(.+)$`);
const PROJECT_FILE_URI = new RegExp(`^skill://project/([^/]{1,200})/(${SLUG})/(.+)$`);

/** One manifest entry of a skill, as the extension defines it. */
export type McpSkillResource = { uri: string; digest: string; size: number };

/** A served skill: the extension's entry plus where it comes from in the Library. */
export type McpSkillEntry = {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: McpSkillResource[];
  _meta: { [LIBRARY_SKILL_META_KEY]: { ref: string; version: number; contentHash: string } };
};

export type McpSkillsListOutput = {
  skills: McpSkillEntry[];
  nextCursor?: string;
  /** Skills of this page left out (frontmatter name not the slug, refused by `skillEntry`, a stored digest that disagrees). */
  skipped: number;
};

export type McpSkillGetOutput = { skill: McpSkillEntry };

export type McpSkillReadOutput = { contents: Array<{ uri: string; mimeType: string; text: string }> };

/** The Library reads these operations need (`library/mcp-skills.ts`); replaceable in tests. */
export type LibrarySkillsStore = {
  readableProjects(workspace: ProjectAccessWorkspace): Promise<LibrarySkillProject[]>;
  findReadableProject(workspace: ProjectAccessWorkspace, slug: string): Promise<LibrarySkillProject | null>;
  list(input: { organizationId: string; projectIds: readonly string[]; after: LibrarySkillKey | null; limit: number }): Promise<LibrarySkillRecord[]>;
  find(input: { organizationId: string; projectId: string | null; slug: string }): Promise<LibrarySkillRecord | null>;
  manifests(versionIds: readonly string[]): Promise<Map<string, LibrarySkillFileMeta[]>>;
  entryTexts(versionIds: readonly string[]): Promise<Map<string, string>>;
  fileText(versionId: string, path: string): Promise<string | null>;
};

export type LibrarySkillsOperationDeps = {
  store?: LibrarySkillsStore;
  featureEnabled?: (actor: OperationActor, key: ConsoleFeatureKey) => Promise<boolean>;
  /** The organization's switch for skills over MCP; defaults to `mcp_org_settings` (on without a row). */
  skillsEnabled?: (organizationId: string) => Promise<boolean>;
};

const listInputSchema = z.object({ cursor: z.string().min(1).max(MAX_CURSOR_CHARS).optional() }).strict();
const uriInputSchema = z.object({ uri: z.string().min(1).max(MAX_URI_CHARS) }).strict();

function definition(input: Pick<OperationDefinition, "id" | "title" | "description" | "inputSchema">): OperationDefinition {
  return { ...input, class: "read", needsConfirmation: false, surfaces: ["mcp_skills"], guests: false };
}

/** The three operations, built with their dependencies (tests pass a store; the registry uses the database). */
export function librarySkillsOperations(deps: LibrarySkillsOperationDeps = {}): OperationHandler[] {
  const list: OperationHandler = {
    definition: definition({
      id: LIBRARY_SKILLS_LIST_OPERATION_ID,
      title: "List the Library's skills",
      description:
        "The organization's published Library skills this person reads, as skills over MCP entries: org skills first, then each readable project's, 50 per page.",
      inputSchema: () => ({
        type: "object",
        additionalProperties: false,
        properties: { cursor: { type: "string", maxLength: MAX_CURSOR_CHARS, description: "The nextCursor of the previous page." } },
      }),
    }),
    projectBound: false,
    run: async ({ actor, input }) => listSkills(actor, listInputSchema.parse(input).cursor ?? null, deps),
  };
  const get: OperationHandler = {
    definition: definition({
      id: LIBRARY_SKILLS_GET_OPERATION_ID,
      title: "Get a Library skill",
      description: "One published Library skill this person reads, by its SKILL.md address, as a skills over MCP entry.",
      inputSchema: () => uriSchema("The skill's SKILL.md address (skill://org/<slug>/SKILL.md or skill://project/<project>/<slug>/SKILL.md)."),
    }),
    projectBound: false,
    run: async ({ actor, input }) => getSkill(actor, uriInputSchema.parse(input).uri, deps),
  };
  const read: OperationHandler = {
    definition: definition({
      id: LIBRARY_SKILLS_READ_OPERATION_ID,
      title: "Read a Library skill file",
      description: "One file of a published Library skill this person reads, by its address in the skill's current manifest, as stored.",
      inputSchema: () => uriSchema("The file's address: the skill's prefix plus the file's path (skill://org/<slug>/references/GUIDE.md)."),
    }),
    projectBound: false,
    run: async ({ actor, input }) => readSkillFile(actor, uriInputSchema.parse(input).uri, deps),
  };
  return [list, get, read];
}

/** The operations as the registry runs them. */
export const LIBRARY_SKILLS_OPERATIONS: readonly OperationHandler[] = librarySkillsOperations();

function uriSchema(description: string): JsonSchemaObject {
  return {
    type: "object",
    additionalProperties: false,
    properties: { uri: { type: "string", minLength: 1, maxLength: MAX_URI_CHARS, description } },
    required: ["uri"],
  };
}

// ---------------------------------------------------------------------------
// The three runs

async function listSkills(actor: OperationActor, cursor: string | null, deps: LibrarySkillsOperationDeps): Promise<McpSkillsListOutput> {
  const after = cursor === null ? null : decodeSkillsCursor(cursor);
  if (cursor !== null && !after) {
    throw new ConsoleApiError(400, { error: "payload_invalid", fieldErrors: { cursor: "Not a cursor this server gave." } });
  }
  if (!(await skillsServed(actor, deps))) return { skills: [], skipped: 0 };
  const store = await storeOf(deps);
  const projects = await store.readableProjects(workspaceOf(actor));
  const rows = await store.list({
    organizationId: actor.organizationId,
    projectIds: projects.map((project) => project.id),
    after,
    limit: LIBRARY_SKILLS_PAGE_SIZE + 1,
  });
  const page = rows.slice(0, LIBRARY_SKILLS_PAGE_SIZE);
  const versionIds = page.map((row) => row.versionId);
  const [manifests, texts] = await Promise.all([store.manifests(versionIds), store.entryTexts(versionIds)]);
  const skills: McpSkillEntry[] = [];
  let skipped = 0;
  for (const row of page) {
    const entry = await buildSkillEntry(row, manifests.get(row.versionId) ?? [], texts.get(row.versionId) ?? null);
    if (entry) skills.push(entry);
    else skipped += 1;
  }
  const last = page.at(-1);
  // The cursor names the last skill looked at, served or left out, so a page of left-out skills never repeats.
  const nextCursor = rows.length > LIBRARY_SKILLS_PAGE_SIZE && last ? encodeSkillsCursor(keyOf(last)) : undefined;
  return { skills, ...(nextCursor ? { nextCursor } : {}), skipped };
}

async function getSkill(actor: OperationActor, uri: string, deps: LibrarySkillsOperationDeps): Promise<McpSkillGetOutput> {
  const address = parseSkillUri(uri);
  if (!address) throw skillNotFound();
  const found = await findServedSkill(actor, address, deps);
  if (!found) throw skillNotFound();
  return { skill: found.entry };
}

async function readSkillFile(actor: OperationActor, uri: string, deps: LibrarySkillsOperationDeps): Promise<McpSkillReadOutput> {
  const address = parseSkillFileUri(uri);
  if (!address) throw skillNotFound();
  const found = await findServedSkill(actor, address, deps);
  // Only an address of the skill's current manifest is read; anything else is the same answer as an unknown skill.
  if (!found || !found.entry.resources.some((resource) => resource.uri === uri)) throw skillNotFound();
  const text = address.path === ENTRY_FILE ? found.entryText : await (await storeOf(deps)).fileText(found.record.versionId, address.path);
  if (text === null) throw skillNotFound();
  return { contents: [{ uri, mimeType: mimeTypeOf(address.path), text }] };
}

/** The skill an address names, when it is served to this person: its record, entry and `SKILL.md` text. */
async function findServedSkill(
  actor: OperationActor,
  address: { projectSlug: string | null; slug: string },
  deps: LibrarySkillsOperationDeps,
): Promise<{ record: LibrarySkillRecord; entry: McpSkillEntry; entryText: string } | null> {
  if (!(await skillsServed(actor, deps))) return null;
  const store = await storeOf(deps);
  let projectId: string | null = null;
  if (address.projectSlug !== null) {
    const project = await store.findReadableProject(workspaceOf(actor), address.projectSlug);
    if (!project || project.slug !== address.projectSlug) return null;
    projectId = project.id;
  }
  const record = await store.find({ organizationId: actor.organizationId, projectId, slug: address.slug });
  if (!record || record.projectId !== projectId) return null;
  const [manifests, texts] = await Promise.all([store.manifests([record.versionId]), store.entryTexts([record.versionId])]);
  const entryText = texts.get(record.versionId) ?? null;
  const entry = await buildSkillEntry(record, manifests.get(record.versionId) ?? [], entryText);
  return entry && entryText !== null ? { record, entry, entryText } : null;
}

/** Whether this person gets skills at all: the Library for their role, and the organization's switch on. */
async function skillsServed(actor: OperationActor, deps: LibrarySkillsOperationDeps): Promise<boolean> {
  if (actor.kind !== "member" || actor.surface !== "mcp_skills" || actor.boundProjectId) return false;
  const library = await (deps.featureEnabled ?? consoleFeatureEnabled)(actor, "console.library");
  if (!library) return false;
  const enabled = deps.skillsEnabled ?? (async (organizationId: string) => (await import("@/server/mcp/org-settings")).mcpSkillsEnabled(organizationId));
  return enabled(actor.organizationId);
}

async function storeOf(deps: LibrarySkillsOperationDeps): Promise<LibrarySkillsStore> {
  if (deps.store) return deps.store;
  const library = await import("@/server/console/library/mcp-skills");
  return {
    readableProjects: library.readableSkillProjects,
    findReadableProject: library.findReadableSkillProject,
    list: library.listServableSkills,
    find: library.findServableSkill,
    manifests: library.skillFileManifests,
    entryTexts: library.skillEntryTexts,
    fileText: library.skillFileText,
  };
}

// ---------------------------------------------------------------------------
// Entries, addresses and cursors

/** The address prefix of a skill, without the scheme: `org/<slug>` or `project/<projectSlug>/<slug>`. Null when not servable. */
export function skillPrefix(record: Pick<LibrarySkillRecord, "projectSlug" | "slug">): string | null {
  if (!new RegExp(`^${SLUG}$`).test(record.slug)) return null;
  if (record.projectSlug === null) return `org/${record.slug}`;
  return PROJECT_SEGMENT.test(record.projectSlug) ? `project/${record.projectSlug}/${record.slug}` : null;
}

/**
 * The extension's entry for a stored skill, or null when it is not served: `skillEntry` (the SDK) parses `SKILL.md` and checks
 * the frontmatter (name equal to the slug, a description) and the digest it computes over the stored text must equal the stored
 * one; the manifest lists every stored file with its stored digest and byte length.
 */
export async function buildSkillEntry(
  record: LibrarySkillRecord,
  files: readonly LibrarySkillFileMeta[],
  entryText: string | null,
): Promise<McpSkillEntry | null> {
  const prefix = skillPrefix(record);
  if (!prefix || entryText === null) return null;
  const stored = files.find((file) => file.path === ENTRY_FILE);
  if (!stored) return null;
  if (files.some((file) => !FILE_PATH.test(file.path) || !safeSegments(file.path) || !SHA256_HEX.test(file.sha256) || !Number.isInteger(file.bytes) || file.bytes < 0)) {
    return null;
  }
  const base = `${SKILL_SCHEME}${prefix}`;
  const { skillEntry } = await import("@modelcontextprotocol/server/ext/skills");
  let computed: Awaited<ReturnType<typeof skillEntry>>;
  try {
    computed = await skillEntry(prefix, { [ENTRY_FILE]: entryText });
  } catch {
    return null;
  }
  const entryUri = `${base}/${ENTRY_FILE}`;
  if (computed.uri !== entryUri || computed.frontmatter.name !== record.slug) return null;
  const own = Array.isArray(computed.resources) ? computed.resources.find((resource) => resource.uri === entryUri) : undefined;
  // What a client reads back is the stored text: its digest and size must be the ones the manifest advertises.
  if (!own || own.digest !== `sha256:${stored.sha256}` || own.size !== stored.bytes) return null;
  const resources = [...files]
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((file) => ({ uri: `${base}/${file.path}`, digest: `sha256:${file.sha256}`, size: file.bytes }));
  return {
    uri: entryUri,
    frontmatter: computed.frontmatter,
    resources,
    _meta: {
      [LIBRARY_SKILL_META_KEY]: {
        ref: `${record.projectSlug ?? "org"}/${record.slug}`,
        version: record.version,
        contentHash: record.contentHash,
      },
    },
  };
}

/** The skill a `SKILL.md` address names, or null for any other string. */
export function parseSkillUri(uri: string): { projectSlug: string | null; slug: string } | null {
  if (uri.length > MAX_URI_CHARS) return null;
  const org = ORG_SKILL_URI.exec(uri);
  if (org) return { projectSlug: null, slug: org[1]! };
  const project = PROJECT_SKILL_URI.exec(uri);
  if (project && PROJECT_SEGMENT.test(project[1]!)) return { projectSlug: project[1]!, slug: project[2]! };
  return null;
}

/** The skill and file path a file address names, or null for any other string. */
export function parseSkillFileUri(uri: string): { projectSlug: string | null; slug: string; path: string } | null {
  if (uri.length > MAX_URI_CHARS) return null;
  const org = ORG_FILE_URI.exec(uri);
  if (org) return validPath(org[2]!) ? { projectSlug: null, slug: org[1]!, path: org[2]! } : null;
  const project = PROJECT_FILE_URI.exec(uri);
  if (project && PROJECT_SEGMENT.test(project[1]!) && validPath(project[3]!)) {
    return { projectSlug: project[1]!, slug: project[2]!, path: project[3]! };
  }
  return null;
}

function validPath(path: string) {
  return FILE_PATH.test(path) && safeSegments(path);
}

function safeSegments(path: string) {
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function mimeTypeOf(path: string) {
  return path.toLowerCase().endsWith(".md") ? "text/markdown" : "text/plain";
}

function keyOf(record: Pick<LibrarySkillRecord, "projectSlug" | "slug">): LibrarySkillKey {
  return { rank: record.projectSlug === null ? 0 : 1, projectSlug: record.projectSlug ?? "", slug: record.slug };
}

/** An opaque cursor: the position of the last skill a page looked at. */
export function encodeSkillsCursor(key: LibrarySkillKey): string {
  return `${CURSOR_PREFIX}${Buffer.from(JSON.stringify([key.rank, key.projectSlug, key.slug]), "utf8").toString("base64url")}`;
}

/** The position a cursor names, or null when it is not one this server gave. */
export function decodeSkillsCursor(cursor: string): LibrarySkillKey | null {
  if (!cursor.startsWith(CURSOR_PREFIX) || cursor.length > MAX_CURSOR_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [rank, projectSlug, slug] = value as unknown[];
  if ((rank !== 0 && rank !== 1) || typeof projectSlug !== "string" || typeof slug !== "string") return null;
  if (projectSlug.length > 200 || slug.length > 64) return null;
  if (rank === 0 && projectSlug !== "") return null;
  return { rank, projectSlug, slug };
}

function skillNotFound() {
  return new ConsoleApiError(404, { error: "skill_not_found" });
}
