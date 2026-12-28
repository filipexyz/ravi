"use client";

// Reads and writes for cloud agents. Every call goes to the Console session
// envelope (`/api/console/cloud-agents/...`); query keys are scoped to the
// organization. A run's detail and events refresh on their own while it is
// active, and lists refresh while one of their runs is.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api, ApiError, describeError } from "@/lib/api/client";
import { withOrganizationParam } from "@/lib/api/organization";
import { useOrgKey } from "@/features/shell/workspace";
import type { CloudLibraryAgent } from "@/server/console/cloud-agents/library-agents";
import type { CloudAgentsAvailability } from "@/server/console/cloud-agents/service";
import type {
  CloudAgent,
  CloudBillingMode,
  CloudCatalogEntry,
  CloudCatalogPack,
  CloudCreditEntry,
  CloudCredits,
  CloudCredential,
  CloudOrgSettings,
  CloudRun,
  CloudRunEvent,
  CloudRunStatus,
  CloudSchedule,
  CloudSecret,
  CloudTrigger,
  CloudWorker,
} from "@/server/console/cloud-agents/types";

import { ACTIVE_LIST_REFRESH_MS, ACTIVE_RUN_REFRESH_MS, isActiveRun } from "./format";
import type { TriggerInput } from "./forms";
import type { RunFileInput } from "./run-files";

const RUNS_PAGE = 25;
/** The events route answers at most this many per call. */
const EVENTS_PAGE = 200;
const EVENTS_MAX_PAGES = 10;

export function cloudPath(...parts: string[]) {
  return `/api/console/cloud-agents${parts.map((part) => `/${encodeURIComponent(part)}`).join("")}`;
}

/** The download link of a run output; a plain link can't send the organization header. */
export function outputHref(runId: string, outputId: string) {
  return withOrganizationParam(cloudPath("runs", runId, "outputs", outputId));
}

const CODE_TEXT: Record<string, string> = {
  cloud_agents_unconfigured: "Cloud agents aren't set up on this Console yet.",
  cloud_agents_not_enabled: "Cloud agents aren't turned on for this organization.",
  cloud_credential_missing: "Add the organization's Anthropic API key under Cloud agents settings first.",
  cloud_credential_invalid: "Anthropic rejected the organization's API key. An owner or admin can replace it under Cloud agents settings.",
  cloud_run_not_active: "This run no longer takes that action.",
  cloud_secret_missing: "A secret this agent needs isn't set. An owner or admin adds it under Secrets.",
  cloud_monthly_cap_reached: "This agent or the organization reached its monthly cap. An owner or admin can raise it.",
  cloud_credits_insufficient: "The organization's Ravi credits don't cover this run's budget. Top up under Credits.",
  cloud_agent_awaiting_approval: "An owner or admin approves what this agent can do before it runs.",
  cloud_worker_offline: "The machine that runs this agent hasn't checked in for two minutes. Start Ravi there and try again.",
  cloud_question_not_open: "This question was already answered or expired.",
  idempotency_conflict: "This request was already sent with different values. Try again.",
};

const MISSING_ROUTE = "Unknown cloud agents route.";

/** The Console answered that it has no such route: the feature isn't on this deployment yet. */
export function isUnavailable(error: unknown) {
  return error instanceof ApiError && error.status === 404 && (error.code === "not_found" || error.code === "http_404") && (error.message === MISSING_ROUTE || error.message === error.code);
}

/** One sentence for a failed cloud agents call: the server's message when it has one. */
export function cloudErrorText(error: unknown) {
  if (error instanceof ApiError) {
    if (isUnavailable(error)) return "This Console doesn't support that yet.";
    if (error.status < 500 && error.message && error.message !== error.code) return error.message;
    if (CODE_TEXT[error.code]) return CODE_TEXT[error.code]!;
    // Provider failures carry a short summary of what the provider said; it beats "something went wrong".
    if (error.code === "provider_error" && error.message && error.message !== error.code) return `The provider refused: ${error.message}`;
  }
  return describeError(error);
}

