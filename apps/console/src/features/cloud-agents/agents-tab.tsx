"use client";

import { Archive, Bot, Brain, Check, CloudUpload, KeyRound, MoreHorizontal, Play, RefreshCw, ShieldCheck } from "lucide-react";
import { useState } from "react";

import { useWorkspace } from "@/features/shell/workspace";
import type { CloudLibraryAgent } from "@/server/console/cloud-agents/library-agents";
import type { CloudAgent, CloudManifest } from "@/server/console/cloud-agents/types";
import { Badge } from "@/ui/badge";
import { Button, IconButton } from "@/ui/button";
import { CodeBlock } from "@/ui/copy";
import { Field, FormMessage, Input, Select } from "@/ui/form";
import { DetailList, Mono, Section } from "@/ui/layout";
import { List, ListRow } from "@/ui/list";
import { Dialog, Drawer, Menu, MenuItem, MenuSeparator } from "@/ui/overlay";
import { EmptyState, ErrorState, ListSkeleton, Notice, Skeleton } from "@/ui/states";
import { formatDate, RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";

import {
  cloudErrorText,
  isUnavailable,
  useApproveCloudAgent,
  useArchiveCloudAgent,
  useCloudAgents,
  useCloudSecrets,
  useCloudWorkers,
  useDeployableAgents,
  useDeployCloudAgent,
  useResetAgentMemory,
  useSetAgentCap,
} from "./api";
import { CloudFrame, CloudProjectGate, cloudTabPath, type CloudScope } from "./cloud-frame";
import { agentPause, agentStatus, describeCron, formatUsd, manifestLines, workerStatus } from "./format";
import { parseUsdCap } from "./forms";
import { RunDialog } from "./run-dialog";

const PUBLISH_COMMAND = "ravi agents publish <agent> --scope org --execute";

export function CloudAgentsScreen({ projectId }: { projectId: string }) {
  return (
    <CloudProjectGate projectRef={projectId}>
      {(scope) => <AgentsArea scope={scope} />}
    </CloudProjectGate>
  );
}

function AgentsArea({ scope }: { scope: CloudScope }) {
  const [deployOpen, setDeployOpen] = useState(false);
  const agents = useCloudAgents(scope.project.id);
  const hasAgents = Boolean(agents.data?.length);
  return (
    <CloudFrame
      actions={
        scope.availability.canWrite && hasAgents ? (
          <Button icon={CloudUpload} onClick={() => setDeployOpen(true)}>
            Deploy an agent
          </Button>
        ) : null
      }
      scope={scope}
      tab="agents"
    >
      <AgentsList onDeploy={() => setDeployOpen(true)} scope={scope} />
      <DeployDialog onClose={() => setDeployOpen(false)} open={deployOpen} projectId={scope.project.id} />
    </CloudFrame>
  );
}

function AgentsList({ onDeploy, scope }: { onDeploy: () => void; scope: CloudScope }) {
  const { organization } = useWorkspace();
  const { project, availability, credential, settings } = scope;
  const agents = useCloudAgents(project.id);
  const library = useDeployableAgents(project.id);
  const [running, setRunning] = useState<CloudAgent | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<CloudAgent | null>(null);
  const list = agents.data ?? [];
  const details = list.find((agent) => agent.id === detailsId) ?? null;
  const canWrite = availability.canWrite;
  const keyMissing = credential?.status === "missing" && settings?.billingMode !== "credits";

  return (
    <>
      {agents.isPending ? (
        <ListSkeleton rows={3} />
      ) : agents.isError ? (
        <ErrorState error={agents.error} onRetry={() => void agents.refetch()} role={organization.roleLabel} />
      ) : list.length === 0 ? (
        <AgentsEmpty
          canManageKey={availability.canManageKey}
          canWrite={canWrite}
          keyMissing={keyMissing}
          library={library.data}
          onDeploy={onDeploy}
          projectId={project.id}
        />
      ) : (
        <div className="space-y-3">
          <List label="Cloud agents">
            {list.map((agent) => (
              <AgentRow
                agent={agent}
                canManage={availability.canManageKey}
                canWrite={canWrite}
                key={agent.id}
                library={library.data?.find((item) => item.itemId === agent.library.itemId)}
                onArchive={() => setArchiving(agent)}
                onOpen={() => setDetailsId(agent.id)}
                onRun={() => setRunning(agent)}
                projectId={project.id}
              />
            ))}
          </List>
          {!canWrite ? (
            <p className="text-[13px] text-ink-3">You can see these agents and their runs. Owners, admins and developers deploy and run them.</p>
          ) : null}
        </div>
      )}

      {running ? <RunDialog agent={running} onClose={() => setRunning(null)} projectId={project.id} /> : null}
      <AgentDrawer
        agent={details}
        canManage={availability.canManageKey}
        canWrite={canWrite}
        onClose={() => setDetailsId(null)}
        onRun={(agent) => {
          setDetailsId(null);
          setRunning(agent);
        }}
        projectId={project.id}
      />
      <ArchiveDialog agent={archiving} onClose={() => setArchiving(null)} projectId={project.id} />
    </>
  );
}

/** Whether a person can start a run of the agent right now, and why not. */
export function runBlocker(agent: CloudAgent): string | null {
  if (agent.status === "archived") return "It's archived.";
  if (agent.status === "awaiting_approval") return "An owner or admin approves what it can do first.";
  if (agent.cap.pausedAt) return agentPause(agent);
  return null;
}

function AgentsEmpty({
  canManageKey,
  canWrite,
  keyMissing,
  library,
  onDeploy,
  projectId,
}: {
  canManageKey: boolean;
  canWrite: boolean;
  keyMissing: boolean;
  library: CloudLibraryAgent[] | undefined;
  onDeploy: () => void;
  projectId: string;
}) {
  if (keyMissing) {
    return (
      <EmptyState
        action={
          canManageKey ? (
            <Button href={cloudTabPath(projectId, "settings")} icon={KeyRound} variant="primary">
              Add the API key
            </Button>
          ) : null
        }
        description={
          canManageKey
            ? "Cloud agents run with this organization's own Anthropic API key, or with Ravi credits. Add the key in Settings, then deploy an agent from the Library."
            : "Cloud agents run with this organization's own Anthropic API key. Ask an owner or admin to add it in Settings."
        }
        headingLevel={2}
        icon={KeyRound}
        title="Add an Anthropic API key first"
      />
    );
  }
  if (library && library.length === 0) {
    return (
      <EmptyState
        action={<Button href={cloudTabPath(projectId, "catalog")}>Browse the catalog</Button>}
        description="A cloud agent is a Library agent: its AGENTS.md, skills and agent.json. Install one from the catalog, or publish your own from a machine where Ravi is logged in to this organization."
        headingLevel={2}
        icon={Bot}
        title="No Library agents to deploy yet"
      >
        <CodeBlock code={PUBLISH_COMMAND} label="From the terminal" />
      </EmptyState>
    );
  }
  return (
    <EmptyState
      action={
        canWrite ? (
          <Button icon={CloudUpload} onClick={onDeploy} variant="primary">
            Deploy an agent
          </Button>
        ) : null
      }
      description={
        canWrite
          ? "Pick an agent from the Library. Ravi prepares it once with its instructions, skills and tools."
          : "Nobody has deployed a Library agent to this project yet. Owners, admins and developers can."
      }
      headingLevel={2}
      icon={Bot}
      title="No cloud agents in this project yet"
    />
  );
}

function AgentRow({
  agent,
  canManage,
  canWrite,
  library,
  onArchive,
  onOpen,
  onRun,
  projectId,
}: {
  agent: CloudAgent;
  canManage: boolean;
  canWrite: boolean;
  library: CloudLibraryAgent | undefined;
  onArchive: () => void;
  onOpen: () => void;
  onRun: () => void;
  projectId: string;
}) {
  const toast = useToast();
  const deploy = useDeployCloudAgent(projectId);
  const status = agentStatus(agent);
  const paused = agentPause(agent);
  const blocked = runBlocker(agent);
  const newer = library && agent.library.version !== null && library.version > agent.library.version ? library.version : null;
  const redeploy = () => {
    if (deploy.isPending) return;
    deploy.mutate(
      { agent: agent.library.itemId },
      {
        onError: (error) => toast.show(cloudErrorText(error), "err"),
        onSuccess: ({ agent: deployed, changed }) =>
          toast.show(changed ? `${deployed.name} now runs version ${deployed.library.version ?? "latest"}.` : `${deployed.name} was already up to date.`),
      },
    );
  };

  return (
    <ListRow
      actions={
        <>
          {agent.status === "awaiting_approval" && canManage ? (
            <Button icon={ShieldCheck} onClick={onOpen} size="sm">
              Review
            </Button>
          ) : canWrite && !blocked ? (
            <Button icon={Play} onClick={onRun} size="sm">
              Run
            </Button>
          ) : null}
          {canWrite ? (
            <Menu
              align="end"
              label={`Actions for ${agent.name}`}
              trigger={(props) => <IconButton {...props} icon={MoreHorizontal} label={`Actions for ${agent.name}`} size="sm" />}
            >
              <MenuItem
                description={deploy.isPending ? "Deploying now" : newer ? `Version ${newer} is in the Library` : "Picks up the latest Library version"}
                icon={RefreshCw}
                onSelect={redeploy}
              >
                Redeploy
              </MenuItem>
              <MenuSeparator />
              <MenuItem description="Its schedules stop; runs stay" icon={Archive} onSelect={onArchive} tone="danger">
                Archive
              </MenuItem>
            </Menu>
          ) : null}
        </>
      }
      description={
        <>
          <span className="font-mono text-[12px]">
            {agent.library.scope}/{agent.library.slug}
            {agent.library.version ? ` v${agent.library.version}` : ""}
          </span>
          <span> · {formatUsd(agent.config.budgetUsd)} per run</span>
          {agent.cap.monthlyCapUsd !== null ? (
            <span>
              {" "}
              · {formatUsd(agent.cap.monthSpentUsd)} of {formatUsd(agent.cap.monthlyCapUsd)} this month
            </span>
          ) : null}
        </>
      }
      meta={deploy.isPending ? <span>Deploying…</span> : agent.deployedAt ? <span>Deployed <RelativeTime value={agent.deployedAt} /></span> : null}
      onClick={onOpen}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{agent.name}</span>
          <Badge dot={agent.status !== "ready"} tone={status.tone}>
            {status.label}
          </Badge>
          {paused ? (
            <Badge dot tone="warn">
              Paused
            </Badge>
          ) : null}
          {newer ? <Badge tone="info">Version {newer} available</Badge> : null}
        </span>
      }
    />
  );
}

