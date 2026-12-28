"use client";

import type { ConsoleFeatureKey } from "@/features/console/types";
import { featureEnabled, useWorkspace } from "@/features/shell/workspace";
import { Avatar } from "@/ui/badge";
import { PageHeader } from "@/ui/layout";
import { NoAccess } from "@/ui/states";
import { TabNav } from "@/ui/tabs";
import { lockedReason } from "./labels";

export type OrgTab = "settings" | "members" | "domains" | "github" | "connectors" | "vault" | "billing" | "audit";

const MEMBERS = { feature: "console.settings", href: "/org/members", key: "members", label: "Members" } as const;

/** Settings tabs. Members is its own organization tab in the header, next to Projects and Settings. */
const TABS: Array<{ key: OrgTab; href: string; label: string; feature: ConsoleFeatureKey }> = [
  { feature: "console.settings", href: "/org/settings", key: "settings", label: "General" },
  { feature: "console.domains", href: "/org/domains", key: "domains", label: "Domains" },
  { feature: "console.github", href: "/org/github", key: "github", label: "GitHub" },
  { feature: "console.connectors", href: "/org/connectors", key: "connectors", label: "Connectors" },
  { feature: "console.vault", href: "/org/vault", key: "vault", label: "Vault" },
  { feature: "console.billing", href: "/org/billing", key: "billing", label: "Billing" },
  { feature: "console.audit", href: "/org/audit", key: "audit", label: "Activity" },
];

/**
 * The Organization area: one header and, for settings, tabs that are URLs.
 * Each tab is gated by its own feature, so a role sees exactly the tabs it can
 * open, and a closed tab's URL says why instead of loading forever.
 */
export function OrgArea({ children, tab }: { children: React.ReactNode; tab: OrgTab }) {
  const { features, organization } = useWorkspace();
  const isMembers = tab === "members";
  const current = isMembers ? MEMBERS : TABS.find((item) => item.key === tab);
  const open = current ? featureEnabled(features, current.feature) : false;
  const items = isMembers
    ? []
    : TABS.filter((item) => featureEnabled(features, item.feature)).map((item) => ({
        active: item.key === tab,
        href: item.href,
        label: item.label,
      }));

  return (
    <>
      <PageHeader
        className="mb-5"
        description={
          <span className="flex min-w-0 items-center gap-2">
            <Avatar label={organization.name} seed={organization.id} size="sm" />
            <span className="truncate font-medium text-ink">{organization.name}</span>
            <span aria-hidden className="text-ink-3">
              ·
            </span>
            <span className="shrink-0 text-ink-3">Your role: {organization.roleLabel}</span>
          </span>
        }
        title={isMembers ? "Members" : "Settings"}
      />
      {items.length ? (
        <div className="mb-8 border-b border-line">
          <TabNav items={items} label="Organization" />
        </div>
      ) : null}
      {open || !current ? (
        children
      ) : (
        <NoAccess
          description={lockedReason(features.byKey[current.feature], current.label)}
          role={organization.roleLabel}
          title={`You can't open ${current.label}`}
        />
      )}
    </>
  );
}
