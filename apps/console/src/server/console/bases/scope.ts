// Request scope for Bases: the project (resolved only through
// `findAccessibleProjectRecord`), the base (loaded by the caller organization
// and that project), its properties, and the caller's access.

import { and, eq, or } from "drizzle-orm";

import { findAccessibleProjectRecord, type ProjectAccessWorkspace } from "@/server/console/project-access";
import { isUuidRef } from "@/server/console/ref";
import type { BaseProperty } from "@/shared/bases/types";

import { baseCapabilities, computeViewAdmission, loadBasesCallerAccess, type BasesCallerAccess } from "./access";
import { createBaseColumnResolver, type BaseCompileContext } from "./compiler";
import { basesCallerViewer, type BasesCaller } from "./context";
import { baseArchived, notFound } from "./errors";
import {
  findBaseRecord,
  listBaseRecords,
  loadPropertyRecords,
  loadViewRecords,
  type BaseProjectRecord,
  type BaseRecord,
  type BasesExecutor,
} from "./repository";
import { propertyFromRecord } from "./serialize";
import { parseStoredView } from "./view-model";
import { db, schema } from "@/server/db";
import { noRole } from "@/server/console/authorization";

export type BasesProjectScope = {
  caller: BasesCaller;
  project: BaseProjectRecord;
  access: BasesCallerAccess;
  /** Project archived: every base in it is read-only. */
  projectReadOnly: boolean;
  /**
   * Set when the caller has no project read and entered because a view names
   * them (`{kind: "user"}` principal): only these bases resolve. Null with
   * project read.
   */
  namedViewBaseIds: ReadonlySet<string> | null;
};

export type BaseScope = BasesProjectScope & {
  base: BaseRecord;
  /** All properties, including soft-deleted ones, in position order. */
  properties: BaseProperty[];
  propertiesById: Map<string, BaseProperty>;
  /** Base or project archived. */
  readOnly: boolean;
  now: Date;
};

/** Workspace shape `findAccessibleProjectRecord` needs, built from a caller. */
export function projectAccessWorkspaceForCaller(caller: BasesCaller): ProjectAccessWorkspace | null {
  if (!caller.user) return null;
  return {
    user: { id: caller.user.id },
    organization: { id: caller.organizationId },
    membership: { role: caller.orgRole ?? noRole(caller.organizationId) },
  };
}

/**
 * Resolves the project with project read access, in the caller organization.
 * Anything else (missing, other organization, deleted) is `404 not_found`.
 */
export async function resolveBasesProject(input: {
  caller: BasesCaller;
  workspace: ProjectAccessWorkspace | null;
  projectRef: string;
  executor?: BasesExecutor;
}): Promise<BasesProjectScope> {
  const workspace = input.workspace ?? projectAccessWorkspaceForCaller(input.caller);
  if (!workspace || workspace.organization.id !== input.caller.organizationId) notFound();
  const ref = input.projectRef.trim();
  if (!ref) notFound();
  const executor = input.executor ?? db;
  const project = await findAccessibleProjectRecord(workspace, ref, "read");
  if (!project) return resolveThroughNamedViews({ caller: input.caller, ref, executor });
  if (project.organizationId !== input.caller.organizationId || project.status === "deleted") notFound();
  const access = await loadBasesCallerAccess(executor, input.caller, project);
  return { caller: input.caller, project, access, projectReadOnly: project.status !== "active", namedViewBaseIds: null };
}

/**
 * A member without project read enters the Bases surface of a project only
 * when an active view of an active base names them (`{kind: "user"}` read or
 * write principal). They resolve only those bases, see only the views that
 * admit them, never manage, and get nothing else of the project. Anything else
 * is the same `404 not_found` as a project they cannot read.
 */
async function resolveThroughNamedViews(input: { caller: BasesCaller; ref: string; executor: BasesExecutor }): Promise<BasesProjectScope> {
  const { caller, ref, executor } = input;
  if (!caller.user || caller.surface === "page") notFound();
  const project = await findOrganizationProject(executor, caller.organizationId, ref);
  if (!project || project.status === "deleted") notFound();
  const access = await loadBasesCallerAccess(executor, caller, project);
  if (!access.activeOrgMember || access.manage || access.projectActions.has("project.read")) notFound();
  const bases = (await listBaseRecords(executor, { organizationId: caller.organizationId, projectId: project.id })).filter(
    (base) => base.status === "active",
  );
  const views = await loadViewRecords(executor, bases.map((base) => base.id));
  const admitted = new Set<string>();
  for (const view of views) {
    if (!admitted.has(view.baseId) && computeViewAdmission(parseStoredView(view), access).admitted) admitted.add(view.baseId);
  }
  if (!admitted.size) notFound();
  return { caller, project, access, projectReadOnly: project.status !== "active", namedViewBaseIds: admitted };
}

/** The project by id or slug in the organization, without an access check. Only for `resolveThroughNamedViews`. */
async function findOrganizationProject(executor: BasesExecutor, organizationId: string, ref: string): Promise<BaseProjectRecord | null> {
  const refPredicate = isUuidRef(ref) ? or(eq(schema.projects.id, ref), eq(schema.projects.slug, ref)) : eq(schema.projects.slug, ref);
  const [project] = await executor
    .select()
    .from(schema.projects)
    .where(and(eq(schema.projects.organizationId, organizationId), refPredicate))
    .limit(1);
  return project ?? null;
}


/** Loads a base of the project by uuid or slug, with its properties. */
export async function resolveBaseScope(
  projectScope: BasesProjectScope,
  baseRef: string,
  executor: BasesExecutor = db,
): Promise<BaseScope> {
  const base = await findBaseRecord(executor, {
    organizationId: projectScope.caller.organizationId,
    projectId: projectScope.project.id,
    ref: baseRef,
  });
  if (!base || base.organizationId !== projectScope.caller.organizationId) notFound();
  if (projectScope.namedViewBaseIds && !projectScope.namedViewBaseIds.has(base.id)) notFound();
  // Archived bases are retired for everyone but managers.
  if (base.status !== "active" && !projectScope.access.manage) notFound();
  const records = await loadPropertyRecords(executor, base.id);
  return buildBaseScope(projectScope, base, records.map(propertyFromRecord));
}

export function buildBaseScope(projectScope: BasesProjectScope, base: BaseRecord, properties: BaseProperty[]): BaseScope {
  return {
    ...projectScope,
    base,
    properties,
    propertiesById: new Map(properties.map((property) => [property.id, property])),
    readOnly: projectScope.projectReadOnly || base.status !== "active",
    now: new Date(),
  };
}

export function scopeCapabilities(scope: BasesProjectScope) {
  return baseCapabilities(scope.access);
}

export function activeProperties(scope: BaseScope) {
  return scope.properties.filter((property) => !property.deletedAt);
}

/** Compile context over the base; `allowed` restricts columns (a view projection). */
export function compileContext(scope: BaseScope, options: { allowed?: Iterable<string> | null } = {}): BaseCompileContext {
  return {
    baseId: scope.base.id,
    timezone: scope.base.timezone,
    now: scope.now,
    viewer: basesCallerViewer(scope.caller, scope.base.organizationId),
    resolve: createBaseColumnResolver(scope.properties, { allowed: options.allowed ?? null }),
  };
}

export function assertWritable(scope: BaseScope) {
  if (scope.readOnly) baseArchived();
}