function AgentDrawer({
  agent,
  canManage,
  canWrite,
  onClose,
  onRun,
  projectId,
}: {
  agent: CloudAgent | null;
  canManage: boolean;
  canWrite: boolean;
  onClose: () => void;
  onRun: (agent: CloudAgent) => void;
  projectId: string;
}) {
  const blocked = agent ? runBlocker(agent) : null;
  return (
    <Drawer
      actions={
        agent && canWrite && !blocked ? (
          <Button icon={Play} onClick={() => onRun(agent)} size="sm" variant="primary">
            Run
          </Button>
        ) : null
      }
      description={agent ? `${agent.library.scope}/${agent.library.slug}` : undefined}
      onClose={onClose}
      open={Boolean(agent)}
      title={agent?.name ?? ""}
    >
      {agent ? <AgentDetails agent={agent} canManage={canManage} projectId={projectId} /> : null}
    </Drawer>
  );
}

/** Everything a person needs to trust an agent: what it can do, what it costs, where it runs, what it needs. */
export function AgentDetails({ agent, canManage, projectId }: { agent: CloudAgent; canManage: boolean; projectId: string }) {
  const status = agentStatus(agent);
  const manifest = agent.manifest.value ?? manifestFromConfig(agent);
  return (
    <div className="space-y-6">
      {agent.status === "awaiting_approval" ? <ApprovalNotice agent={agent} canManage={canManage} projectId={projectId} /> : null}
      {agent.cap.pausedAt ? (
        <Notice title="Paused for the rest of the month" tone="warn">
          {agentPause(agent)} Schedules and triggers skip it, and new runs can&apos;t start until the 1st
          {canManage ? " or until you raise its cap below." : " or until an owner or admin raises its cap."}
        </Notice>
      ) : null}
      {agent.lastError ? (
        <Notice title="The last deploy failed" tone="err">
          {agent.lastError}
        </Notice>
      ) : null}

      <Section title="What it can do">
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2">
          {manifestLines(manifest).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {agent.manifest.approved && agent.manifest.approvedBy ? (
          <p className="text-[13px] text-ink-3">
            Approved by {agent.manifest.approvedBy.name}
            {agent.manifest.approvedAt ? (
              <>
                {" "}
                <RelativeTime value={agent.manifest.approvedAt} />
              </>
            ) : null}
            .
          </p>
        ) : null}
      </Section>

      <CapSection agent={agent} canManage={canManage} projectId={projectId} />
      <PlacementSection agent={agent} projectId={projectId} />
      {agent.config.secrets.length ? <SecretsNeeded agent={agent} projectId={projectId} /> : null}
      {agent.config.memory ? <MemorySection agent={agent} canManage={canManage} projectId={projectId} /> : null}

      <Section title="Details">
        <DetailList
          items={[
            { label: "Status", value: <Badge tone={status.tone}>{status.label}</Badge> },
            { label: "Library version", value: agent.library.version ? `Version ${agent.library.version}` : "Not deployed yet" },
            { label: "Model", value: agent.model ? <Mono>{agent.model}</Mono> : "Not set" },
            { label: "Budget per run", value: `${formatUsd(agent.config.budgetUsd)}, a run stops when it reaches it` },
            agent.config.outcome
              ? { label: "Rubric", value: `Checked up to ${agent.config.outcome.maxIterations} times before it finishes` }
              : null,
            agent.config.schedule
              ? { label: "Suggested schedule", value: `${describeCron(agent.config.schedule.cron)} (${agent.config.schedule.timezone})` }
              : null,
            agent.deployedAt
              ? { label: "Deployed", value: `${formatDate(agent.deployedAt, true)}${agent.deployedBy ? ` by ${agent.deployedBy.name}` : ""}` }
              : null,
          ]}
        />
        <p className="text-[13px] text-ink-3">
          These come from the agent&apos;s <span className="font-mono">agent.json</span> in the Library. Change them there and redeploy.
        </p>
      </Section>
    </div>
  );
}

/** A manifest from the agent's settings, for agents deployed before Ravi kept manifests. */
function manifestFromConfig(agent: CloudAgent): CloudManifest {
  const config = agent.config;
  return {
    model: agent.model ?? "",
    provider: config.provider,
    placement: config.placement,
    writes: config.writes,
    networking: config.networking,
    allowedHosts: [],
    mcpServers: config.mcpServers,
    raviOps: config.raviMcp ? ["Ravi tools"] : [],
    secrets: config.secrets,
    repositories: config.repositories,
    memory: config.memory,
    office: config.office,
    web: config.web,
    askHuman: config.askHuman,
    workflows: config.workflows,
  };
}

function ApprovalNotice({ agent, canManage, projectId }: { agent: CloudAgent; canManage: boolean; projectId: string }) {
  const approve = useApproveCloudAgent(projectId);
  const toast = useToast();
  return (
    <Notice icon={ShieldCheck} title="Waiting for an owner or admin to approve it" tone="warn">
      <p>
        {agent.catalogEntryId ? "It came from the catalog. " : ""}
        Read what it can do below. It can&apos;t run until {canManage ? "you approve" : "an owner or admin approves"} exactly this.
      </p>
      {canManage ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            icon={Check}
            loading={approve.isPending}
            onClick={() =>
              approve.mutate(agent.id, {
                onSuccess: () => toast.show(`${agent.name} is approved and can run.`),
              })
            }
            size="sm"
            variant="primary"
          >
            Approve what it can do
          </Button>
        </div>
      ) : null}
      {approve.isError ? (
        <div className="mt-2">
          <FormMessage>{cloudErrorText(approve.error)}</FormMessage>
        </div>
      ) : null}
    </Notice>
  );
}

