"use client";

import { Lock } from "lucide-react";
import { useState } from "react";

import type { Member } from "@/features/console/types";
import { Button } from "@/ui/button";
import { Field, FormMessage, Select } from "@/ui/form";
import { Dialog } from "@/ui/overlay";
import { Notice } from "@/ui/states";
import { useToast } from "@/ui/toast";
import { memberErrorMessage } from "./labels";
import { MemberProjectsEditor } from "./member-projects-dialog";
import { useUpsertMember } from "./queries";
import type { OrgRole } from "./role-queries";

// One question per person: what can they reach?
//
// - Whole organization: their organization role opens every project (it holds `project.read`); they pick which one.
// - Selected projects: their organization role opens no project, and each project they're added to gives them a
//   project role there. The organization role for this is the default `viewer` role: it opens no project, and
//   #171/#172 isolate a viewer to the projects they were added to. A member already on another role that opens no
//   project (billing, or a custom one) stays on it.
//
// The server decides as before; this only shapes the choice.

export type Access = "organization" | "projects";

/** The organization role a "Selected projects" member gets. */
export const SELECTED_PROJECTS_ROLE = "viewer";

export function reachesAllProjects(role: Pick<OrgRole, "actions"> | undefined) {
  return Boolean(role?.actions.includes("project.read"));
}

/**
 * Why "Selected projects" can't be offered, or null when it can. It relies on the role it gives (the default viewer
 * role) opening no project: if an owner edited that role to open projects, the choice would not keep its promise.
 */
export function selectedProjectsBlocked(roles: OrgRole[]): string | null {
  const projectRole = roles.find((role) => role.key === SELECTED_PROJECTS_ROLE);
  if (!projectRole) return "This organization has no Viewer role to limit someone to projects.";
  if (reachesAllProjects(projectRole)) {
    return `The ${projectRole.label} role opens every project, so it can't limit someone to selected projects. Remove "Open every project" from it in Roles.`;
  }
  if (!projectRole.assignable) return `You can't give the ${projectRole.label} role.`;
  return null;
}

/** "Whole organization · Admin", or "3 projects" (with the role's name when it isn't the plain one). */
export function accessSummary(member: Member, role: OrgRole | undefined) {
  const label = role?.label ?? member.roleLabel;
  if (role ? reachesAllProjects(role) : true) return `Whole organization · ${label}`;
  const count = member.projects?.length ?? 0;
  const projects = count === 0 ? "No projects" : count === 1 ? "1 project" : `${count} projects`;
  return member.role === SELECTED_PROJECTS_ROLE ? projects : `${projects} · ${label}`;
}