export function useCloudAvailability() {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<{ availability: CloudAgentsAvailability; viewerId: string }>(cloudPath("availability")),
    queryKey: orgKey("cloud-agents", "availability"),
    staleTime: 60_000,
  });
}

// ---------------------------------------------------------------------------
// Credential

export function useCloudCredential(enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled,
    queryFn: () => api.get<{ credential: CloudCredential }>(cloudPath("credential")),
    queryKey: orgKey("cloud-agents", "credential"),
    select: (data) => data.credential,
  });
}

function useCredentialMutation<T>(send: (input: T) => Promise<{ credential: CloudCredential }>) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: (data) => queryClient.setQueryData(orgKey("cloud-agents", "credential"), data),
  });
}

export function useSetCloudCredential() {
  return useCredentialMutation((input: { apiKey: string; monthlyAlertUsd?: number | null }) =>
    api.post<{ credential: CloudCredential }>(cloudPath("credential"), { provider: "anthropic", ...input }),
  );
}

export function useSetCloudMonthlyAlert() {
  return useCredentialMutation((monthlyAlertUsd: number | null) =>
    api.post<{ credential: CloudCredential }>(cloudPath("credential", "alert"), { monthlyAlertUsd }),
  );
}

export function useRemoveCloudCredential() {
  return useCredentialMutation(() => api.post<{ credential: CloudCredential }>(cloudPath("credential", "remove")));
}

// ---------------------------------------------------------------------------
// Agents

export function useCloudAgents(projectId: string) {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<{ agents: CloudAgent[] }>(`${cloudPath("agents")}?project=${encodeURIComponent(projectId)}`),
    queryKey: orgKey("cloud-agents", projectId, "agents"),
    select: (data) => data.agents,
  });
}

export function useDeployableAgents(projectId: string, enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled,
    queryFn: () => api.get<{ agents: CloudLibraryAgent[] }>(`${cloudPath("library-agents")}?project=${encodeURIComponent(projectId)}`),
    queryKey: orgKey("cloud-agents", projectId, "library-agents"),
    select: (data) => data.agents,
  });
}

export function useAgentHeartbeat(agentId: string | null) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled: Boolean(agentId),
    queryFn: () => api.get<{ heartbeat: string | null }>(cloudPath("agents", agentId!, "heartbeat")),
    queryKey: orgKey("cloud-agents", "agents", agentId, "heartbeat"),
    select: (data) => data.heartbeat,
    staleTime: 5 * 60_000,
  });
}

export function useDeployCloudAgent(projectId: string) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { agent: string; version?: number }) =>
      api.post<{ agent: CloudAgent; changed: boolean; warnings: string[] }>(cloudPath("agents", "deploy"), { project: projectId, ...input }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId) }),
  });
}

export function useArchiveCloudAgent(projectId: string) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => api.post<{ agent: CloudAgent }>(cloudPath("agents", agentId, "archive")),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId) }),
  });
}

// ---------------------------------------------------------------------------
// Runs

export type RunFilter = "all" | "active" | "attention" | "finished";

const FILTER_STATUSES: Record<RunFilter, CloudRunStatus[] | null> = {
  all: null,
  active: ["starting", "running", "waiting_approval", "waiting_input"],
  attention: ["waiting_approval", "waiting_input"],
  finished: ["completed", "failed", "stopped", "budget_exceeded"],
};

/** A page of runs, newest first; `cursor` continues from a previous page. */
export function useCloudRuns(projectId: string, options: { filter?: RunFilter; agentId?: string | null; cursor?: string | null } = {}) {
  const orgKey = useOrgKey();
  const filter = options.filter ?? "all";
  const params = new URLSearchParams({ project: projectId, limit: String(RUNS_PAGE) });
  const statuses = FILTER_STATUSES[filter];
  if (statuses) params.set("status", statuses.join(","));
  if (options.agentId) params.set("agent", options.agentId);
  if (options.cursor) params.set("cursor", options.cursor);
  return useQuery({
    queryFn: () => api.get<{ runs: CloudRun[]; cursor: string | null }>(`${cloudPath("runs")}?${params.toString()}`),
    queryKey: orgKey("cloud-agents", projectId, "runs", filter, options.agentId ?? null, options.cursor ?? null),
    refetchInterval: (query) => (query.state.data?.runs.some(isActiveRun) ? ACTIVE_LIST_REFRESH_MS : false),
  });
}