function CapSection({ agent, canManage, projectId }: { agent: CloudAgent; canManage: boolean; projectId: string }) {
  const save = useSetAgentCap(projectId);
  const toast = useToast();
  const current = agent.cap.monthlyCapUsd === null ? "" : String(agent.cap.monthlyCapUsd);
  const [value, setValue] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseUsdCap(value);
    if (parsed.error !== null) {
      setError(parsed.error);
      return;
    }
    setError(null);
    save.mutate(
      { agentId: agent.id, monthlyCapUsd: parsed.value },
      {
        onError: (failure) => setError(cloudErrorText(failure)),
        onSuccess: () => toast.show(parsed.value === null ? `${agent.name} has no cap of its own now.` : `${agent.name} pauses at ${formatUsd(parsed.value)} a month.`),
      },
    );
  };
  return (
    <Section title="Monthly cap">
      <p className="text-sm text-ink-2">
        {formatUsd(agent.cap.monthSpentUsd)} spent this month
        {agent.cap.monthlyCapUsd !== null ? ` of ${formatUsd(agent.cap.monthlyCapUsd)}. It pauses when it reaches the cap.` : ". No cap: each run still stops at its own budget."}
      </p>
      {canManage ? (
        <form className="space-y-1.5" noValidate onSubmit={submit}>
          <Field error={error} hint="Empty uses the cap in the agent's agent.json, if it has one. Raising it lifts a pause at once." label="Cap in US$ per month">
            {(props) => (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  {...props}
                  className="w-32"
                  inputMode="decimal"
                  onChange={(event) => {
                    save.reset();
                    setValue(event.target.value);
                  }}
                  placeholder="No cap"
                  value={value}
                />
                <Button disabled={value.trim() === current} loading={save.isPending} size="sm" type="submit">
                  Save cap
                </Button>
              </div>
            )}
          </Field>
        </form>
      ) : null}
    </Section>
  );
}

