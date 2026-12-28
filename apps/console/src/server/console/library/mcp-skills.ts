// The Library's reads behind skills over MCP (`ravi.library.skills.list|get|read`, `operations/library-skills.ts`): the
// current published, non-archived skills of an organization and of the projects a person reads, in one stable order, with
// the stored manifest of each version (path, bytes, sha256) and only the text a request needs. The selection is the one of
// search and show (`service.ts`); who the person is and what they read is decided by the caller. See
// `.ravi/specs/console/library/SPEC.md` (Skills over MCP).

import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import { findAccessibleProjectRecord, listAccessibleProjectRecords, type ProjectAccessWorkspace } from "@/server/console/project-access";
import { db, schema } from "@/server/db";

import { LIBRARY_ENTRY_FILE } from "./files";
import { PUBLISHED_STATUSES } from "./service";

/** A skill's place in the order skills are served: org skills first (rank 0), then by project slug, then by slug. */
export type LibrarySkillKey = { rank: 0 | 1; projectSlug: string; slug: string };

/** A servable skill: its item, its current version and, for a project skill, the project. */
export type LibrarySkillRecord = {
  itemId: string;
  versionId: string;
  slug: string;
  projectId: string | null;
  projectSlug: string | null;
  version: number;
  contentHash: string;
};

/** One stored file of a version, without its text. */
export type LibrarySkillFileMeta = { path: string; bytes: number; sha256: string };

export type LibrarySkillProject = { id: string; slug: string };

/** The projects whose skills the person reads (`project.read`). */
export async function readableSkillProjects(workspace: ProjectAccessWorkspace): Promise<LibrarySkillProject[]> {
  return (await listAccessibleProjectRecords(workspace)).map((project) => ({ id: project.id, slug: project.slug }));
}

/** The project a skill address names by slug, when the person reads it. A project id never stands in for its slug. */
export async function findReadableSkillProject(workspace: ProjectAccessWorkspace, slug: string): Promise<LibrarySkillProject | null> {
  const project = await findAccessibleProjectRecord(workspace, slug, "read");
  return project && project.slug === slug ? { id: project.id, slug: project.slug } : null;
}

// The order and the keyset compare in the "C" collation, so the cursor means the same position whatever the database's.
const RANK = sql<number>`(case when ${schema.libraryItems.projectId} is null then 0 else 1 end)`;
const PROJECT_SLUG_KEY = sql<string>`(coalesce(${schema.projects.slug}, '') collate "C")`;
const SLUG_KEY = sql<string>`(${schema.libraryItems.slug} collate "C")`;

/**
 * Up to `limit` servable skills after `after`, in the serving order: the organization's own and those of `projectIds` (the
 * projects the caller found the person reads; an empty list means org skills only).
 */
export async function listServableSkills(input: {
  organizationId: string;
  projectIds: readonly string[];
  after: LibrarySkillKey | null;
  limit: number;
}): Promise<LibrarySkillRecord[]> {
  const scope = input.projectIds.length
    ? or(isNull(schema.libraryItems.projectId), inArray(schema.libraryItems.projectId, [...input.projectIds]))
    : isNull(schema.libraryItems.projectId);
  const after = input.after
    ? sql`(${RANK}, ${PROJECT_SLUG_KEY}, ${SLUG_KEY}) > (${input.after.rank}, ${input.after.projectSlug} collate "C", ${input.after.slug} collate "C")`
    : undefined;
  return selectServable(and(eq(schema.libraryItems.organizationId, input.organizationId), scope, after), input.limit);
}

/** The servable skill with this slug, in the organization (`projectId` null) or in that project. */
export async function findServableSkill(input: {
  organizationId: string;
  projectId: string | null;
  slug: string;
}): Promise<LibrarySkillRecord | null> {
  const [row] = await selectServable(
    and(
      eq(schema.libraryItems.organizationId, input.organizationId),
      eq(schema.libraryItems.slug, input.slug),
      input.projectId ? eq(schema.libraryItems.projectId, input.projectId) : isNull(schema.libraryItems.projectId),
    ),
    1,
  );
  return row ?? null;
}

