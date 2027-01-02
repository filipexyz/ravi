"use client";

import { Cloud, KeyRound, SearchX, Wrench } from "lucide-react";

import type { Project } from "@/features/console/types";
import { findProject, useFeature, useWorkspace } from "@/features/shell/workspace";
import type { CloudAgentsAvailability } from "@/server/console/cloud-agents/service";
import type { CloudCredential, CloudOrgSettings } from "@/server/console/cloud-agents/types";
import { Button } from "@/ui/button";
import Link from "@/ui/link";
import { PageHeader } from "@/ui/layout";
import { EmptyState, ErrorState, ListSkeleton, NoAccess, Notice } from "@/ui/states";
import { TabNav } from "@/ui/tabs";

import { isUnavailable, useCloudAvailability, useCloudCredential, useCloudSettings } from "./api";

export type CloudTab = "agents" | "runs" | "schedules" | "triggers" | "catalog" | "secrets" | "credits" | "settings";

export type CloudScope = {
  project: Project;
  availability: CloudAgentsAvailability;
  /** The signed-in person, to tell their own runs apart. */
  viewerId: string;
  /** Undefined while it loads or when it could not be read. */
  credential: CloudCredential | undefined;
  /** The organization's cloud agents settings; undefined while it loads or on a Console without them. */
  settings: CloudOrgSettings | undefined;
};

const TABS: Array<{ key: CloudTab; path: string; label: string }> = [
  { key: "agents", path: "", label: "Agents" },
  { key: "runs", path: "/runs", label: "Runs" },
  { key: "schedules", path: "/schedules", label: "Schedules" },
  { key: "triggers", path: "/triggers", label: "Triggers" },
  { key: "catalog", path: "/catalog", label: "Catalog" },
  { key: "secrets", path: "/secrets", label: "Secrets" },
  { key: "credits", path: "/credits", label: "Credits" },
  { key: "settings", path: "/settings", label: "Settings" },
];

/** The app path of a cloud agents tab of a project. */
export function cloudTabPath(projectId: string, tab: CloudTab) {
  return `/p/${projectId}/cloud${TABS.find((item) => item.key === tab)?.path ?? ""}`;
}

/**
 * Resolves the project from the route and checks that cloud agents are on for
 * this organization and role, and set up on this Console. The server still
 * enforces all of it on every call.
 */
export function CloudProjectGate({ children, projectRef }: { children: (scope: CloudScope) => React.ReactNode; projectRef: string }) {
  const { organization, projects } = useWorkspace();
  const enabled = useFeature("console.cloud_agents");
  const project = findProject(projects, projectRef);
  const availability = useCloudAvailability();
  const ready = Boolean(project && enabled && availability.data?.availability.state === "available");
  const credential = useCloudCredential(ready);
  const settings = useCloudSettings(ready);

  if (!project) {
    return (
      <EmptyState
        action={<Button href="/projects">All projects</Button>}
        description="Check the address, or pick a project from the list."
        icon={SearchX}
        title="This project doesn't exist or you don't have access"
      />
    );
  }
  if (!enabled) {
    return (
      <NoAccess
        description="Cloud agents aren't turned on for this organization, or your role doesn't include them."
        role={organization.roleLabel}
        title="Cloud agents aren't available here"
      />
    );
  }
  if (availability.isPending) return <ListSkeleton rows={3} />;
  if (availability.isError) {
    return <ErrorState error={availability.error} onRetry={() => void availability.refetch()} role={organization.roleLabel} />;
  }
  if (availability.data.availability.state === "unconfigured") {
    return (
      <EmptyState
        description="This Console has no encryption key for cloud agents yet, so it can't keep keys or secrets. Whoever runs this Console finishes the setup."
        headingLevel={2}
        icon={Cloud}
        title="Cloud agents aren't set up on this Console"
      />
    );
  }
  if (availability.data.availability.state === "not_enabled") {
    return (
      <NoAccess
        description="Cloud agents aren't open to this organization yet."
        role={organization.roleLabel}
        title="Cloud agents aren't available here"
      />
    );
  }
  return (
    <>
      {children({
        project,
        availability: availability.data.availability,
        viewerId: availability.data.viewerId,
        credential: credential.data,
        settings: settings.data,
      })}
    </>
  );
}

/** The section header, the key warning and the cloud agents tabs. */
export function CloudFrame({
  actions,
  children,
  scope,
  tab,
}: {
  actions?: React.ReactNode;
  children: React.ReactNode;
  scope: CloudScope;
  tab: CloudTab;
}) {
  return (
    <>
      <PageHeader
        actions={actions}
        className="mb-4"
        description="Library agents that work in a sandbox as the person who starts them, and report back where they were asked."
        title="Cloud agents"
      />
      <KeyNotice availability={scope.availability} credential={scope.credential} projectId={scope.project.id} settings={scope.settings} />
      <div className="mb-5 border-b border-line">
        <TabNav
          items={TABS.map((item) => ({ active: item.key === tab, href: cloudTabPath(scope.project.id, item.key), label: item.label }))}
          label="Cloud agents"
        />
      </div>
      {children}
    </>
  );
}

/** Nothing runs on the organization's own key without it: say so, and where to fix it. Credits mode needs no key. */
export function KeyNotice({
  availability,
  credential,
  projectId,
  settings,
}: {
  availability: CloudAgentsAvailability;
  credential: CloudCredential | undefined;
  projectId: string;
  settings?: CloudOrgSettings;
}) {
  if (!credential || credential.status === "active" || settings?.billingMode === "credits") return null;
  const invalid = credential.status === "invalid";
  return (
    <Notice
      className="mb-4"
      icon={KeyRound}
      title={invalid ? "Anthropic rejected the organization's API key" : "Add the organization's Anthropic API key"}
      tone={invalid ? "err" : "warn"}
    >
      {availability.canManageKey ? (
        <>
          Runs use this organization&apos;s own key and its Anthropic credits, unless it pays with Ravi credits.{" "}
          <Link className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink" href={cloudTabPath(projectId, "settings")}>
            {invalid ? "Replace the key in Settings" : "Add it in Settings"}
          </Link>
          .
        </>
      ) : (
        <>Runs use this organization&apos;s own key. An owner or admin adds it in Settings.</>
      )}
    </Notice>
  );
}

/** A tab whose routes this Console doesn't serve yet, or a load error. */
export function CloudLoadError({ error, onRetry, role, what }: { error: unknown; onRetry: () => void; role: string; what: string }) {
  if (isUnavailable(error)) {
    return (
      <EmptyState
        description={`This Console doesn't offer ${what} yet. It shows up here once it does.`}
        headingLevel={2}
        icon={Wrench}
        title="Not available on this Console yet"
      />
    );
  }
  return <ErrorState error={error} onRetry={onRetry} role={role} />;
}

/** "Only owners and admins ..." for people who can read but not change something. */
export function AdminOnlyNote({ children }: { children: React.ReactNode }) {
  return <p className="text-[13px] text-ink-3">{children}</p>;
}