function PlacementSection({ agent, projectId }: { agent: CloudAgent; projectId: string }) {
  const onMachine = agent.config.placement === "installation";
  const workers = useCloudWorkers(projectId, onMachine);
  const worker = workers.data?.find((item) => item.agentId === agent.id) ?? null;
  const state = worker ? workerStatus(worker.status) : null;
  return (
    <Section title="Where it runs">
      {onMachine ? (
        <div className="space-y-2 text-sm text-ink-2">
          <p>
            On a machine of this organization that runs Ravi
            {agent.placementInstallationId ? (
              <>
                {" "}
                (installation <Mono>{agent.placementInstallationId.slice(0, 8)}</Mono>)
              </>
            ) : null}
            . Its commands run there, not in the cloud.
          </p>
          {workers.isPending ? (
            <Skeleton className="h-5 w-40" />
          ) : worker && state ? (
            <p className="flex flex-wrap items-center gap-2">
              <Badge dot tone={state.tone}>
                {state.label}
              </Badge>
              <span className="text-[13px] text-ink-3">
                {state.hint}
                {worker.lastSeenAt ? (
                  <>
                    {" "}
                    Last seen <RelativeTime value={worker.lastSeenAt} />.
                  </>
                ) : null}
              </span>
            </p>
          ) : (
            <p className="text-[13px] text-ink-3">
              {workers.isError && !isUnavailable(workers.error)
                ? cloudErrorText(workers.error)
                : "Its worker hasn't reported here yet. On that machine, run ravi cloud worker enable --execute."}
            </p>
          )}
          {worker?.lastError ? <p className="text-[13px] text-err">{worker.lastError}</p> : null}
        </div>
      ) : (
        <p className="text-sm text-ink-2">{agent.config.provider === "ravi" ? "In Ravi's own cloud sandbox." : "In a cloud sandbox at Anthropic."}</p>
      )}
    </Section>
  );
}

