"use client";

import { KeyRound, MoreHorizontal, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";

import { useWorkspace } from "@/features/shell/workspace";
import type { CloudAgent, CloudSecret } from "@/server/console/cloud-agents/types";
import { Badge } from "@/ui/badge";
import { Button, IconButton } from "@/ui/button";
import { Field, FormMessage, Input, Select } from "@/ui/form";
import { Mono } from "@/ui/layout";
import { List, ListRow } from "@/ui/list";
import { Dialog, Menu, MenuItem, MenuSeparator } from "@/ui/overlay";
import { EmptyState, ListSkeleton, Notice } from "@/ui/states";
import { RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";

import { cloudErrorText, type SecretInput, useCloudAgents, useCloudSecrets, useRemoveCloudSecret, useSetCloudSecret } from "./api";
import { AdminOnlyNote, CloudFrame, CloudLoadError, CloudProjectGate, type CloudScope } from "./cloud-frame";
import { parseHosts, parseSecretName } from "./forms";

export function CloudSecretsScreen({ projectId }: { projectId: string }) {
  return <CloudProjectGate projectRef={projectId}>{(scope) => <SecretsArea scope={scope} />}</CloudProjectGate>;
}

type Editing = { name: string; secret: CloudSecret | null } | null;

/** Secret names agents of this project need that nobody set, with the agents that need each. */
export function missingSecrets(agents: readonly CloudAgent[], secrets: readonly CloudSecret[]) {
  const known = new Set(secrets.map((secret) => secret.name));
  const missing = new Map<string, string[]>();
  for (const agent of agents) {
    if (agent.status === "archived") continue;
    for (const name of agent.config.secrets) {
      if (known.has(name)) continue;
      missing.set(name, [...(missing.get(name) ?? []), agent.name]);
    }
  }
  return [...missing.entries()].map(([name, agentNames]) => ({ name, agents: agentNames }));
}

function SecretsArea({ scope }: { scope: CloudScope }) {
  const { organization } = useWorkspace();
  const { project, availability } = scope;
  const canManage = availability.canManageKey;
  const secrets = useCloudSecrets(project.id);
  const agents = useCloudAgents(project.id);
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<CloudSecret | null>(null);
  const list = secrets.data ?? [];
  const missing = secrets.data && agents.data ? missingSecrets(agents.data, secrets.data) : [];
  const neededBy = (name: string) => (agents.data ?? []).filter((agent) => agent.status !== "archived" && agent.config.secrets.includes(name));

  return (
    <CloudFrame
      actions={
        canManage && list.length ? (
          <Button icon={Plus} onClick={() => setEditing({ name: "", secret: null })}>
            Add a secret
          </Button>
        ) : null
      }
      scope={scope}
      tab="secrets"
    >
      {secrets.isPending ? (
        <ListSkeleton rows={3} />
      ) : secrets.isError ? (
        <CloudLoadError error={secrets.error} onRetry={() => void secrets.refetch()} role={organization.roleLabel} what="secrets" />
      ) : (
        <div className="space-y-4">
          {missing.length ? (
            <Notice icon={KeyRound} title={missing.length === 1 ? "A secret an agent needs isn't set" : `${missing.length} secrets agents need aren't set`} tone="warn">
              <ul className="mt-1 space-y-1.5">
                {missing.map((item) => (
                  <li className="flex flex-wrap items-center gap-2" key={item.name}>
                    <Mono className="text-ink">{item.name}</Mono>
                    <span>needed by {item.agents.join(", ")}</span>
                    {canManage ? (
                      <Button onClick={() => setEditing({ name: item.name, secret: null })} size="sm" variant="secondary">
                        Set it
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
              {canManage ? null : <p className="mt-1.5">Ask an owner or admin to set them. Runs of those agents can&apos;t start until then.</p>}
            </Notice>
          ) : null}

          {list.length === 0 ? (
            <EmptyState
              action={
                canManage ? (
                  <Button icon={Plus} onClick={() => setEditing({ name: "", secret: null })} variant="primary">
                    Add a secret
                  </Button>
                ) : null
              }
              description="An API key an agent uses, such as STRIPE_API_KEY. Ravi keeps the value encrypted and adds it only on requests to the hosts you allow; it never enters the agent's sandbox and is never shown again."
              headingLevel={2}
              icon={KeyRound}
              title="No secrets yet"
            />
          ) : (
            <List label="Secrets">
              {list.map((secret) => (
                <SecretRow
                  canManage={canManage}
                  key={secret.id}
                  neededBy={neededBy(secret.name)}
                  onRemove={() => setRemoving(secret)}
                  onReplace={() => setEditing({ name: secret.name, secret })}
                  secret={secret}
                />
              ))}
            </List>
          )}
          {canManage ? null : <AdminOnlyNote>Only owners and admins add, replace and remove secrets. Nobody can read a value back.</AdminOnlyNote>}
        </div>
      )}

      {editing ? <SecretDialog editing={editing} onClose={() => setEditing(null)} projectId={project.id} /> : null}
      <RemoveDialog onClose={() => setRemoving(null)} projectId={project.id} secret={removing} />
    </CloudFrame>
  );
}

function SecretRow({
  canManage,
  neededBy,
  onRemove,
  onReplace,
  secret,
}: {
  canManage: boolean;
  neededBy: CloudAgent[];
  onRemove: () => void;
  onReplace: () => void;
  secret: CloudSecret;
}) {
  return (
    <ListRow
      actions={
        canManage ? (
          <Menu
            align="end"
            label={`Actions for ${secret.name}`}
            trigger={(props) => <IconButton {...props} icon={MoreHorizontal} label={`Actions for ${secret.name}`} size="sm" />}
          >
            <MenuItem description="Type a new value; the hosts stay" icon={RefreshCw} onSelect={onReplace}>
              Replace value
            </MenuItem>
            <MenuSeparator />
            <MenuItem description="Agents that need it stop starting runs" icon={Trash2} onSelect={onRemove} tone="danger">
              Remove
            </MenuItem>
          </Menu>
        ) : null
      }
      description={
        <>
          <span>Sent only to {secret.allowedHosts.join(", ")}</span>
          {neededBy.length ? <span> · used by {neededBy.map((agent) => agent.name).join(", ")}</span> : null}
        </>
      }
      meta={
        <>
          <span>{secret.lastUsedAt ? <>Used <RelativeTime value={secret.lastUsedAt} /></> : "Never used"}</span>
          <span>
            Set <RelativeTime value={secret.updatedAt} />
            {secret.updatedBy ? ` by ${secret.updatedBy.name}` : ""}
          </span>
        </>
      }
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[13px]">{secret.name}</span>
          {secret.valueHint ? <span className="font-mono text-[12px] font-normal text-ink-3">…{secret.valueHint}</span> : null}
          <Badge>{secret.projectId ? "This project" : "Organization"}</Badge>
        </span>
      }
    />
  );
}

function SecretDialog({ editing, onClose, projectId }: { editing: NonNullable<Editing>; onClose: () => void; projectId: string }) {
  const toast = useToast();
  const save = useSetCloudSecret(projectId);
  const replacing = editing.secret;
  const [name, setName] = useState(editing.name);
  const [value, setValue] = useState("");
  const [hosts, setHosts] = useState(replacing?.allowedHosts.join(", ") ?? "");
  const [scopeChoice, setScopeChoice] = useState<SecretInput["scope"]>(replacing && !replacing.projectId ? "organization" : "project");
  const [errors, setErrors] = useState<Record<string, string | null>>({});

  const close = () => {
    save.reset();
    setValue("");
    onClose();
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const parsedName = parseSecretName(name);
    const parsedHosts = parseHosts(hosts);
    const next = {
      name: parsedName.error,
      value: value ? null : "Paste the value. It's never shown again.",
      hosts: parsedHosts.error,
    };
    setErrors(next);
    if (parsedName.error !== null || parsedHosts.error !== null || !value) return;
    save.mutate(
      { name: parsedName.value, value, allowedHosts: parsedHosts.value, scope: scopeChoice },
      {
        onSuccess: () => {
          toast.show(replacing ? `${parsedName.value} has its new value.` : `${parsedName.value} is saved. Its value won't be shown again.`);
          close();
        },
      },
    );
  };

  const formId = "cloud-secret-form";
  return (
    <Dialog
      className="max-w-lg"
      description="Ravi keeps the value encrypted and adds it only to requests for these hosts, outside the agent's sandbox. Nobody can read it back, you included."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button form={formId} loading={save.isPending} type="submit" variant="primary">
            {replacing ? "Replace value" : "Save secret"}
          </Button>
        </>
      }
      onClose={close}
      open
      title={replacing ? `Replace ${replacing.name}` : "Add a secret"}
    >
      <form autoComplete="off" className="space-y-4" id={formId} noValidate onSubmit={submit}>
        <Field error={errors.name} hint={replacing ? undefined : "The name agents use in agent.json, such as STRIPE_API_KEY."} label="Name">
          {(props) => (
            <Input
              {...props}
              autoCapitalize="characters"
              autoCorrect="off"
              autoFocus={!editing.name}
              className="font-mono text-[13px]"
              disabled={Boolean(replacing)}
              onChange={(event) => setName(event.target.value.toUpperCase())}
              spellCheck={false}
              value={name}
            />
          )}
        </Field>
        <Field error={errors.value} hint={replacing ? "The old value stops being used as soon as this one is saved." : undefined} label="Value">
          {(props) => (
            <Input
              {...props}
              autoCapitalize="none"
              autoComplete="new-password"
              autoCorrect="off"
              autoFocus={Boolean(editing.name)}
              className="font-mono text-[13px]"
              onChange={(event) => {
                save.reset();
                setValue(event.target.value);
              }}
              spellCheck={false}
              type="password"
              value={value}
            />
          )}
        </Field>
        <Field error={errors.hosts} hint="1 to 10 hosts, separated by commas, such as api.stripe.com." label="Sent only to">
          {(props) => (
            <Input
              {...props}
              autoCapitalize="none"
              autoCorrect="off"
              className="font-mono text-[13px]"
              onChange={(event) => setHosts(event.target.value)}
              placeholder="api.stripe.com"
              spellCheck={false}
              value={hosts}
            />
          )}
        </Field>
        <Field label="Agents that can use it">
          {(props) => (
            <Select {...props} disabled={Boolean(replacing)} onChange={(event) => setScopeChoice(event.target.value as SecretInput["scope"])} value={scopeChoice}>
              <option value="project">Agents of this project</option>
              <option value="organization">Agents of every project in the organization</option>
            </Select>
          )}
        </Field>
        {save.isError ? <FormMessage>{cloudErrorText(save.error)}</FormMessage> : null}
      </form>
    </Dialog>
  );
}

function RemoveDialog({ onClose, projectId, secret }: { onClose: () => void; projectId: string; secret: CloudSecret | null }) {
  const toast = useToast();
  const remove = useRemoveCloudSecret(projectId);
  const close = () => {
    remove.reset();
    onClose();
  };
  return (
    <Dialog
      description="Ravi deletes the value. Agents that need it can't start runs until someone sets it again."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Keep it
          </Button>
          <Button
            loading={remove.isPending}
            onClick={() =>
              secret &&
              remove.mutate(secret.id, {
                onSuccess: () => {
                  toast.show(`${secret.name} is removed.`);
                  close();
                },
              })
            }
            variant="danger"
          >
            Remove
          </Button>
        </>
      }
      onClose={close}
      open={Boolean(secret)}
      title={secret ? `Remove ${secret.name}?` : "Remove secret"}
    >
      {remove.isError ? <FormMessage>{cloudErrorText(remove.error)}</FormMessage> : null}
    </Dialog>
  );
}
