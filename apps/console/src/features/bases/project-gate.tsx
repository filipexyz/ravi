"use client";

import { SearchX } from "lucide-react";

import { ApiError } from "@/lib/api/client";
import type { Project } from "@/features/console/types";
import { findProject, useFeature, useWorkspace } from "@/features/shell/workspace";
import { Button } from "@/ui/button";
import { EmptyState, ErrorState, ListSkeleton, NoAccess, Skeleton } from "@/ui/states";
import { useBasesProject } from "./api";

/** What the Bases screens need of a project. A member named by a view gets no more than this. */
export type BasesProject = Pick<Project, "id" | "slug">;

function ProjectNotFound() {
  return (
    <EmptyState
      action={<Button href="/projects">Todos os projetos</Button>}
      description="Confira o endereço, ou escolha um projeto da lista."
      icon={SearchX}
      title="Este projeto não existe ou você não tem acesso"
    />
  );
}

/**
 * Resolves the project from the route and checks that Bases is on for this
 * organization and role. The server still enforces both on every call.
 *
 * The workspace lists the projects this member can read. A member named by a
 * view of a base reaches Bases without reading the project, so the project is
 * not in that list: the gate then asks the Bases list, which answers with the
 * project's id and slug when a view admits the member, and `404` otherwise.
 */
export function BasesProjectGate({ children, projectRef }: { children: (project: BasesProject) => React.ReactNode; projectRef: string }) {
  const { organization, projects } = useWorkspace();
  const enabled = useFeature("console.bases");
  const listed = findProject(projects, projectRef);
  const named = useBasesProject(projectRef, enabled && !listed);

  if (!listed) {
    if (!enabled) return <ProjectNotFound />;
    if (named.isPending) {
      return (
        <div aria-busy aria-label="Carregando" className="space-y-3" role="status">
          <Skeleton className="h-7 w-48" />
          <ListSkeleton rows={3} />
        </div>
      );
    }
    if (named.isError) {
      if (named.error instanceof ApiError && named.error.status === 404) return <ProjectNotFound />;
      return <ErrorState error={named.error} onRetry={() => void named.refetch()} role={organization.roleLabel} title="O projeto não carregou" />;
    }
    return <>{children(named.data)}</>;
  }
  if (!enabled) {
    return (
      <NoAccess
        description="Bases não está ligado para esta organização, ou o seu papel não inclui Bases."
        role={organization.roleLabel}
        title="Bases não está disponível aqui"
      />
    );
  }
  return <>{children(listed)}</>;
}