function SecretsNeeded({ agent, projectId }: { agent: CloudAgent; projectId: string }) {
  const secrets = useCloudSecrets(projectId);
  const known = new Set((secrets.data ?? []).map((secret) => secret.name));
  const missing = secrets.data ? agent.config.secrets.filter((name) => !known.has(name)) : [];
  return (
    <Section
      actions={
        <Button href={cloudTabPath(projectId, "secrets")} size="sm" variant="ghost">
          Secrets
        </Button>
      }
      title="Secrets it needs"
    >
      <ul aria-label={`Secrets ${agent.name} needs`} className="flex flex-wrap gap-2">
        {agent.config.secrets.map((name) => {
          const absent = Boolean(secrets.data) && !known.has(name);
          return (
            <li className="flex items-center gap-1.5" key={name}>
              <Mono>{name}</Mono>
              {secrets.data ? (
                <Badge dot tone={absent ? "err" : "ok"}>
                  {absent ? "Missing" : "Set"}
                </Badge>
              ) : null}
            </li>
          );
        })}
      </ul>
      {missing.length ? (
        <p className="text-[13px] text-err">
          {missing.length === 1 ? "A run can't start until this secret is set." : "A run can't start until these secrets are set."} Only names show here;
          values never leave Ravi.
        </p>
      ) : secrets.isError ? (
        <p className="text-[13px] text-ink-3">Ravi couldn&apos;t check which of these are set.</p>
      ) : (
        <p className="text-[13px] text-ink-3">Ravi adds their values on the way out, only to the hosts each one allows. They never enter the sandbox.</p>
      )}
    </Section>
  );
}

