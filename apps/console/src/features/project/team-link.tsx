"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type { Member } from "@/features/console/types";
import type { ProjectRoleOption } from "@/features/org/role-queries";
import { projectRoleNames } from "@/features/project/role-names";
import { TeamListError, teamError, useTeams } from "@/features/org/teams";
import { useOrgKey } from "@/features/shell/workspace";
import { api } from "@/lib/api/client";
import { Button } from "@/ui/button";
import { Field, FormMessage, Select } from "@/ui/form";
import { Link } from "@/ui/link";
import { ListSkeleton } from "@/ui/states";
import { useToast } from "@/ui/toast";

type Props = {
  projectId: string;
  members: Member[];
  inProject: Set<string>;
  roles: ProjectRoleOption[];
  linked: string[];
};

export function TeamLink({ projectId, members, inProject, roles, linked }: Props) {
  const teams = useTeams();
  const [teamId, setTeamId] = useState("");
  const [choice, setChoice] = useState("");
  const orgKey = useOrgKey();
  const client = useQueryClient();
  const toast = useToast();
  const available = teams.data?.filter((item) => !linked.includes(item.id) && item.userIds.length);
  const team = available?.find((item) => item.id === teamId);
  const included = new Set(team?.userIds);
  const people = members.filter((m) => m.status === "active" && included.has(m.id));
  const additions = people.filter((m) => !inProject.has(m.id));
  const keep = people.filter((m) => inProject.has(m.id));
  const role = roles.find((item) => item.id + "/" + item.version === choice);
  const roleName = projectRoleNames(roles);
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: orgKey("projects", projectId) }),
      client.invalidateQueries({ queryKey: orgKey("settings") }),
      client.invalidateQueries({ queryKey: orgKey("events") }),
    ]);
  };
  const link = useMutation({
    mutationFn: () => api.post<{ added: number }>(`/api/console/projects/${encodeURIComponent(projectId)}/teams/link`, {
      teamId, additions: additions.map((person) => person.id), kept: keep.map((person) => person.id),
      role: additions.length && role ? { id: role.id, version: role.version } : null,
    }),
    onSuccess: async ({ added }) => {
      await refresh();
      setTeamId("");
      setChoice("");
      toast.show(added ? `Team linked. Added ${added} to this project.` : "Team linked. Everyone kept their role.");
    },
    onError: async () => { setChoice(""); await refresh(); },
  });

  if (teams.isPending) return <ListSkeleton rows={2} />;
  if (teams.isError) return <TeamListError retry={() => void teams.refetch()} />;
  const linkedNames = teams.data.filter((item) => linked.includes(item.id)).map((item) => item.name);
  const names = (list: Member[]) => list.map((person) => person.email).join(", ");
  return (
    <div className="space-y-4 text-sm text-ink-2 wrap-anywhere">
      {linkedNames.length ? <p><strong>Linked teams</strong> · {linkedNames.join(", ")}</p> : null}
      {available?.length ? (
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (team && people.length === team.userIds.length && (!additions.length || role) && !link.isPending) link.mutate();
        }}>
          <Field label="Organization team">
            {(props) => (
              <Select {...props} value={team?.id ?? ""} disabled={link.isPending} onChange={(event) => {
                setTeamId(event.target.value);
                setChoice("");
                link.reset();
              }}>
                <option value="">Choose a team</option>
                {available.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.userIds.length}</option>)}
              </Select>
            )}
          </Field>
          {team && people.length !== team.userIds.length ? (
            <FormMessage>Membership changed. Refresh this page to review the team.</FormMessage>
          ) : team ? (
            <>
              <div className="space-y-1" aria-live="polite">
                {additions.length ? <p><strong>Adding {additions.length}</strong> · {names(additions)}</p> : null}
                {keep.length ? <p><strong>Keeping their roles ({keep.length})</strong> · {names(keep)}</p> : null}
              </div>
              {additions.length ? (
                <Field label="Project role for new members">
                  {(props) => (
                    <Select {...props} value={role ? choice : ""} disabled={link.isPending || !roles.length}
                      onChange={(event) => setChoice(event.target.value)}>
                      <option value="">{roles.length ? "Choose a role" : "No roles you can assign"}</option>
                      {roles.map((item) => <option key={item.id} value={item.id + "/" + item.version}>{roleName(item)}</option>)}
                    </Select>
                  )}
                </Field>
              ) : null}
              {additions.length && role ? (
                <p><strong>New members get</strong> · {roleName(role)}{role.description ? ` — ${role.description}` : ""}</p>
              ) : null}
              <p>This adds people once. Manage later access changes individually in this project.</p>
              <Button type="submit" variant="primary" loading={link.isPending} disabled={Boolean(additions.length && !role)}>Link team</Button>
            </>
          ) : null}
        </form>
      ) : (
        <p>{teams.data.length ? "No other teams with active members." : "No teams yet."} <Link className="font-medium text-ink underline" href="/org/members#teams">Create a team in Members</Link></p>
      )}
      {link.isError ? <FormMessage>{teamError(link.error)}</FormMessage> : null}
    </div>
  );
}
