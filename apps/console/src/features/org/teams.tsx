"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";

import type { Member } from "@/features/console/types";
import { useOrgKey } from "@/features/shell/workspace";
import { api, ApiError } from "@/lib/api/client";
import { Button } from "@/ui/button";
import { Field, FormMessage, Input } from "@/ui/form";
import { Panel, Section } from "@/ui/layout";
import { Dialog } from "@/ui/overlay";
import { ListSkeleton } from "@/ui/states";
import { useToast } from "@/ui/toast";

type Team = { id: string; name: string; userIds: string[] };

export function useTeams() {
  const orgKey = useOrgKey();
  return useQuery({
    queryKey: orgKey("settings", "teams"),
    queryFn: () => api.get<Team[]>("/api/console/settings/teams"),
    retry: false,
  });
}

export function teamError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403) return "You don't have permission to do this.";
    switch (error.code) {
      case "team_name_taken": return "This team name is taken. Choose another name.";
      case "team_preview_changed": return "Membership or roles changed. Review the team and choose again.";
      case "team_already_linked": return "This team is already linked to the project.";
      case "member_not_found": return "Someone is no longer active. Refresh the list and choose again.";
      case "validation_failed": return "Check the name and selection.";
    }
  }
  return "Couldn't complete the request. Try again.";
}

export function TeamListError({ retry }: { retry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
      <span role="alert">Couldn&apos;t load teams.</span>
      <Button onClick={retry} size="sm">Try again</Button>
    </div>
  );
}

export function TeamsSection({ members }: { members: Member[] }) {
  const teams = useTeams();
  const [open, setOpen] = useState(false);
  const active = members.filter((m) => m.status === "active");
  const names = new Map(active.map((m) => [m.id, m.name || m.email]));
  return (
    <Section
      id="teams"
      title="Teams"
      description={<span className="text-ink-2">Group people to add them to projects together.</span>}
      actions={<Button icon={Plus} disabled={!active.length} onClick={() => setOpen(true)}>New team</Button>}
    >
      {teams.isPending ? <ListSkeleton rows={1} /> : teams.isError ? (
        <TeamListError retry={() => void teams.refetch()} />
      ) : teams.data.length ? (
        <Panel>
          <ul className="divide-y divide-line">
            {teams.data.map((team) => (
              <li key={team.id} className="space-y-1 px-4 py-3 text-sm wrap-anywhere">
                <span className="font-medium text-ink">{team.name}</span>
                <span className="ml-2 text-ink-2">{team.userIds.length} active</span>
                <p className="text-ink-2">{team.userIds.map((id) => names.get(id)).filter(Boolean).join(", ")}</p>
              </li>
            ))}
          </ul>
        </Panel>
      ) : (
        <p className="text-sm text-ink-2">{active.length ? "No teams yet." : "Add an active member to create a team."}</p>
      )}
      {open ? <CreateTeam members={active} close={() => setOpen(false)} /> : null}
    </Section>
  );
}

function CreateTeam({ members, close }: { members: Member[]; close: () => void }) {
  const [name, setName] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const client = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const visible = members.filter((m) => (m.name + " " + m.email).toLowerCase().includes(search.trim().toLowerCase()));
  const create = useMutation({
    mutationFn: () => api.post<Team>("/api/console/settings/teams/create", { name: name.trim(), userIds: selected }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: orgKey("settings", "teams") });
      void client.invalidateQueries({ queryKey: orgKey("events") });
      close();
      toast.show("Team created. Add it in project settings under Members.");
    },
  });
  return (
    <Dialog open onClose={() => { if (!create.isPending) close(); }} title="New team"
      description="Creating a team leaves access unchanged.">
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() && selected.length && !create.isPending) create.mutate();
      }}>
        <Field label="Team name">
          {(props) => <Input {...props} required maxLength={80} disabled={create.isPending} value={name}
            onChange={(event) => setName(event.target.value)} />}
        </Field>
        {members.length > 6 ? (
          <Field label="Find people">
            {(props) => <Input {...props} type="search" value={search} onChange={(event) => setSearch(event.target.value)} />}
          </Field>
        ) : null}
        <fieldset disabled={create.isPending}>
          <legend className="mb-2 text-sm font-medium">Active members <span aria-live="polite">· {selected.length} selected</span></legend>
          <div className="max-h-[32dvh] divide-y divide-line overflow-y-auto rounded-md border border-line">
            {visible.map((member) => (
              <label key={member.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-hover">
                <input className="size-4 shrink-0" type="checkbox" checked={selected.includes(member.id)}
                  onChange={(event) => setSelected(event.target.checked
                    ? [...selected, member.id] : selected.filter((id) => id !== member.id))} />
                <span className="min-w-0 wrap-anywhere">
                  {member.name || member.email}
                  {member.name && member.name !== member.email ? <span className="block text-xs text-ink-2">{member.email}</span> : null}
                </span>
              </label>
            ))}
            {!visible.length ? <p className="p-3 text-sm text-ink-2">No matching people.</p> : null}
          </div>
        </fieldset>
        {create.isError ? <FormMessage>{teamError(create.error)}</FormMessage> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" disabled={create.isPending} onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim() || !selected.length}>Create team</Button>
        </div>
      </form>
    </Dialog>
  );
}
