"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ApiError, api } from "@/lib/api/client";
import { useOrgKey } from "@/features/shell/workspace";

/** A role of the organization, as `GET /api/console/settings/roles` returns it. */
export type OrgRole = {
  id: string;
  scope: "organization" | "project";
  key: string;
  label: string;
  description: string;
  actions: string[];
  system: boolean;
  /** The owner role: holds every action, cannot be edited or deleted. */
  fixed: boolean;
  version: number;
  /** People holding the role, each counted once. */
  members: number;
  /** Projects the role is given on (project roles only; 0 for an organization role). */
  projects: number;
  /** Whether the viewer may give this role to someone. */
  assignable: boolean;
};

/** A project role offered on one project (`GET /api/console/projects/:id/roles`). */
export type ProjectRoleOption = {
  id: string;
  version: number;
  key: string;
  label: string;
  description: string;
  assignable: boolean;
};

/** Project membership as the project members routes return it. */
export type ProjectMember = {
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
  roleLabel: string;
  organizationRole: string;
  organizationRoleLabel: string;
};

function noRetryOn4xx(failureCount: number, error: unknown) {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 2;
}

/** The organization's roles (callers who manage members). */
export function useOrgRoles(options: { enabled?: boolean } = {}) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled: options.enabled ?? true,
    queryFn: () => api.get<{ roles: OrgRole[] }>("/api/console/settings/roles"),
    queryKey: orgKey("settings", "roles"),
    retry: noRetryOn4xx,
  });
}

function useAfterRoleChange() {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  return async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orgKey("settings", "roles") }),
      queryClient.invalidateQueries({ queryKey: orgKey("settings", "org") }),
      queryClient.invalidateQueries({ queryKey: orgKey("events") }),
    ]);
  };
}

export type RoleDraft = {
  scope: "organization" | "project";
  key: string;
  label: string;
  description: string;
  actions: string[];
};

export function useCreateRole() {
  const after = useAfterRoleChange();
  return useMutation({
    mutationFn: (input: RoleDraft) => api.post<{ role: OrgRole }>("/api/console/settings/roles/create", input),
    onSuccess: after,
  });
}

export type RoleUpdate = {
  roleId: string;
  expectedVersion: number;
  label?: string;
  description?: string;
  actions?: string[];
  confirm?: { gained: string[]; lost: string[] };
};

/** What the server asks to confirm before a role's actions change. */
export type RoleChangeConfirmation = {
  gained: string[];
  lost: string[];
  members: number;
  version: number;
};

/**
 * "3 people" for an organization role; "2 people · 5 projects" for a project role, so the number says how many
 * people hold it and where, not how many (person, project) pairs exist.
 */
export function roleUseText(role: Pick<OrgRole, "scope" | "members" | "projects">): string {
  const people = role.members === 1 ? "1 person" : `${role.members} people`;
  if (role.scope !== "project" || role.projects === 0) return people;
  return `${people} · ${role.projects === 1 ? "1 project" : `${role.projects} projects`}`;
}

export function confirmationOf(error: unknown): RoleChangeConfirmation | null {
  if (!(error instanceof ApiError) || error.code !== "confirmation_required") return null;
  const details = (error.extra.body as { details?: RoleChangeConfirmation } | undefined)?.details;
  return details && Array.isArray(details.gained) && Array.isArray(details.lost) ? details : null;
}

export function useUpdateRole() {
  const after = useAfterRoleChange();
  return useMutation({
    mutationFn: (input: RoleUpdate) => api.post<{ role: OrgRole }>("/api/console/settings/roles/update", input),
    onSuccess: after,
  });
}

export function useDeleteRole() {
  const after = useAfterRoleChange();
  return useMutation({
    mutationFn: (input: { roleId: string; expectedVersion: number }) =>
      api.post<{ deleted: boolean }>("/api/console/settings/roles/delete", input),
    onSuccess: after,
  });
}

const projectPath = (projectId: string) => `/api/console/projects/${encodeURIComponent(projectId)}`;

/** Project roles offered on a project; `enabled` lets a dialog load them only once a project is chosen. */
export function useProjectRoles(projectId: string | null) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled: Boolean(projectId),
    queryFn: () => api.get<{ roles: ProjectRoleOption[]; linkedTeamIds: string[] | null }>(`${projectPath(projectId ?? "")}/roles`),
    queryKey: orgKey("projects", projectId, "roles"),
    retry: noRetryOn4xx,
  });
}

export function useProjectMembers(projectId: string) {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<ProjectMember[]>(`${projectPath(projectId)}/members`),
    queryKey: orgKey("projects", projectId, "members", "project-members"),
    retry: noRetryOn4xx,
  });
}

/** Add someone to a project, change their project role, or take them out. Refreshes the project and the members list. */
export function useProjectMembership() {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const refresh = async (projectId: string, data: ProjectMember[]) => {
    queryClient.setQueryData(orgKey("projects", projectId, "members", "project-members"), data);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orgKey("settings", "org") }),
      queryClient.invalidateQueries({ queryKey: orgKey("events") }),
    ]);
  };
  const upsert = useMutation({
    mutationFn: (input: { projectId: string; userRef: string; role: string; intent: "add" | "change" }) =>
      api.post<ProjectMember[]>(`${projectPath(input.projectId)}/members/upsert`, {
        userRef: input.userRef,
        role: input.role,
        intent: input.intent,
      }),
    onSuccess: (data, input) => refresh(input.projectId, data),
    // A conflict means the project changed under this screen: reload its members so the choice is made on what is there.
    onError: (error, input) => {
      if (error instanceof ApiError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: orgKey("projects", input.projectId) });
        void queryClient.invalidateQueries({ queryKey: orgKey("settings", "org") });
      }
    },
  });
  const remove = useMutation({
    mutationFn: (input: { projectId: string; userRef: string }) =>
      api.post<ProjectMember[]>(`${projectPath(input.projectId)}/members/remove`, { userRef: input.userRef }),
    onSuccess: (data, input) => refresh(input.projectId, data),
  });
  return { upsert, remove };
}

export function roleErrorMessage(error: unknown) {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : "Something went wrong.";
  switch (error.code) {
    case "role_key_taken":
      return "A role with this name already exists. Pick another name.";
    case "version_conflict":
      return "Someone changed this role meanwhile. Close and open it again.";
    case "owner_role_fixed":
      return "The owner role always holds everything and can't be changed.";
    case "default_role_not_deletable":
      return "Default roles can be edited but not deleted.";
    case "role_in_use":
      return "Someone still has this role, or an invite uses it. Move them to another role first.";
    case "owner_required":
    case "forbidden":
      return "Only owners can create, edit or delete roles.";
    case "role_exceeds_caller":
      return "You can only give a role whose permissions you have yourself.";
    case "member_not_found":
      return "That person isn't an active member of the organization.";
    case "project_member_changed":
      return "This person's project access changed meanwhile. Review it and try again.";
    case "project_member_exists":
      return "This person is already in the project. Their role was not changed; change it in the list below if needed.";
    case "validation_failed":
      return error.extra.fieldErrors ? Object.values(error.extra.fieldErrors).join(" ") : "Check the fields.";
    default:
      return error.message;
  }
}