export function useCloudRun(runId: string) {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<{ run: CloudRun }>(cloudPath("runs", runId)),
    queryKey: orgKey("cloud-agents", "run", runId),
    refetchInterval: (query) => {
      const run = query.state.data?.run;
      return run && isActiveRun(run) ? ACTIVE_RUN_REFRESH_MS : false;
    },
    select: (data) => data.run,
  });
}

type EventsData = { events: CloudRunEvent[]; cursor: string | null };

/**
 * The run's events, oldest first. Each refresh asks only for what came after
 * the last one it has and appends it, so a long run is read once.
 */
export function useCloudRunEvents(runId: string, live: boolean) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const queryKey = orgKey("cloud-agents", "run", runId, "events");
  return useQuery({
    queryFn: async (): Promise<EventsData> => {
      const previous = queryClient.getQueryData<EventsData>(queryKey);
      const events = [...(previous?.events ?? [])];
      let cursor = previous?.cursor ?? null;
      for (let page = 0; page < EVENTS_MAX_PAGES; page += 1) {
        const query = cursor ? `?after=${encodeURIComponent(cursor)}` : "";
        const next = await api.get<EventsData>(`${cloudPath("runs", runId, "events")}${query}`);
        const known = new Set(events.map((event) => event.seq));
        events.push(...next.events.filter((event) => !known.has(event.seq)));
        cursor = next.cursor ?? cursor;
        if (next.events.length < EVENTS_PAGE) break;
      }
      return { events, cursor };
    },
    queryKey,
    refetchInterval: live ? ACTIVE_RUN_REFRESH_MS : false,
  });
}

function useRunMutation<T>(runId: string, send: (input: T) => Promise<{ run: CloudRun }>) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: (data) => {
      queryClient.setQueryData(orgKey("cloud-agents", "run", runId), { run: data.run });
      void queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", "run", runId) });
      void queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", data.run.projectId, "runs") });
    },
  });
}

export type StartRunInput = { agent: string; prompt: string; budgetUsd?: number; idempotencyKey: string; files?: RunFileInput[] };

export function useStartCloudRun(projectId: string) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StartRunInput) => api.post<{ run: CloudRun }>(cloudPath("runs"), { project: projectId, ...input }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId, "runs") }),
  });
}

export function useSendCloudRunMessage(runId: string) {
  return useRunMutation(runId, (text: string) => api.post<{ run: CloudRun }>(cloudPath("runs", runId, "messages"), { text }));
}

export function useStopCloudRun(runId: string) {
  return useRunMutation(runId, () => api.post<{ run: CloudRun }>(cloudPath("runs", runId, "stop")));
}

export function useDecideCloudApproval(runId: string) {
  return useRunMutation(runId, (input: { approvalId: string; decision: "approve" | "deny"; reason?: string }) =>
    api.post<{ run: CloudRun }>(cloudPath("runs", runId, "approvals", input.approvalId), {
      decision: input.decision,
      ...(input.reason ? { reason: input.reason } : {}),
    }),
  );
}

/** Answers one of the agent's questions; the agent goes on with it. */
export function useAnswerCloudQuestion(runId: string) {
  return useRunMutation(runId, (input: { questionId: string; answer: string }) =>
    api.post<{ run: CloudRun }>(cloudPath("runs", runId, "questions", input.questionId), { answer: input.answer }),
  );
}

// ---------------------------------------------------------------------------
// Schedules

export type ScheduleInput = {
  cron: string;
  timezone: string;
  prompt: string | null;
  budgetUsd: number | null;
  enabled?: boolean;
};

export function useCloudSchedules(projectId: string) {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<{ schedules: CloudSchedule[] }>(`${cloudPath("schedules")}?project=${encodeURIComponent(projectId)}`),
    queryKey: orgKey("cloud-agents", projectId, "schedules"),
    select: (data) => data.schedules,
  });
}

