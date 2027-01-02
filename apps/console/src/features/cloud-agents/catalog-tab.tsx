"use client";

import { Download, LayoutGrid, Package } from "lucide-react";
import { useState } from "react";

import { useOrgRouter } from "@/lib/org-href";
import { useWorkspace } from "@/features/shell/workspace";
import type { CloudCatalogEntry, CloudCatalogPack } from "@/server/console/cloud-agents/types";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { FormMessage } from "@/ui/form";
import { DetailList, Section } from "@/ui/layout";
import { List, ListRow } from "@/ui/list";
import { Dialog, Drawer } from "@/ui/overlay";
import { EmptyState, ListSkeleton } from "@/ui/states";
import { useToast } from "@/ui/toast";

import { cloudErrorText, useCloudCatalog, useInstallFromCatalog } from "./api";
import { CloudFrame, CloudLoadError, CloudProjectGate, cloudTabPath, type CloudScope } from "./cloud-frame";
import { manifestLines } from "./format";

export function CloudCatalogScreen({ projectId }: { projectId: string }) {
  return <CloudProjectGate projectRef={projectId}>{(scope) => <CatalogArea scope={scope} />}</CloudProjectGate>;
}

type Installing = { kind: "entry"; item: CloudCatalogEntry } | { kind: "pack"; item: CloudCatalogPack };

function CatalogArea({ scope }: { scope: CloudScope }) {
  const { organization } = useWorkspace();
  const catalog = useCloudCatalog();
  const [details, setDetails] = useState<CloudCatalogEntry | null>(null);
  const [installing, setInstalling] = useState<Installing | null>(null);
  const canWrite = scope.availability.canWrite;
  const entries = (catalog.data?.entries ?? []).filter((entry) => entry.status === "listed");
  const packs = (catalog.data?.packs ?? []).filter((pack) => pack.status === "listed");

  return (
    <CloudFrame scope={scope} tab="catalog">
      {catalog.isPending ? (
        <ListSkeleton rows={3} />
      ) : catalog.isError ? (
        <CloudLoadError error={catalog.error} onRetry={() => void catalog.refetch()} role={organization.roleLabel} what="the catalog" />
      ) : entries.length === 0 && packs.length === 0 ? (
        <EmptyState
          description="Agents curated by Ravi and its partners show up here, ready to install into this project."
          headingLevel={2}
          icon={LayoutGrid}
          title="The catalog is empty for now"
        />
      ) : (
        <div className="space-y-6">
          <p className="text-sm text-ink-2">
            Installing copies the agent into this organization&apos;s Library and deploys it here. An owner or admin approves what it can do before
            its first run.
          </p>
          {packs.length ? (
            <Section title="Packs">
              <List label="Agent packs">
                {packs.map((pack) => (
                  <ListRow
                    actions={
                      canWrite ? (
                        <Button icon={Download} onClick={() => setInstalling({ kind: "pack", item: pack })} size="sm">
                          Install pack
                        </Button>
                      ) : null
                    }
                    description={pack.entries.map((entry) => entry.name).join(", ")}
                    key={pack.id}
                    leading={<Package aria-hidden className="text-ink-3" size={16} />}
                    meta={<span>by {pack.publisher.name}</span>}
                    title={
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{pack.name}</span>
                        {pack.sector ? <Badge>{pack.sector}</Badge> : null}
                      </span>
                    }
                  />
                ))}
              </List>
            </Section>
          ) : null}
          {entries.length ? (
            <Section title="Agents">
              <List label="Catalog agents">
                {entries.map((entry) => (
                  <ListRow
                    actions={
                      canWrite && !entry.installed ? (
                        <Button icon={Download} onClick={() => setInstalling({ kind: "entry", item: entry })} size="sm">
                          Install
                        </Button>
                      ) : null
                    }
                    description={entry.summary}
                    key={entry.id}
                    meta={<span>by {entry.publisher.name}</span>}
                    onClick={() => setDetails(entry)}
                    title={
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{entry.name}</span>
                        {entry.sector ? <Badge>{entry.sector}</Badge> : null}
                        {entry.installed ? <Badge tone="ok">Installed</Badge> : null}
                      </span>
                    }
                  />
                ))}
              </List>
            </Section>
          ) : null}
          {canWrite ? null : <p className="text-[13px] text-ink-3">Owners, admins and developers install agents.</p>}
        </div>
      )}

      <EntryDrawer
        canWrite={canWrite}
        entry={details}
        onClose={() => setDetails(null)}
        onInstall={(entry) => {
          setDetails(null);
          setInstalling({ kind: "entry", item: entry });
        }}
      />
      {installing ? (
        <InstallDialog
          canApprove={scope.availability.canManageKey}
          installing={installing}
          onClose={() => setInstalling(null)}
          projectId={scope.project.id}
        />
      ) : null}
    </CloudFrame>
  );
}

