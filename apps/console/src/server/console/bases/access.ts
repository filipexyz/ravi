// Bases authorization. See SPEC "Scope And Roles", "Principals", and
// "Ravi Pages". Capabilities derive only from current project access; a view
// admits principals by effective project role, user id, or Pages site.

import type {
  BaseCapabilities,
  BaseProjectRole,
  BaseViewPrincipal,
  BaseViewWritePrincipal,
} from "@/shared/bases/types";
import { isBaseSystemColumn } from "@/shared/bases/operators";
import { PROJECT_ACTIONS, type MemberRole, type ProjectAction } from "@/server/console/authorization";

import type { BasesCaller } from "./context";
import {
  findActiveProjectRole,
  activeMemberIds,
  type BasesExecutor,
} from "./repository";

export type BasesCallerAccess = {
  /** Project actions the caller holds on this project: organization role (every project) plus project role. */
  projectActions: ReadonlySet<string>;
  /** `base.manage`, `base.read_direct`, and `base.write_direct`. */
  manage: boolean;
  userId: string | null;
  /** Caller user is an active member of the base organization right now. */
  activeOrgMember: boolean;
  /** Pages viewer session: only `page_viewer` principals for this site admit. */
  pageSiteId: string | null;
  pageSurface: boolean;
};

/**
 * A view principal's `minRole` is view policy vocabulary; it admits who holds the matching project action. With the
 * default roles this is the old rank (viewer < developer < project_admin).
 */
const MIN_ROLE_ACTION: Record<BaseProjectRole, ProjectAction> = {
  viewer: "project.read",
  developer: "project.write",
  project_admin: "project.admin",
};

/** The project actions held on one project: the organization role's apply everywhere, the project role's here. */
export function effectiveProjectActions(orgRole: MemberRole | null, projectRole: MemberRole | null): ReadonlySet<string> {
  const held = new Set<string>();
  if (orgRole?.scope === "organization") for (const action of PROJECT_ACTIONS) if (orgRole.actions.has(action)) held.add(action);
  if (projectRole?.scope === "project") for (const action of PROJECT_ACTIONS) if (projectRole.actions.has(action)) held.add(action);
  return held;
}

export function holdsMinRole(projectActions: ReadonlySet<string>, minRole: BaseProjectRole) {
  return projectActions.has(MIN_ROLE_ACTION[minRole]);
}

/** Managers hold `base.manage` on the project. Pages viewer sessions never manage. */
export function canManageBases(access: Pick<BasesCallerAccess, "projectActions" | "pageSurface">) {
  return !access.pageSurface && access.projectActions.has("base.manage");
}

export function baseCapabilities(access: Pick<BasesCallerAccess, "manage">): BaseCapabilities {
  return { manage: access.manage, readDirect: access.manage, writeDirect: access.manage };
}

/** Loads the caller's effective project role and current org membership for a project of its organization. */
export async function loadBasesCallerAccess(
  executor: BasesExecutor,
  caller: BasesCaller,
  project: { id: string; organizationId: string },
): Promise<BasesCallerAccess> {
  const pageSurface = caller.surface === "page";
  if (!caller.user) {
    const system = caller.actorType === "system" && caller.source.kind === "system";
    return {
      projectActions: new Set<string>(system ? PROJECT_ACTIONS : []),
      manage: system && !pageSurface,
      userId: null,
      activeOrgMember: false,
      pageSiteId: caller.pageSiteId,
      pageSurface,
    };
  }
  const userId = caller.user.id;
  const [membershipRole, members] = await Promise.all([
    findActiveProjectRole(executor, { projectId: project.id, userId }),
    activeMemberIds(executor, project.organizationId, [userId]),
  ]);
  const activeOrgMember = members.has(userId.toLowerCase());
  const projectActions = activeOrgMember ? effectiveProjectActions(caller.orgRole, membershipRole) : new Set<string>();
  const access = { projectActions, userId, activeOrgMember, pageSiteId: caller.pageSiteId, pageSurface };
  return { ...access, manage: canManageBases(access) };
}

// ---------------------------------------------------------------------------
// View admission

export type StoredViewAccess = {
  read: BaseViewPrincipal[];
  write: {
    principals: BaseViewWritePrincipal[];
    /** Column refs (property ids or `body`). */
    columns: string[];
    create: boolean;
    archive: boolean;
    /** Property id -> stored value or viewer variable. */
    set: Record<string, unknown>;
    allowEscape: boolean;
  };
};

export type ViewAdmission = {
  /** Admitted in any way (read rows, aggregate only, or write). */
  admitted: boolean;
  /** May read rows. */
  read: boolean;
  /** May only read chart data of charts on this view. */
  aggregateOnly: boolean;
  /** Admitted by `access.write.principals` (or manages the base). */
  write: boolean;
  /** Column refs the caller may change (property ids or `body`). */
  writeColumns: string[];
  create: boolean;
  archive: boolean;
  /** Post-images may leave the view filter. */
  allowEscape: boolean;
  /** Keys of `write.set` may be supplied by the caller (managers only). */
  maySupplySetKeys: boolean;
  manage: boolean;
};

export function principalAdmits(
  principal: BaseViewPrincipal | BaseViewWritePrincipal,
  access: Pick<BasesCallerAccess, "projectActions" | "userId" | "activeOrgMember" | "pageSiteId" | "pageSurface">,
): boolean {
  switch (principal.kind) {
    case "project_role":
      return !access.pageSurface && holdsMinRole(access.projectActions, principal.minRole);
    case "user":
      return (
        !access.pageSurface &&
        access.activeOrgMember &&
        access.userId !== null &&
        access.userId.toLowerCase() === principal.userId.toLowerCase()
      );
    case "page_viewer":
      return access.pageSurface && access.pageSiteId !== null && access.pageSiteId.toLowerCase() === principal.siteId.toLowerCase();
    default:
      return false;
  }
}

/**
 * What the caller may do through a view. Managers (outside Pages) read and
 * write every projected non-system column, create, archive, and escape.
 * Everyone else is admitted by the view's principals only. `readOnlyRefs`
 * (agent columns) are never writable through a view.
 */
export function computeViewAdmission(
  stored: { columns: readonly string[]; access: StoredViewAccess },
  access: BasesCallerAccess,
  readOnlyRefs: ReadonlySet<string> = new Set(),
): ViewAdmission {
  if (access.manage) {
    return {
      admitted: true,
      read: true,
      aggregateOnly: false,
      write: true,
      writeColumns: stored.columns.filter((ref) => !isBaseSystemColumn(ref) && !readOnlyRefs.has(ref)),
      create: true,
      archive: true,
      allowEscape: true,
      maySupplySetKeys: true,
      manage: true,
    };
  }
  const readers = stored.access.read.filter((principal) => principalAdmits(principal, access));
  const read = readers.some((principal) => (principal.mode ?? "rows") === "rows");
  const aggregateOnly = !read && readers.length > 0;
  const write = stored.access.write.principals.some((principal) => principalAdmits(principal, access));
  const projected = new Set(stored.columns);
  const setKeys = new Set(Object.keys(stored.access.write.set));
  const writeColumns = write
    ? stored.access.write.columns.filter(
        (ref) => projected.has(ref) && !isBaseSystemColumn(ref) && !setKeys.has(ref) && !readOnlyRefs.has(ref),
      )
    : [];
  return {
    admitted: read || aggregateOnly || write,
    read,
    aggregateOnly,
    write,
    writeColumns,
    create: write && stored.access.write.create,
    archive: write && stored.access.write.archive,
    allowEscape: stored.access.write.allowEscape,
    maySupplySetKeys: false,
    manage: false,
  };
}