function useScheduleMutation<T, R>(projectId: string, send: (input: T) => Promise<R>) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId, "schedules") }),
  });
}

export function useCreateCloudSchedule(projectId: string) {
  return useScheduleMutation(projectId, (input: ScheduleInput & { agent: string }) =>
    api.post<{ schedule: CloudSchedule }>(cloudPath("schedules"), { project: projectId, ...input }),
  );
}

export function useUpdateCloudSchedule(projectId: string) {
  return useScheduleMutation(projectId, ({ id, ...input }: Partial<ScheduleInput> & { id: string }) =>
    api.post<{ schedule: CloudSchedule }>(cloudPath("schedules", id), input),
  );
}

export function useDeleteCloudSchedule(projectId: string) {
  return useScheduleMutation(projectId, (id: string) => api.post<{ deleted: true; id: string }>(cloudPath("schedules", id, "delete")));
}

// ---------------------------------------------------------------------------
// Agent controls (owners and admins): manifest approval, monthly cap, memory

function useAgentMutation<T>(projectId: string, send: (input: T) => Promise<unknown>) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId, "agents") }),
  });
}

export function useApproveCloudAgent(projectId: string) {
  return useAgentMutation(projectId, (agentId: string) => api.post<{ agent: CloudAgent }>(cloudPath("agents", agentId, "approve")));
}

export function useSetAgentCap(projectId: string) {
  return useAgentMutation(projectId, (input: { agentId: string; monthlyCapUsd: number | null }) =>
    api.post<{ agent: CloudAgent }>(cloudPath("agents", input.agentId, "cap"), { monthlyCapUsd: input.monthlyCapUsd }),
  );
}

export function useResetAgentMemory(projectId: string) {
  return useAgentMutation(projectId, (agentId: string) => api.post<unknown>(cloudPath("agents", agentId, "memory", "reset")));
}

/** The workers serving this project's agents placed on an installation. */
export function useCloudWorkers(projectId: string, enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled,
    queryFn: () => api.get<{ workers: CloudWorker[] }>(`${cloudPath("workers")}?project=${encodeURIComponent(projectId)}`),
    queryKey: orgKey("cloud-agents", projectId, "workers"),
    select: (data) => data.workers,
    staleTime: 30_000,
  });
}

// ---------------------------------------------------------------------------
// Triggers

export function useCloudTriggers(projectId: string) {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<{ triggers: CloudTrigger[] }>(`${cloudPath("triggers")}?project=${encodeURIComponent(projectId)}`),
    queryKey: orgKey("cloud-agents", projectId, "triggers"),
    select: (data) => data.triggers,
  });
}

function useTriggerMutation<T, R>(projectId: string, send: (input: T) => Promise<R>) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId, "triggers") }),
  });
}

export function useCreateCloudTrigger(projectId: string) {
  return useTriggerMutation(projectId, (input: TriggerInput) =>
    api.post<{ trigger: CloudTrigger }>(cloudPath("triggers"), { project: projectId, ...input }),
  );
}

export function useUpdateCloudTrigger(projectId: string) {
  return useTriggerMutation(projectId, ({ id, ...input }: Partial<Omit<TriggerInput, "agent">> & { id: string }) =>
    api.post<{ trigger: CloudTrigger }>(cloudPath("triggers", id), input),
  );
}

export function useRemoveCloudTrigger(projectId: string) {
  return useTriggerMutation(projectId, (id: string) => api.post<unknown>(cloudPath("triggers", id, "remove")));
}

/** A dry run: the prompt the trigger would send now. Starts no run. */
export type TriggerTest = { prompt: string | null; events: number | null; note: string | null };

export function useTestCloudTrigger() {
  return useMutation({
    mutationFn: async (id: string): Promise<TriggerTest> => {
      const data = await api.post<Record<string, unknown>>(cloudPath("triggers", id, "test"));
      const body = (data.test && typeof data.test === "object" ? data.test : data) as Record<string, unknown>;
      const events = Array.isArray(body.events) ? body.events.length : typeof body.events === "number" ? body.events : null;
      const note = typeof body.reason === "string" ? body.reason : typeof body.message === "string" ? body.message : null;
      return { prompt: typeof body.prompt === "string" ? body.prompt : null, events, note };
    },
  });
}