function EntryDrawer({
  canWrite,
  entry,
  onClose,
  onInstall,
}: {
  canWrite: boolean;
  entry: CloudCatalogEntry | null;
  onClose: () => void;
  onInstall: (entry: CloudCatalogEntry) => void;
}) {
  return (
    <Drawer
      actions={
        entry && canWrite && !entry.installed ? (
          <Button icon={Download} onClick={() => onInstall(entry)} size="sm" variant="primary">
            Install
          </Button>
        ) : null
      }
      description={entry ? `by ${entry.publisher.name}` : undefined}
      onClose={onClose}
      open={Boolean(entry)}
      title={entry?.name ?? ""}
    >
      {entry ? (
        <div className="space-y-6">
          <p className="text-sm whitespace-pre-wrap text-ink-2">{entry.summary}</p>
          <Section title="What it can do">
            {entry.manifest ? (
              <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2">
                {manifestLines(entry.manifest).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-ink-3">The catalog has no description of its tools. An admin reviews them after installing.</p>
            )}
          </Section>
          <DetailList
            items={[
              entry.sector ? { label: "Sector", value: entry.sector } : null,
              { label: "Publisher", value: entry.publisher.name },
              entry.manifest ? { label: "Model", value: entry.manifest.model } : null,
              { label: "Installed here", value: entry.installed ? "Yes" : "No" },
            ]}
          />
        </div>
      ) : null}
    </Drawer>
  );
}

function InstallDialog({
  canApprove,
  installing,
  onClose,
  projectId,
}: {
  canApprove: boolean;
  installing: Installing;
  onClose: () => void;
  projectId: string;
}) {
  const install = useInstallFromCatalog(projectId);
  const router = useOrgRouter();
  const toast = useToast();
  const close = () => {
    install.reset();
    onClose();
  };
  const name = installing.item.name;
  const count = installing.kind === "pack" ? installing.item.entries.length : 1;
  return (
    <Dialog
      description={[
        count === 1 ? "Ravi copies the agent and its skills into the organization's Library and deploys it to this project." : `Ravi copies its ${count} agents and their skills into the organization's Library and deploys them to this project.`,
        canApprove ? "Review and approve what it can do on the Agents tab before it runs." : "It waits for an owner or admin to approve what it can do before its first run.",
      ].join(" ")}
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button
            icon={Download}
            loading={install.isPending}
            onClick={() =>
              install.mutate(
                { kind: installing.kind, id: installing.item.id },
                {
                  onSuccess: () => {
                    toast.show(`${name} is installed and waits for approval.`);
                    close();
                    router.push(cloudTabPath(projectId, "agents"));
                  },
                },
              )
            }
            variant="primary"
          >
            Install
          </Button>
        </>
      }
      onClose={close}
      open
      title={`Install ${name}?`}
    >
      {install.isError ? <FormMessage>{cloudErrorText(install.error)}</FormMessage> : null}
    </Dialog>
  );
}
