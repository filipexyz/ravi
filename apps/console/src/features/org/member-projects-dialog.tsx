"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import type { Member } from "@/features/console/types";
import { useWorkspace } from "@/features/shell/workspace";
import { Button, IconButton } from "@/ui/button";
import { Field, FormMessage, Select } from "@/ui/form";
import { projectRoleNames } from "@/features/project/role-names";
import { roleErrorMessage, useProjectMembership, useProjectRoles } from "./role-queries";

/**
 * The projects one member was added to, with their role in each: change the role, take them out, add them to another
 * project. Each change applies right away.
 */
export function MemberProjectsEditor({ member }: { member: Member }) {
  const { projects } = useWorkspace();
  const { remove, upsert } = useProjectMembership();
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ projectId: string; role: string }>({ projectId: "", role: "" });
  const memberProjects = member.projects ?? [];
  const inProject = new Set(memberProjects.map((project) => project.projectId));
  const available = projects.filter((project) => !inProject.has(project.id));
  const addRoles = useProjectRoles(adding.projectId || null);
  const fail = (err: unknown) => setError(roleErrorMessage(err));
  const busy = upsert.isPending || remove.isPending;

  return (
    <div className="space-y-3">
      {memberProjects.length ? (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {memberProjects.map((project) => (
            <MemberProjectRow
              disabled={busy}
              key={project.projectId}
              member={member}
              onRemove={() =>
                remove.mutate(
                  { projectId: project.projectId, userRef: member.id },
                  { onError: fail, onSuccess: () => setError(null) },
                )
              }
              onRole={(role) =>
                upsert.mutate(
                  { projectId: project.projectId, userRef: member.id, role, intent: "change" },
                  { onError: fail, onSuccess: () => setError(null) },
                )
              }
              project={project}
            />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-ink-3">No projects yet: they don&apos;t see any project until you add one.</p>
      )}

      {available.length ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!adding.projectId || !adding.role) return;
            upsert.mutate(
              { projectId: adding.projectId, userRef: member.id, role: adding.role, intent: "add" },
              {
                // They may be in that project by now: drop the stale choice, the lists reload.
                onError: (err) => { setAdding({ projectId: "", role: "" }); fail(err); },
                onSuccess: () => {
                  setError(null);
                  setAdding({ projectId: "", role: "" });
                },
              },
            );
          }}
        >
          <Field className="min-w-[180px] flex-1" label="Add a project">
            {(props) => (
              <Select
                {...props}
                onChange={(event) => setAdding({ projectId: event.target.value, role: "" })}
                value={adding.projectId}
              >
                <option value="">Choose a project</option>
                {available.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field className="min-w-[150px]" label="Role there">
            {(props) => (
              <Select
                {...props}
                disabled={!adding.projectId || addRoles.isPending}
                onChange={(event) => setAdding((current) => ({ ...current, role: event.target.value }))}
                value={adding.role}
              >
                <option value="">{adding.projectId && addRoles.isPending ? "Loading…" : "Choose a role"}</option>
                {(addRoles.data?.roles ?? []).map((role, _index, all) => (
                  <option disabled={!role.assignable} key={role.key} value={role.key}>
                    {projectRoleNames(all)(role)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Button
            disabled={!adding.projectId || !adding.role}
            icon={Plus}
            loading={upsert.isPending}
            type="submit"
            variant="secondary"
          >
            Add
          </Button>
        </form>
      ) : null}
      {error ? <FormMessage>{error}</FormMessage> : null}
    </div>
  );
}

function MemberProjectRow({
  disabled,
  member,
  onRemove,
  onRole,
  project,
}: {
  disabled: boolean;
  member: Member;
  onRemove: () => void;
  onRole: (role: string) => void;
  project: NonNullable<Member["projects"]>[number];
}) {
  const roles = useProjectRoles(project.projectId);
  const options = roles.data?.roles ?? [
    { key: project.role, label: project.roleLabel, description: "", assignable: true },
  ];
  const roleName = projectRoleNames(options);
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-sm text-ink">{project.projectName}</span>
      <Select
        aria-label={`${member.name || member.email}'s role in ${project.projectName}`}
        className="h-8 w-[150px] text-[13px]"
        disabled={disabled}
        onChange={(event) => onRole(event.target.value)}
        value={project.role}
      >
        {options.map((role) => (
          <option disabled={!role.assignable && role.key !== project.role} key={role.key} value={role.key}>
            {roleName(role)}
          </option>
        ))}
      </Select>
      <IconButton
        className="text-ink-3 hover:text-err"
        disabled={disabled}
        icon={Trash2}
        label={`Remove from ${project.projectName}`}
        onClick={onRemove}
        size="sm"
      />
    </li>
  );
}