function MemorySection({ agent, canManage, projectId }: { agent: CloudAgent; canManage: boolean; projectId: string }) {
  const [resetOpen, setResetOpen] = useState(false);
  const reset = useResetAgentMemory(projectId);
  const toast = useToast();
  const perPerson = agent.config.memory === "person";
  const close = () => {
    reset.reset();
    setResetOpen(false);
  };
  return (
    <Section
      actions={
        canManage ? (
          <Button icon={Brain} onClick={() => setResetOpen(true)} size="sm" variant="danger">
            Reset memory
          </Button>
        ) : null
      }
      title="Memory"
    >
      <p className="text-sm text-ink-2">
        {perPerson
          ? "It keeps a separate memory for each person it acts for, across runs."
          : "It keeps one memory across runs, shared by everyone who runs it."}
      </p>
      <Dialog
        description={
          perPerson
            ? "It forgets what it learned with every person. Runs going now keep what they have; new runs start blank."
            : "It forgets what it learned. Runs going now keep what they have; new runs start blank."
        }
        footer={
          <>
            <Button onClick={close} variant="ghost">
              Keep it
            </Button>
            <Button
              loading={reset.isPending}
              onClick={() =>
                reset.mutate(agent.id, {
                  onSuccess: () => {
                    toast.show(`${agent.name}'s memory is reset.`);
                    close();
                  },
                })
              }
              variant="danger"
            >
              Reset memory
            </Button>
          </>
        }
        onClose={close}
        open={resetOpen}
        title={`Reset ${agent.name}'s memory?`}
      >
        {reset.isError ? <FormMessage>{cloudErrorText(reset.error)}</FormMessage> : null}
      </Dialog>
    </Section>
  );
}

