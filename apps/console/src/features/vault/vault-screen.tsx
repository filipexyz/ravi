"use client";

import { useQuery } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";

import { OrgArea } from "@/features/org/org-area";
import { useOrgKey, useWorkspace } from "@/features/shell/workspace";
import { api } from "@/lib/api/client";
import { Badge } from "@/ui/badge";
import { Panel, Section } from "@/ui/layout";
import { EmptyState, ErrorState, ListSkeleton } from "@/ui/states";
import { RelativeTime } from "@/ui/time";
import { expiryState, shortText, storageSummary, VAULT_INVENTORY_ENDPOINT, type VaultInventoryResponse } from "./model";

/**
 * Credential inventory of the organization's installations. Every value on this
 * screen comes from a person or a daemon and is rendered as plain text: no
 * HTML, no markdown, no links built from it.
 */
export function VaultScreen() {
  return (
    <OrgArea tab="vault">
      <VaultBody />
    </OrgArea>
  );
}

function VaultBody() {
  const orgKey = useOrgKey();
  const { organization } = useWorkspace();
  const query = useQuery({
    queryKey: orgKey("vault-inventory"),
    queryFn: () => api.post<VaultInventoryResponse>(VAULT_INVENTORY_ENDPOINT, {}),
  });

  if (query.isPending) return <ListSkeleton rows={5} />;
  if (query.isError) {
    return <ErrorState error={query.error} onRetry={() => query.refetch()} role={organization.roleLabel} />;
  }
  const inventories = query.data.inventories;
  if (inventories.length === 0) {
    return (
      <EmptyState
        description="An installation sends its inventory when its sync runner is on and RAVI_SYNC_CREDENTIALS_INVENTORY=1 is set. Only names, owners, dates and versions are sent, never a secret value."
        icon={KeyRound}
        title="No credential inventory yet"
      />
    );
  }
  // Expiry is judged at the time the inventory was fetched, not on every render.
  const now = query.dataUpdatedAt;
  return (
    <div className="space-y-10">
      {inventories.map((inventory) => (
        <Section
          description={
            <span>
              {inventory.total} connections · updated <RelativeTime value={inventory.generatedAt} />
              {inventory.degraded ? ` · partial (${inventory.degradedReasons.join(", ")})` : ""}
            </span>
          }
          key={inventory.installationId}
          title={inventory.installationName ?? inventory.installationId}
        >
          <Panel>
            {/* Panel clips overflow: the table scrolls inside it on narrow screens. */}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-ink-3">
                  <tr>
                    <th className="px-4 py-2 font-medium">Connection</th>
                    <th className="px-4 py-2 font-medium">Owner</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 font-medium">Stored value</th>
                    <th className="px-4 py-2 font-medium">Last used</th>
                    <th className="px-4 py-2 font-medium">Rotated</th>
                    <th className="px-4 py-2 font-medium">Expires</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {inventory.items.map((item) => {
                    const storage = storageSummary(item);
                    const expiry = expiryState(item.expiresAt, now);
                    return (
                      <tr key={item.id}>
                        <td className="px-4 py-2">
                          <div className="font-medium text-ink">
                            {item.provider}:{item.connection}
                          </div>
                          {item.label || item.purpose ? (
                            <div className="text-ink-3" title={[item.label, item.purpose].filter(Boolean).join(" — ")}>
                              {shortText([item.label, item.purpose].filter(Boolean).join(" — "))}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-4 py-2" title={item.owner ?? undefined}>
                          {shortText(item.owner, 40) || "—"}
                        </td>
                        <td className="px-4 py-2">
                          <Badge tone={item.status === "active" ? "ok" : "neutral"}>{item.status}</Badge>
                        </td>
                        <td className="px-4 py-2">
                          <Badge tone={storage.tone}>{storage.label}</Badge>
                        </td>
                        <td className="px-4 py-2">
                          <RelativeTime value={item.lastUsedAt} />
                        </td>
                        <td className="px-4 py-2">{item.rotatedAt ? <RelativeTime value={item.rotatedAt} /> : "—"}</td>
                        <td className="px-4 py-2">
                          {expiry === "none" ? (
                            "—"
                          ) : (
                            <Badge tone={expiry === "expired" ? "err" : expiry === "soon" ? "warn" : "neutral"}>
                              <RelativeTime value={item.expiresAt} />
                            </Badge>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>
        </Section>
      ))}
    </div>
  );
}