async function selectServable(where: SQL | undefined, limit: number): Promise<LibrarySkillRecord[]> {
  const rows = await db
    .select({
      itemId: schema.libraryItems.id,
      versionId: schema.libraryVersions.id,
      slug: schema.libraryItems.slug,
      projectId: schema.libraryItems.projectId,
      projectSlug: schema.projects.slug,
      version: schema.libraryVersions.versionNumber,
      contentHash: schema.libraryVersions.contentHash,
    })
    .from(schema.libraryItems)
    .innerJoin(schema.libraryVersions, eq(schema.libraryVersions.id, schema.libraryItems.currentVersionId))
    .leftJoin(schema.projects, eq(schema.projects.id, schema.libraryItems.projectId))
    .where(
      and(
        where,
        eq(schema.libraryItems.kind, "skill"),
        isNull(schema.libraryItems.archivedAt),
        eq(schema.libraryVersions.itemId, schema.libraryItems.id),
        PUBLISHED_STATUSES,
        sql`${schema.libraryVersions.versionNumber} IS NOT NULL`,
      ),
    )
    .orderBy(RANK, PROJECT_SLUG_KEY, SLUG_KEY)
    .limit(limit);
  const records: LibrarySkillRecord[] = [];
  for (const row of rows) {
    // A project skill whose project row is gone is not served (the foreign key cascades, so this is only a guard).
    if (row.projectId && !row.projectSlug) continue;
    records.push({
      itemId: row.itemId,
      versionId: row.versionId,
      slug: row.slug,
      projectId: row.projectId,
      projectSlug: row.projectSlug ?? null,
      version: row.version ?? 0,
      contentHash: row.contentHash,
    });
  }
  return records;
}

/** The stored manifest of each version (path, bytes, sha256), sorted by path; no file text is read. */
export async function skillFileManifests(versionIds: readonly string[]): Promise<Map<string, LibrarySkillFileMeta[]>> {
  const manifests = new Map<string, LibrarySkillFileMeta[]>();
  if (versionIds.length === 0) return manifests;
  const rows = await db
    .select({
      versionId: schema.libraryFiles.versionId,
      path: schema.libraryFiles.path,
      bytes: schema.libraryFiles.bytes,
      sha256: schema.libraryFiles.sha256,
    })
    .from(schema.libraryFiles)
    .where(inArray(schema.libraryFiles.versionId, [...versionIds]))
    .orderBy(schema.libraryFiles.versionId, sql`${schema.libraryFiles.path} collate "C"`);
  for (const row of rows) {
    const files = manifests.get(row.versionId) ?? [];
    files.push({ path: row.path, bytes: row.bytes, sha256: row.sha256 });
    manifests.set(row.versionId, files);
  }
  return manifests;
}

/** The `SKILL.md` text of each version. */
export async function skillEntryTexts(versionIds: readonly string[]): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  if (versionIds.length === 0) return texts;
  const rows = await db
    .select({ versionId: schema.libraryFiles.versionId, content: schema.libraryFiles.content })
    .from(schema.libraryFiles)
    .where(and(inArray(schema.libraryFiles.versionId, [...versionIds]), eq(schema.libraryFiles.path, LIBRARY_ENTRY_FILE)));
  for (const row of rows) texts.set(row.versionId, row.content);
  return texts;
}

/** One file's stored text, or null when the version has no such path. */
export async function skillFileText(versionId: string, path: string): Promise<string | null> {
  const [row] = await db
    .select({ content: schema.libraryFiles.content })
    .from(schema.libraryFiles)
    .where(and(eq(schema.libraryFiles.versionId, versionId), eq(schema.libraryFiles.path, path)))
    .limit(1);
  return row?.content ?? null;
}
