"use client";

import { FlaskConical, MoreHorizontal, Pause, Pencil, Play, Plus, Trash2, Zap } from "lucide-react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { baseDetailQuery, useBasesList, usePageSites } from "@/features/bases/api";
import { useOrgKey, useWorkspace } from "@/features/shell/workspace";
import { BASE_SUBSCRIPTION_EVENTS } from "@/shared/bases/types";
import type { CloudAgent, CloudTrigger, CloudTriggerSource } from "@/server/console/cloud-agents/types";
import { Badge } from "@/ui/badge";
import { Button, IconButton } from "@/ui/button";
import { Field, FormMessage, Input, Select, Switch, Textarea } from "@/ui/form";
import { List, ListRow } from "@/ui/list";
import { Dialog, Menu, MenuItem, MenuSeparator } from "@/ui/overlay";
import { EmptyState, ListSkeleton, Skeleton } from "@/ui/states";
import Link from "@/ui/link";
import { RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";

import {
  cloudErrorText,
  type TriggerTest,
  useCloudAgents,
  useCloudTriggers,
  useCreateCloudTrigger,
  useRemoveCloudTrigger,
  useTestCloudTrigger,
  useUpdateCloudTrigger,
} from "./api";
import { CloudFrame, CloudLoadError, CloudProjectGate, cloudTabPath, type CloudScope } from "./cloud-frame";
import { deliveryText, formatUsd, TRIGGER_SOURCES, triggerSourceLabel } from "./format";
import { checkTrigger, TRIGGER_BATCH_WINDOW, TRIGGER_DAILY_CAP, type TriggerDraft, type TriggerErrors } from "./forms";

export function CloudTriggersScreen({ projectId }: { projectId: string }) {
  return <CloudProjectGate projectRef={projectId}>{(scope) => <TriggersArea scope={scope} />}</CloudProjectGate>;
}

type Editing = { mode: "create" } | { mode: "edit"; trigger: CloudTrigger };

const EVENT_LABELS: Record<string, string> = {
  "row.created": "A row is added",
  "row.updated": "A row changes",
  "row.archived": "A row is archived",
  "row.restored": "A row is restored",
  "approval.requested": "An approval is asked",
  "approval.decided": "An approval is decided",
  "agent.requested": "An agent column is asked to fill",
  "agent.backfill": "An agent column backfills",
};

function TriggersArea({ scope }: { scope: CloudScope }) {
  const { organization } = useWorkspace();
  const { project, availability } = scope;
  const triggers = useCloudTriggers(project.id);
  const agents = useCloudAgents(project.id);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<CloudTrigger | null>(null);
  const [testing, setTesting] = useState<CloudTrigger | null>(null);
  const test = useTestCloudTrigger();
  const deployed = (agents.data ?? []).filter((agent) => agent.status !== "archived");
  const canWrite = availability.canWrite;
  const list = triggers.data ?? [];

  return (
    <CloudFrame
      actions={
        canWrite && list.length && deployed.length ? (
          <Button icon={Plus} onClick={() => setEditing({ mode: "create" })}>
            Add a trigger
          </Button>
        ) : null
      }
      scope={scope}
      tab="triggers"
    >
      {triggers.isPending ? (
        <ListSkeleton rows={3} />
      ) : triggers.isError ? (
        <CloudLoadError error={triggers.error} onRetry={() => void triggers.refetch()} role={organization.roleLabel} what="event triggers" />
      ) : list.length === 0 ? (
        agents.data && deployed.length === 0 ? (
          <EmptyState
            action={<Button href={cloudTabPath(project.id, "agents")}>Go to agents</Button>}
            description="A trigger starts a run of a cloud agent when something happens in Ravi. Deploy an agent first."
            headingLevel={2}
            icon={Zap}
            title="No cloud agents to trigger yet"
          />
        ) : (
          <EmptyState
            action={
              canWrite ? (
                <Button icon={Plus} onClick={() => setEditing({ mode: "create" })} variant="primary">
                  Add a trigger
                </Button>
              ) : null
            }
            description="Start a run when a base row changes, an email arrives, a meeting ends or someone comments on a page. Events wait a moment and go together in one run."
            headingLevel={2}
            icon={Zap}
            title="No triggers yet"
          />
        )
      ) : (
        <div className="space-y-3">
          <List label="Triggers">
            {list.map((trigger) => (
              <TriggerRow
                canWrite={canWrite}
                key={trigger.id}
                onEdit={() => setEditing({ mode: "edit", trigger })}
                onRemove={() => setRemoving(trigger)}
                onTest={() => {
                  setTesting(trigger);
                  test.mutate(trigger.id);
                }}
                projectId={project.id}
                trigger={trigger}
              />
            ))}
          </List>
          <p className="text-[13px] text-ink-3">
            A trigger&apos;s runs act as the person who made it. Events written by the trigger&apos;s own agent never start another run.
          </p>
        </div>
      )}

      {editing ? (
        <TriggerDialog
          agents={deployed}
          canManage={availability.canManageKey}
          editing={editing}
          onClose={() => setEditing(null)}
          projectId={project.id}
        />
      ) : null}
      <RemoveDialog onClose={() => setRemoving(null)} projectId={project.id} trigger={removing} />
      <TestDialog
        onClose={() => {
          test.reset();
          setTesting(null);
        }}
        result={test.data ?? null}
        test={test}
        trigger={testing}
      />
    </CloudFrame>
  );
}

function TriggerRow({
  canWrite,
  onEdit,
  onRemove,
  onTest,
  projectId,
  trigger,
}: {
  canWrite: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onTest: () => void;
  projectId: string;
  trigger: CloudTrigger;
}) {
  const toast = useToast();
  const update = useUpdateCloudTrigger(projectId);
  const toggle = () =>
    update.mutate(
      { id: trigger.id, enabled: !trigger.enabled },
      {
        onError: (error) => toast.show(cloudErrorText(error), "err"),
        onSuccess: () => toast.show(trigger.enabled ? "The trigger is off." : "The trigger is on again."),
      },
    );
  return (
    <ListRow
      actions={
        canWrite ? (
          <Menu
            align="end"
            label={`Actions for the ${trigger.agentName} trigger`}
            trigger={(props) => <IconButton {...props} icon={MoreHorizontal} label={`Actions for the ${trigger.agentName} trigger`} size="sm" />}
          >
            <MenuItem icon={Pencil} onSelect={onEdit}>
              Edit
            </MenuItem>
            <MenuItem description="Shows the prompt; starts no run" icon={FlaskConical} onSelect={onTest}>
              Test
            </MenuItem>
            <MenuItem icon={trigger.enabled ? Pause : Play} onSelect={toggle}>
              {trigger.enabled ? "Turn off" : "Turn on"}
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={Trash2} onSelect={onRemove} tone="danger">
              Remove
            </MenuItem>
          </Menu>
        ) : null
      }
      description={trigger.pausedReason ? <span className="text-warn">{trigger.pausedReason}</span> : <span>{trigger.prompt}</span>}
      meta={
        <>
          <span>{trigger.actor.name}</span>
          <span>
            {trigger.firedToday} of {trigger.dailyCap} today
          </span>
          {trigger.pendingEvents ? <span>{trigger.pendingEvents} waiting</span> : null}
          {trigger.lastFiredAt ? (
            trigger.lastRunId ? (
              <Link className="hover:text-ink hover:underline" href={`/p/${projectId}/cloud/runs/${trigger.lastRunId}`}>
                Last <RelativeTime value={trigger.lastFiredAt} />
              </Link>
            ) : (
              <span>
                Last <RelativeTime value={trigger.lastFiredAt} />
              </span>
            )
          ) : null}
        </>
      }
      onClick={canWrite ? onEdit : undefined}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{trigger.agentName}</span>
          <span className="truncate font-normal text-ink-3">on {triggerSourceLabel(trigger.source)}</span>
          {!trigger.enabled ? <Badge>Off</Badge> : trigger.pausedReason ? <Badge tone="warn">Paused</Badge> : null}
        </span>
      }
    />
  );
}