function DeployDialog({ onClose, open, projectId }: { onClose: () => void; open: boolean; projectId: string }) {
  const toast = useToast();
  const library = useDeployableAgents(projectId, open);
  const deploy = useDeployCloudAgent(projectId);
  const [choice, setChoice] = useState("");
  const [choiceError, setChoiceError] = useState<string | null>(null);
  const options = library.data ?? [];
  const selected = options.find((item) => item.itemId === choice) ?? null;

  const close = () => {
    deploy.reset();
    setChoice("");
    setChoiceError(null);
    onClose();
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected) {
      setChoiceError("Pick the agent to deploy.");
      return;
    }
    setChoiceError(null);
    deploy.mutate(
      { agent: selected.itemId },
      {
        onSuccess: ({ agent, changed, warnings }) => {
          const base =
            agent.status === "awaiting_approval"
              ? `${agent.name} is deployed and waits for an owner or admin to approve what it can do.`
              : changed
                ? `${agent.name} is deployed and ready to run.`
                : `${agent.name} was already up to date.`;
          toast.show(warnings.length ? `${base} ${warnings.join(" ")}` : base);
          close();
        },
      },
    );
  };

  const formId = "deploy-cloud-agent-form";
  return (
    <Dialog
      className="max-w-lg"
      description="Ravi prepares the agent's Library version with its instructions, skills and tools. Deploying again picks up a newer version."
      footer={
        options.length ? (
          <>
            <Button onClick={close} variant="ghost">
              Cancel
            </Button>
            <Button form={formId} loading={deploy.isPending} type="submit" variant="primary">
              Deploy
            </Button>
          </>
        ) : undefined
      }
      onClose={close}
      open={open}
      title="Deploy a Library agent"
    >
      {library.isPending ? (
        <ListSkeleton rows={2} />
      ) : library.isError ? (
        <ErrorState error={library.error} onRetry={() => void library.refetch()} />
      ) : options.length === 0 ? (
        <div className="space-y-3 text-sm text-ink-2">
          <p>No agent is published to this project&apos;s or the organization&apos;s Library yet. Publish one from your machine first.</p>
          <CodeBlock code={PUBLISH_COMMAND} label="From the terminal" />
        </div>
      ) : (
        <form className="space-y-4" id={formId} noValidate onSubmit={submit}>
          <Field error={choiceError} hint={selected?.description || "Agents of this project and of the whole organization."} label="Agent">
            {(props) => (
              <Select
                {...props}
                autoFocus
                onChange={(event) => {
                  deploy.reset();
                  setChoice(event.target.value);
                  setChoiceError(null);
                }}
                value={choice}
              >
                <option disabled value="">
                  Choose an agent
                </option>
                {options.map((item) => (
                  <option key={item.itemId} value={item.itemId}>
                    {item.name}, version {item.version}
                    {item.scope === "org" ? " (organization)" : ""}
                    {item.deployed ? (item.deployed.version === item.version ? ", deployed" : `, version ${item.deployed.version ?? "?"} deployed`) : ""}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {deploy.isError ? <FormMessage>{cloudErrorText(deploy.error)}</FormMessage> : null}
        </form>
      )}
    </Dialog>
  );
}

function ArchiveDialog({ agent, onClose, projectId }: { agent: CloudAgent | null; onClose: () => void; projectId: string }) {
  const toast = useToast();
  const archive = useArchiveCloudAgent(projectId);
  const close = () => {
    archive.reset();
    onClose();
  };
  return (
    <Dialog
      description="It leaves this list and its schedules are turned off. Its runs and their results stay. You can deploy it again from the Library."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Keep it
          </Button>
          <Button
            loading={archive.isPending}
            onClick={() =>
              agent &&
              archive.mutate(agent.id, {
                onSuccess: () => {
                  toast.show(`${agent.name} is archived.`);
                  close();
                },
              })
            }
            variant="danger"
          >
            Archive
          </Button>
        </>
      }
      onClose={close}
      open={Boolean(agent)}
      title={agent ? `Archive ${agent.name}?` : "Archive"}
    >
      {archive.isError ? <FormMessage>{cloudErrorText(archive.error)}</FormMessage> : null}
    </Dialog>
  );
}