// ---------------------------------------------------------------------------
// Secrets (names, hosts and use only; values go in and never come back)

export function useCloudSecrets(projectId: string, enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled,
    queryFn: () => api.get<{ secrets: CloudSecret[] }>(`${cloudPath("secrets")}?project=${encodeURIComponent(projectId)}`),
    queryKey: orgKey("cloud-agents", projectId, "secrets"),
    select: (data) => data.secrets,
  });
}

export type SecretInput = { name: string; value: string; allowedHosts: string[]; scope: "project" | "organization" };

export function useSetCloudSecret(projectId: string) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ scope, ...input }: SecretInput) =>
      api.post<{ secret: CloudSecret }>(cloudPath("secrets"), { ...(scope === "project" ? { project: projectId } : {}), ...input }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId, "secrets") }),
  });
}

export function useRemoveCloudSecret(projectId: string) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<unknown>(cloudPath("secrets", id, "remove")),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId, "secrets") }),
  });
}

// ---------------------------------------------------------------------------
// Organization settings, webhook and credits

export function useCloudSettings(enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled,
    queryFn: () => api.get<{ settings: CloudOrgSettings }>(cloudPath("settings")),
    queryKey: orgKey("cloud-agents", "settings"),
    select: (data) => data.settings,
    staleTime: 60_000,
  });
}

export type SettingsInput = Partial<{ billingMode: CloudBillingMode; monthlyCapUsd: number | null; dailyEventRunsCap: number }>;

function useSettingsMutation<T>(send: (input: T) => Promise<unknown>) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: (data) => {
      const settings = data && typeof data === "object" ? (data as { settings?: CloudOrgSettings }).settings : undefined;
      if (settings) queryClient.setQueryData(orgKey("cloud-agents", "settings"), { settings });
      void queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", "settings") });
      void queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", "credits") });
    },
  });
}

export function useSaveCloudSettings() {
  return useSettingsMutation((input: SettingsInput) => api.post<{ settings: CloudOrgSettings }>(cloudPath("settings"), input));
}

export function useSetWebhookSecret() {
  return useSettingsMutation((secret: string) => api.post<unknown>(cloudPath("credential", "webhook"), { secret }));
}

export function useRemoveWebhookSecret() {
  return useSettingsMutation(() => api.post<unknown>(cloudPath("credential", "webhook", "remove")));
}

export function useCloudCredits(enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    enabled,
    queryFn: () => api.get<{ credits: CloudCredits }>(cloudPath("credits")),
    queryKey: orgKey("cloud-agents", "credits"),
    select: (data) => data.credits,
  });
}

/** A Pix charge: the entry it created carries the payment link and the copy-paste code. */
export function useTopUpCredits() {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (amountBrl: number): Promise<CloudCreditEntry | null> => {
      const data = await api.post<{ entry?: CloudCreditEntry; credits?: CloudCredits }>(cloudPath("credits", "topup"), { amountBrl });
      return data.entry ?? data.credits?.entries.find((entry) => entry.kind === "topup" && entry.status === "pending") ?? null;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", "credits") }),
  });
}

// ---------------------------------------------------------------------------
// Catalog

export function useCloudCatalog() {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<{ entries: CloudCatalogEntry[]; packs: CloudCatalogPack[] }>(cloudPath("catalog")),
    queryKey: orgKey("cloud-agents", "catalog"),
  });
}

export function useInstallFromCatalog(projectId: string) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { kind: "entry" | "pack"; id: string }) =>
      api.post<{ agent?: CloudAgent; agents?: CloudAgent[] }>(
        input.kind === "pack" ? cloudPath("catalog", "packs", input.id, "install") : cloudPath("catalog", input.id, "install"),
        { project: projectId },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", "catalog") });
      void queryClient.invalidateQueries({ queryKey: orgKey("cloud-agents", projectId) });
    },
  });
}