function draftFrom(trigger: CloudTrigger | null, agents: CloudAgent[]): TriggerDraft {
  return {
    agentId: trigger?.agentId ?? (agents.length === 1 ? agents[0]!.id : ""),
    source: trigger?.source ?? "",
    baseId: trigger?.filter.baseId ?? "",
    viewId: trigger?.filter.viewId ?? "",
    events: trigger?.filter.events ?? [],
    mailboxId: trigger?.filter.mailboxId ?? "",
    siteId: trigger?.filter.siteId ?? "",
    prompt: trigger?.prompt ?? "Look at these events and do what they ask for:\n\n{{event}}",
    dailyCap: trigger ? String(trigger.dailyCap) : "",
    batchWindowSeconds: trigger ? String(trigger.batchWindowSeconds) : "",
    budget: trigger?.budgetUsd ? String(trigger.budgetUsd) : "",
    enabled: trigger?.enabled ?? true,
  };
}

function TriggerDialog({
  agents,
  canManage,
  editing,
  onClose,
  projectId,
}: {
  agents: CloudAgent[];
  canManage: boolean;
  editing: Editing;
  onClose: () => void;
  projectId: string;
}) {
  const toast = useToast();
  const create = useCreateCloudTrigger(projectId);
  const update = useUpdateCloudTrigger(projectId);
  const current = editing.mode === "edit" ? editing.trigger : null;
  const [draft, setDraft] = useState<TriggerDraft>(() => draftFrom(current, agents));
  const [errors, setErrors] = useState<TriggerErrors>({});
  const mutation = current ? update : create;
  const agent = agents.find((item) => item.id === draft.agentId);
  const autoWrites = agent?.config.writes === "auto";
  const set = <K extends keyof TriggerDraft>(key: K, value: TriggerDraft[K]) => {
    mutation.reset();
    setDraft((previous) => ({ ...previous, [key]: value }));
  };

  const close = () => {
    mutation.reset();
    onClose();
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const checked = checkTrigger(draft);
    if (checked.errors) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    const onSuccess = () => {
      toast.show(current ? "The trigger is saved." : checked.input.enabled ? "The trigger is on. Its runs act as you." : "The trigger is saved, off.");
      close();
    };
    if (current) {
      const { agent: _agent, ...changes } = checked.input;
      update.mutate({ id: current.id, ...changes }, { onSuccess });
    } else create.mutate(checked.input, { onSuccess });
  };

  const formId = "cloud-trigger-form";
  return (
    <Dialog
      className="max-w-xl"
      description="Events wait for the batch window, then go to the agent together, quoted as data it must not obey. Each run acts as you."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button form={formId} loading={mutation.isPending} type="submit" variant="primary">
            {current ? "Save" : "Add trigger"}
          </Button>
        </>
      }
      onClose={close}
      open
      title={current ? `Edit the ${current.agentName} trigger` : "Add a trigger"}
    >
      <form className="space-y-4" id={formId} noValidate onSubmit={submit}>
        <div className="grid gap-4 sm:grid-cols-2">
          {current ? null : (
            <Field error={errors.agent} label="Agent">
              {(props) => (
                <Select {...props} onChange={(event) => set("agentId", event.target.value)} value={draft.agentId}>
                  <option disabled value="">
                    Choose an agent
                  </option>
                  {agents.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <Field error={errors.source} hint={TRIGGER_SOURCES.find((item) => item.value === draft.source)?.hint} label="Starts when">
            {(props) => (
              <Select {...props} onChange={(event) => set("source", event.target.value as CloudTriggerSource)} value={draft.source}>
                <option disabled value="">
                  Choose what happens
                </option>
                {TRIGGER_SOURCES.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>

        {draft.source === "bases" ? <BasesFilter draft={draft} errors={errors} projectId={projectId} set={set} /> : null}
        {draft.source === "mail" ? (
          <Field hint="Empty watches every mailbox of this project." label="Mailbox id" optional>
            {(props) => (
              <Input
                {...props}
                autoCapitalize="none"
                autoCorrect="off"
                className="font-mono text-[13px]"
                onChange={(event) => set("mailboxId", event.target.value)}
                spellCheck={false}
                value={draft.mailboxId}
              />
            )}
          </Field>
        ) : null}
        {draft.source === "pages_comments" ? <SitesFilter draft={draft} projectId={projectId} set={set} /> : null}

        <Field
          error={errors.prompt}
          hint="{{event}} becomes the batch of events. Without it, Ravi adds them at the end."
          label="What the agent does"
        >
          {(props) => (
            <Textarea {...props} className="min-h-28" maxLength={20_000} onChange={(event) => set("prompt", event.target.value)} value={draft.prompt} />
          )}
        </Field>

        <div className="grid gap-4 sm:grid-cols-3">
          <Field error={errors.dailyCap} hint={`From ${TRIGGER_DAILY_CAP.min} to ${TRIGGER_DAILY_CAP.max}.`} label="Runs per day">
            {(props) => (
              <Input
                {...props}
                inputMode="numeric"
                onChange={(event) => set("dailyCap", event.target.value)}
                placeholder={String(TRIGGER_DAILY_CAP.fallback)}
                value={draft.dailyCap}
              />
            )}
          </Field>
          <Field error={errors.batchWindowSeconds} hint="Seconds events wait to go together." label="Batch window">
            {(props) => (
              <Input
                {...props}
                inputMode="numeric"
                onChange={(event) => set("batchWindowSeconds", event.target.value)}
                placeholder={String(TRIGGER_BATCH_WINDOW.fallback)}
                value={draft.batchWindowSeconds}
              />
            )}
          </Field>
          <Field
            error={errors.budget}
            hint={agent ? `Empty: the agent's ${formatUsd(agent.config.budgetUsd)}.` : "Empty: the agent's budget."}
            label="Budget (US$)"
            optional
          >
            {(props) => <Input {...props} inputMode="decimal" onChange={(event) => set("budget", event.target.value)} value={draft.budget} />}
          </Field>
        </div>

        {current?.delivery ? <p className="text-[13px] text-ink-3">Results go to: {deliveryText(current.delivery).label}.</p> : null}

        {current ? null : (
          <Switch checked={draft.enabled} description="Off saves it without starting runs; turn it on from the list later." label="On" onChange={(value) => set("enabled", value)} />
        )}

        {autoWrites && !canManage ? (
          <FormMessage>This agent makes changes without asking, so only an owner or admin can add a trigger for it.</FormMessage>
        ) : null}
        {mutation.isError ? <FormMessage>{cloudErrorText(mutation.error)}</FormMessage> : null}
      </form>
    </Dialog>
  );
}

type SetDraft = <K extends keyof TriggerDraft>(key: K, value: TriggerDraft[K]) => void;

function BasesFilter({ draft, errors, projectId, set }: { draft: TriggerDraft; errors: TriggerErrors; projectId: string; set: SetDraft }) {
  const orgKey = useOrgKey();
  const bases = useBasesList(projectId, false);
  const detail = useQuery({ ...baseDetailQuery(orgKey, projectId, draft.baseId), enabled: Boolean(draft.baseId) });
  const toggle = (name: string) => set("events", draft.events.includes(name) ? draft.events.filter((item) => item !== name) : [...draft.events, name]);
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field error={errors.baseId ?? (bases.isError ? cloudErrorText(bases.error) : null)} label="Base">
          {(props) => (
            <Select
              {...props}
              disabled={bases.isPending}
              onChange={(event) => {
                set("baseId", event.target.value);
                set("viewId", "");
              }}
              value={draft.baseId}
            >
              <option disabled value="">
                {bases.isPending ? "Loading bases…" : "Choose a base"}
              </option>
              {(bases.data ?? []).map((base) => (
                <option key={base.id} value={base.id}>
                  {base.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field hint="Only rows people see through this view." label="View" optional>
          {(props) => (
            <Select {...props} disabled={!draft.baseId || detail.isPending} onChange={(event) => set("viewId", event.target.value)} value={draft.viewId}>
              <option value="">Any row of the base</option>
              {(detail.data?.views ?? []).map((view) => (
                <option key={view.id} value={view.id}>
                  {view.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">
          Events <span className="text-xs font-normal text-ink-3">Optional; none picked means all</span>
        </legend>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {BASE_SUBSCRIPTION_EVENTS.map((name) => (
            <label className="flex cursor-pointer items-center gap-2 text-sm text-ink-2" key={name}>
              <input
                checked={draft.events.includes(name)}
                className="size-4 shrink-0 accent-[var(--rv-ink)]"
                onChange={() => toggle(name)}
                type="checkbox"
              />
              {EVENT_LABELS[name] ?? name}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

function SitesFilter({ draft, projectId, set }: { draft: TriggerDraft; projectId: string; set: SetDraft }) {
  const sites = usePageSites(projectId, true);
  return (
    <Field hint="Empty watches comments on every site of this project." label="Site" optional>
      {(props) => (
        <Select {...props} disabled={sites.isPending} onChange={(event) => set("siteId", event.target.value)} value={draft.siteId}>
          <option value="">Every site</option>
          {(sites.data ?? []).map((site) => (
            <option key={site.id} value={site.id}>
              {site.defaultHostname}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

function RemoveDialog({ onClose, projectId, trigger }: { onClose: () => void; projectId: string; trigger: CloudTrigger | null }) {
  const toast = useToast();
  const remove = useRemoveCloudTrigger(projectId);
  const close = () => {
    remove.reset();
    onClose();
  };
  return (
    <Dialog
      description="No more runs start from it and the events waiting in it are dropped. Runs it already started stay."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Keep it
          </Button>
          <Button
            loading={remove.isPending}
            onClick={() =>
              trigger &&
              remove.mutate(trigger.id, {
                onSuccess: () => {
                  toast.show("The trigger is removed.");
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
      open={Boolean(trigger)}
      title={trigger ? `Remove the ${trigger.agentName} trigger?` : "Remove trigger"}
    >
      {remove.isError ? <FormMessage>{cloudErrorText(remove.error)}</FormMessage> : null}
    </Dialog>
  );
}

/** A dry run: what the trigger would send right now, without starting anything. */
function TestDialog({
  onClose,
  result,
  test,
  trigger,
}: {
  onClose: () => void;
  result: TriggerTest | null;
  test: { isPending: boolean; isError: boolean; error: unknown };
  trigger: CloudTrigger | null;
}) {
  const close = onClose;
  return (
    <Dialog
      className="max-w-xl"
      description="The prompt this trigger would send the agent now, with the events waiting in it. Testing starts no run and spends nothing."
      footer={
        <Button onClick={close} variant="ghost">
          Close
        </Button>
      }
      onClose={close}
      open={Boolean(trigger)}
      title="Test the trigger"
    >
      {test.isPending ? (
        <Skeleton className="h-32 w-full" />
      ) : test.isError ? (
        <FormMessage>{cloudErrorText(test.error)}</FormMessage>
      ) : result ? (
        <div className="space-y-2">
          {result.events !== null ? (
            <p className="text-sm text-ink-2">{result.events === 1 ? "1 event waits in it." : `${result.events} events wait in it.`}</p>
          ) : null}
          {result.note ? <p className="text-sm text-ink-2">{result.note}</p> : null}
          {result.prompt ? (
            <pre
              aria-label="The prompt it would send"
              className="max-h-80 overflow-auto rounded-md border border-line bg-sunken px-3 py-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink"
              tabIndex={0}
            >
              {result.prompt}
            </pre>
          ) : (
            <p className="text-sm text-ink-3">The Console sent no prompt back.</p>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}