/** The radio choice plus, for the whole organization, which role. Used to invite and to add someone. */
export function AccessChoice({
  access,
  onAccess,
  onRole,
  role,
  roles,
  selectedProjectsHint,
}: {
  access: Access;
  onAccess: (access: Access) => void;
  onRole: (key: string) => void;
  role: string;
  roles: OrgRole[];
  selectedProjectsHint: string;
}) {
  const wholeRoles = roles.filter((item) => reachesAllProjects(item) && item.assignable);
  const blocked = selectedProjectsBlocked(roles);
  const current = roles.find((item) => item.key === role);
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-sm font-medium text-ink">Access</legend>
      <label className="flex items-start gap-2 text-sm text-ink">
        <input
          checked={access === "organization"}
          className="mt-0.5 size-4 accent-[var(--rv-ink)]"
          name="access"
          onChange={() => onAccess("organization")}
          type="radio"
        />
        <span>
          Whole organization
          <span className="block text-[13px] text-ink-3">Every project, now and future.</span>
        </span>
      </label>
      {access === "organization" ? (
        <div className="pl-6">
          <Field hint={current?.description || undefined} label="Role">
            {(props) => (
              <Select {...props} onChange={(event) => onRole(event.target.value)} value={role}>
                {wholeRoles.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
      ) : null}
      <label className="flex items-start gap-2 text-sm text-ink">
        <input
          checked={access === "projects"}
          className="mt-0.5 size-4 accent-[var(--rv-ink)]"
          disabled={Boolean(blocked) && access !== "projects"}
          name="access"
          onChange={() => onAccess("projects")}
          type="radio"
        />
        <span>
          Selected projects
          <span className="block text-[13px] text-ink-3">{blocked ?? selectedProjectsHint}</span>
        </span>
      </label>
    </fieldset>
  );
}

/** The role key that goes with an access choice. */
export function roleForAccess(access: Access, wholeRole: string) {
  return access === "projects" ? SELECTED_PROJECTS_ROLE : wholeRole;
}

/**
 * Where a new whole-organization choice starts: the most limited default role the viewer may give (custom roles are
 * picked on purpose, not by default), else the most limited one.
 */
export function defaultWholeRole(roles: OrgRole[]) {
  const options = roles.filter((role) => reachesAllProjects(role) && role.assignable && !role.fixed);
  const smallest = (list: OrgRole[]) => [...list].sort((a, b) => a.actions.length - b.actions.length)[0]?.key;
  return smallest(options.filter((role) => role.system)) ?? smallest(options) ?? "";
}

/** "Access for Ana": choose whole organization (and the role) or selected projects (and the projects). */
export function AccessDialog({
  currentUserId,
  lockReason,
  member,
  onClose,
  roles,
}: {
  currentUserId: string;
  lockReason?: string;
  member: Member | null;
  onClose: () => void;
  roles: OrgRole[];
}) {
  if (!member) return null;
  return (
    <AccessDialogBody
      currentUserId={currentUserId}
      key={member.id}
      lockReason={lockReason}
      member={member}
      onClose={onClose}
      roles={roles}
    />
  );
}

function AccessDialogBody({
  currentUserId,
  lockReason,
  member,
  onClose,
  roles,
}: {
  currentUserId: string;
  lockReason?: string;
  member: Member;
  onClose: () => void;
  roles: OrgRole[];
}) {
  const toast = useToast();
  const upsert = useUpsertMember();
  const currentRole = roles.find((role) => role.key === member.role);
  const savedAccess: Access = currentRole && !reachesAllProjects(currentRole) ? "projects" : "organization";
  const [access, setAccess] = useState<Access>(savedAccess);
  const [wholeRole, setWholeRole] = useState(savedAccess === "organization" ? member.role : defaultWholeRole(roles));
  const isSelf = member.id === currentUserId;
  const name = member.name || member.email;
  // Staying on "Selected projects" keeps the member's current project-only role (billing, a custom one).
  const nextRole = access === "projects" && savedAccess === "projects" ? member.role : roleForAccess(access, wholeRole);
  const changed = nextRole !== member.role;
  const nextLabel = roles.find((role) => role.key === nextRole)?.label ?? nextRole;

  const save = () =>
    upsert.mutate(
      { email: member.email, role: nextRole },
      {
        onSuccess: () => {
          toast.show(
            access === "projects"
              ? `${name} now sees only the projects you choose.`
              : `${name} now has the whole organization as ${nextLabel}.`,
          );
          if (isSelf) window.location.reload();
          else if (access === "organization") onClose();
        },
      },
    );

  if (lockReason) {
    return (
      <Dialog
        description={lockReason}
        footer={
          <Button onClick={onClose} variant="primary">
            Close
          </Button>
        }
        onClose={onClose}
        open
        title={`Access for ${name}`}
      >
        <p className="inline-flex items-center gap-1.5 text-sm text-ink-2">
          <Lock className="text-ink-3" size={12} />
          {accessSummary(member, currentRole)}
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      className="max-w-xl"
      footer={
        <>
          <Button onClick={onClose} variant="ghost">
            {changed ? "Cancel" : "Done"}
          </Button>
          {changed ? (
            <Button loading={upsert.isPending} onClick={save} variant={isSelf ? "danger" : "primary"}>
              {access === "projects" ? "Limit to selected projects" : "Save"}
            </Button>
          ) : null}
        </>
      }
      onClose={onClose}
      open
      title={`Access for ${name}`}
    >
      <div className="space-y-4">
        <AccessChoice
          access={access}
          onAccess={setAccess}
          onRole={setWholeRole}
          role={wholeRole}
          roles={roles}
          selectedProjectsHint="Only the projects you add below, with a role in each."
        />
        {access === "projects" ? (
          savedAccess === "projects" ? (
            <MemberProjectsEditor member={member} />
          ) : (
            <Notice tone="info">
              Save first: {name} then stops seeing every project, and you add the projects they should see here.
            </Notice>
          )
        ) : null}
        {isSelf && changed ? <Notice tone="warn">This changes your own access, right away.</Notice> : null}
        {upsert.isError ? <FormMessage>{memberErrorMessage(upsert.error)}</FormMessage> : null}
      </div>
    </Dialog>
  );
}
