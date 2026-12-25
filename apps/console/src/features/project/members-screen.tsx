"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { roleLabel, useWorkspace } from "@/features/shell/workspace";
import { useOrgSettings } from "@/features/org/queries";
import {
  roleErrorMessage,
  useProjectMembers,
  useProjectMembership,
  useProjectRoles,
} from "@/features/org/role-queries";
import { ApiError } from "@/lib/api/client";
import { Button, IconButton } from "@/ui/button";
import { Field, FormMessage, Input, Select } from "@/ui/form";
import { Panel } from "@/ui/layout";
import { ErrorState, ListSkeleton } from "@/ui/states";
import { useToast } from "@/ui/toast";
import { projectRoleNames } from "./role-names";
import { TeamLink } from "./team-link";
import { SettingsFrame } from "./settings-frame";

export function MembersScreen({ projectId }: { projectId: string }) {
  return (
    <SettingsFrame projectRef={projectId} tab="members">
      {(project) => <Members key={project.id} projectId={project.id} />}
    </SettingsFrame>
  );
}

function Members({ projectId }: { projectId: string }) {
  const { organization } = useWorkspace();
  const toast = useToast();
  const members = useProjectMembers(projectId);
  const roles = useProjectRoles(projectId);
  // The organization's member list, to pick whom to add (readable by people who manage members).
  const organizationMembers = useOrgSettings();
  // Without the organization's member list (no right to read it), the person is named by email.
  const byEmail = organizationMembers.isError;
  const { remove, upsert } = useProjectMembership();
  const [mode, setMode] = useState<"Person" | "Team">("Person");
  const linked = roles.data?.linkedTeamIds;
  const directory = organizationMembers.isSuccess && organizationMembers.data.canManageMembers
    ? organizationMembers.data.members : null;
  const showTeams = directory && roles.isSuccess && linked != null;
  const [userRef, setUserRef] = useState("");
  const [chosenRole, setRole] = useState("");
  const [error, setError] = useState<string | null>(null);

  const roleOptions = roles.data?.roles ?? [];
  const roleName = projectRoleNames(roleOptions);
  const assignable = roleOptions.filter((role) => role.assignable);
  const role = chosenRole || assignable[0]?.key || "";
  const inProject = new Set((members.data ?? []).map((member) => member.userId));
  const candidates = (organizationMembers.data?.members ?? []).filter(
    (member) => member.status === "active" && !inProject.has(member.id),
  );
  const fail = (err: unknown) => setError(roleErrorMessage(err));

  if (members.isLoading) return <ListSkeleton />;
  if (members.isError) {
    return (
      <ErrorState
        error={members.error}
        onRetry={() => void members.refetch()}
        role={organization.roleLabel}
        title="Members couldn't load"
      />
    );
  }

  return (
    <div className="max-w-[720px] space-y-6">
      <Panel padded>
        {showTeams ? (
          <div role="group" aria-label="Add to project" className="mb-4 flex gap-1">
            {(["Person", "Team"] as const).map((label) => (
              <Button key={label} aria-pressed={mode === label} size="sm"
                variant={mode === label ? "primary" : "ghost"}
                className="transition-none"
                onClick={() => { setMode(label); setUserRef(""); setError(null); }}>
                {label}
              </Button>
            ))}
          </div>
        ) : null}
        {roles.isError ? (
          <div className="mb-4 flex flex-wrap items-center gap-2 text-sm text-ink-2">
            <span role="alert">Couldn&apos;t load project roles.</span>
            <Button size="sm" onClick={() => void roles.refetch()}>Try again</Button>
          </div>
        ) : null}
        {showTeams && mode === "Team" ? (
          <TeamLink projectId={projectId} linked={linked} roles={assignable}
            inProject={inProject} members={directory} />
        ) : (
          <>
            <p className="mb-4 text-sm text-ink-2">
              People added here get the project role you pick, on this project only. Their organization role still applies:
              a role that opens every project already reaches this one.
            </p>
            {candidates.length || byEmail ? (
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!userRef || !role) return;
                  upsert.mutate(
                    { projectId, role, userRef, intent: "add" },
                    {
                      // The person chosen may be in the project by now: drop the stale choice, the list reloads.
                      onError: (err) => {
                        // Name who it was: the choice is cleared and they move from the picker to the list.
                        const chosen = candidates.find((member) => member.id === userRef)?.email ?? userRef;
                        setUserRef("");
                        setError(err instanceof ApiError && err.code === "project_member_exists"
                          ? `${chosen} is already in this project. Their role was not changed; change it in the list below if needed.`
                          : roleErrorMessage(err));
                      },
                      onSuccess: () => {
                        setUserRef("");
                        setError(null);
                        toast.show("Added to the project.");
                      },
                    },
                  );
                }}
              >
                <Field className="min-w-[240px] flex-1" label={byEmail ? "Email of an organization member" : "Person"}>
                  {(props) =>
                    byEmail ? (
                      <Input
                        {...props}
                        onChange={(event) => setUserRef(event.target.value.trim())}
                        type="email"
                        value={userRef}
                      />
                    ) : (
                      <Select {...props} onChange={(event) => setUserRef(event.target.value)} value={userRef}>
                        <option value="">Choose a member of the organization</option>
                        {candidates.map((member) => (
                          <option key={member.id} value={member.id}>
                            {member.name && member.name !== member.email
                              ? `${member.name} (${member.email})`
                              : member.email}
                          </option>
                        ))}
                      </Select>
                    )
                  }
                </Field>
                <Field label="Role in this project">
                  {(props) => (
                    <Select
                      {...props}
                      disabled={!assignable.length}
                      onChange={(event) => setRole(event.target.value)}
                      value={role}
                    >
                      {assignable.map((option) => (
                        <option key={option.key} value={option.key}>
                          {roleName(option)}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
                <Button disabled={!userRef || !role} icon={Plus} loading={upsert.isPending} type="submit">
                  Add
                </Button>
              </form>
            ) : organizationMembers.isSuccess ? (
              <p className="text-sm text-ink-3">Everyone in the organization is already in this project.</p>
            ) : null}
          </>
        )}
        {error ? <div className="mt-3"><FormMessage>{error}</FormMessage></div> : null}
      </Panel>

      <Panel>
        {members.data && members.data.length ? (
          <ul className="divide-y divide-line">
            {members.data.map((member) => (
              <li className="flex flex-wrap items-center gap-3 px-4 py-3" key={member.userId}>
                <div className="min-w-0 basis-full sm:flex-1">
                  <div className="truncate text-sm text-ink">{member.displayName || member.email}</div>
                  <div className="truncate text-xs text-ink-3">
                    {member.email} · organization: {member.organizationRoleLabel || roleLabel(member.organizationRole)}
                  </div>
                </div>
                <Select
                  aria-label={`Role of ${member.email}`}
                  className="h-8 w-[160px] text-[13px]"
                  disabled={upsert.isPending}
                  onChange={(event) =>
                    upsert.mutate(
                      {
                        projectId,
                        role: event.target.value,
                        userRef: member.userId,
                        intent: "change",
                      },
                      { onError: fail, onSuccess: () => setError(null) },
                    )
                  }
                  value={member.role}
                >
                  {(roleOptions.length
                    ? roleOptions
                    : [
                        {
                          key: member.role,
                          label: member.roleLabel,
                          description: "",
                          assignable: true,
                        },
                      ]
                  ).map((option) => (
                    <option
                      disabled={!option.assignable && option.key !== member.role}
                      key={option.key}
                      value={option.key}
                    >
                      {roleName(option)}
                    </option>
                  ))}
                </Select>
                <IconButton
                  className="text-ink-3 hover:text-err"
                  disabled={remove.isPending}
                  icon={Trash2}
                  label={`Remove ${member.email} from the project`}
                  onClick={() =>
                    remove.mutate(
                      { projectId, userRef: member.userId },
                      { onError: fail, onSuccess: () => setError(null) },
                    )
                  }
                  size="sm"
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-6 text-sm text-ink-2">No one has been added to this project yet.</p>
        )}
      </Panel>
    </div>
  );
}
