import { isDeepStrictEqual } from "node:util";
import { getDb } from "../router/router-db.js";
import { dbHasCloudAttemptForTask } from "../cloud-agents/task-runs-db.js";
import { assertNoVmAttempt, dispatchVmAttempt, type VmDispatch, type VmReceipt } from "./vm-executor.js";
import { publishTaskDispatch, taskDispatchSessionKey } from "./dispatch-admission.js";
import { getContext } from "../cli/context.js";
import { resolveRequesterContextIdFor } from "../runtime/delegated-requester.js";
import { resolveSubject, type SubjectRef } from "../identity/subject.js";
import { CliExpectedError } from "../cli/expected-error.js";
import {
  canAccessResource,
  canAccessSession,
  canModifySession,
  getScopeContext,
  isScopeEnforced,
  scopeHasCapability,
  type ScopeContext,
} from "../permissions/scope.js";
import { nats } from "../nats.js";
import { getAgent } from "../router/config.js";
import { expandHome } from "../router/resolver.js";
import {
  deleteSessionByName,
  findSessionByChatId,
  getOrCreateSession,
  getSessionByName,
  getSession,
  resolveSession,
} from "../router/sessions.js";
import { assessSessionThreadIdentity } from "../router/thread-identity.js";
import { logger } from "../utils/logger.js";
import { resolveRuntimeDefaults } from "../runtime/runtime-defaults.js";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, relative as relativePath, resolve as resolvePath } from "node:path";
import { z } from "zod";
import {
  buildTaskProfileSnapshot,
  buildTaskDispatchEventMessageForProfile,
  buildTaskDispatchPromptForProfile,
  buildTaskDispatchSummaryForProfile,
  buildTaskReportMessageForProfile,
  buildTaskResumePromptForProfile,
  getDefaultTaskSessionNameForProfile,
  getDefaultTaskSessionNameForTask,
  previewTaskProfile,
  requireTaskProfileDefinition,
  resolveTaskProfile,
  resolveTaskProfileArtifacts,
  resolveTaskProfileForTask,
  resolveTaskProfileInputValues,
  resolveTaskProfilePrimaryArtifact,
  resolveTaskProfileState,
  taskProfileRequiresTaskDocument,
  taskProfileUsesObserver,
  taskProfileUsesTaskDocument,
  shouldPersistTaskProfileState,
} from "./profiles.js";
import {
  dbArchiveTask,
  dbAddTaskComment,
  dbAddTaskDependency,
  dbAnswerTaskDecision,
  dbAppendTaskEvent,
  dbAutoResumeBlockedTask,
  dbUnarchiveTask,
  dbCompleteTask,
  dbCreateTask,
  dbSetTaskRequesterContext,
  dbFindTaskCreation,
  dbRollbackTaskCreation,
  dbDispatchTask,
  dbDecideTask,
  dbFailTask,
  dbBlockTask,
  dbGetTask,
  dbGetActiveAssignment,
  dbGetTaskLaunchPlan,
  dbGetTaskEvent,
  dbListAssignments,
  dbListTaskComments,
  dbListTaskDecisions,
  dbListOpenTaskDecisions,
  dbListChildTasks,
  dbListTaskDependencies,
  dbListTaskDependents,
  dbListTaskEvents,
  dbListTasks,
  dbMarkTaskDependenciesSatisfiedByUpstream,
  dbRemoveTaskDependency,
  dbReportTaskProgress,
  dbSetTaskDir,
  dbSetTaskLaunchPlan,
  dbSetTaskProfileResolution,
  dbSetTaskProfileState,
  dbUpdateTask,
} from "./task-db.js";
import {
  appendTaskDocumentSection,
  ensureRequiredTaskDocument,
  getCanonicalTaskDir,
  getTaskDocPath,
  taskDocExists,
  type TaskDocSection,
} from "./task-doc.js";
import { publishTaskSessionPrompt } from "./session-publisher.js";
import { neutralizeSystemMarkers, requireTaskProgressMessage } from "./progress-contract.js";
import {
  dbGetTaskObserverState,
  dbSaveTaskObserverChecklist,
  type TaskObserverChecklistItem,
} from "./observer-contract.js";
import { disableTaskObserverRule, ensureTaskObserverRuleForDispatch } from "./observer-rule.js";
import { ensureObservationSchema, reconcileObserverBindingsForSession } from "../runtime/observation-plane.js";
import {
  DEFAULT_TASK_CHECKPOINT_INTERVAL_MS,
  DEFAULT_TASK_OBSERVER_STALL_INTERVAL_MS,
  resolveTaskCheckpointIntervalMs,
} from "./checkpoint.js";
import {
  TASK_RUNTIME_THINKING_LEVELS,
  normalizeTaskRuntimeOptions,
  resolveTaskRuntimeOptions,
} from "./runtime-options.js";
import { dbGetTaskWorkflowSurface, syncWorkflowNodeRunForTask, type TaskWorkflowSurface } from "../workflows/index.js";
import type {
  ResolvedTaskProfile,
  TaskArchiveInput,
  TaskArchiveMode,
  CreateTaskInput,
  DispatchTaskInput,
  TaskAssignment,
  TaskPriority,
  ListTasksOptions,
  TaskEvent,
  TaskComment,
  TaskCommentInput,
  TaskDependencyEdge,
  TaskDependencyRecord,
  TaskDecision,
  TaskDecisionAnswerInput,
  TaskDecisionAttentionOptions,
  TaskDecisionAttentionReport,
  TaskDecisionInput,
  TaskProfileArtifactKind,
  TaskProfileArtifactRef,
  TaskProgressInput,
  TaskLaunchPlan,
  TaskReadiness,
  TaskRecord,
  TaskReportEvent,
  TaskRuntimeResolution,
  TaskStatus,
  TaskTerminalInput,
  TaskUnarchiveInput,
  TaskUpdateInput,
  TaskWorktreeConfig,
  TaskWorktreeMode,
} from "./types.js";
import { TASK_REPORT_EVENTS } from "./types.js";
import { foldTaskDecisionAttention } from "./decisions.js";
import { DecisionError } from "../decisions/model.js";
import { attachTagSlugsToAsset } from "../tags/helpers.js";
import { searchTagBindingsForSelector } from "../tags/service.js";
import type { TagBinding } from "../tags/types.js";
import { applyTaskSessionTtlForAgent } from "./session-retention.js";
export {
  DEFAULT_KNOWLEDGE_ENGINEER_TASK_SESSION_TTL,
  DEFAULT_TASK_SESSION_TTL,
  KNOWLEDGE_ENGINEER_TASK_SESSION_TTL_SETTING,
  TASK_SESSION_TTL_SETTING,
  applyTaskSessionTtlForAgent,
  isKnowledgeEngineerAgent,
  isTaskRuntimeSessionName,
  resolveTaskSessionTtlMs,
  shouldRefreshTaskSessionTtlOnTurnComplete,
} from "./session-retention.js";
import { assertNoUserOverlayAutomationWrite } from "../permissions/user-overlay-automation.js";

const TASK_EVENT_PREFIX = "ravi.task";
const TASK_STATUSES = ["open", "dispatched", "in_progress", "blocked", "done", "failed"] as const;
const TASK_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
const TASK_ARTIFACT_KINDS = ["file", "url", "text"] as const;
const TASK_WORKTREE_MODES = ["inherit", "path"] as const;
const TASK_RECOVERY_STATUSES: TaskStatus[] = ["dispatched", "in_progress"];
const TASK_RECOVERY_MAX_STALE_MS = 20 * 60 * 1000;
const TASK_REPORT_EVENT_SET = new Set<string>(TASK_REPORT_EVENTS);
const DEFAULT_TASK_REPORT_EVENTS = [...TASK_REPORT_EVENTS] satisfies TaskReportEvent[];
const log = logger.child("tasks:service");

export const TASK_STREAM_SCOPE = "tasks";

interface TaskReportTargetResolutionOptions {
  callerSessionName?: string | null;
}

function hasExplicitTaskReportTarget(sessionName?: string | null): sessionName is string {
  return Boolean(sessionName?.trim());
}

export function resolveTaskReportToSessionName(
  rawSessionName?: string | null,
  options: TaskReportTargetResolutionOptions = {},
): string | undefined {
  const session = resolveTaskReportSession(rawSessionName, options);
  return session?.name ?? session?.sessionKey;
}

export function resolveTaskReportSession(
  rawSessionName?: string | null,
  options: TaskReportTargetResolutionOptions = {},
) {
  const target = rawSessionName?.trim();
  if (!target) {
    return undefined;
  }

  const session = target.startsWith("agent:")
    ? getSession(target)
    : (resolveSession(target) ?? findSessionByChatId(target));
  if (session) {
    return session;
  }

  const callerSessionName = options.callerSessionName?.trim();
  const callerSuggestion = callerSessionName
    ? ` Use --report-to ${callerSessionName} to report back to the caller session.`
    : "";
  throw new Error(
    `Report target session not found: ${target}.${callerSuggestion} Pass an existing session name, session key, or chat id.`,
  );
}

function resolveCreateTaskReportTarget(input: CreateTaskInput): CreateTaskInput {
  if (!hasExplicitTaskReportTarget(input.reportToSessionName)) {
    return input;
  }

  return {
    ...input,
    reportToSessionName: resolveTaskReportSession(input.reportToSessionName, {
      callerSessionName: input.createdBySessionName,
    })?.sessionKey,
  };
}

function resolveDispatchTaskReportTarget(input: DispatchTaskInput): DispatchTaskInput {
  if (!hasExplicitTaskReportTarget(input.reportToSessionName)) {
    return input;
  }

  return {
    ...input,
    reportToSessionName: resolveTaskReportSession(input.reportToSessionName, {
      callerSessionName: input.assignedBySessionName,
    })?.sessionKey,
  };
}

function normalizeCanonicalTagSlug(value: string): string {
  const slug = value.trim().toLowerCase();
  if (!slug) {
    throw new Error("Tag slug is required.");
  }
  if (!/^[a-z0-9._:-]+$/.test(slug)) {
    throw new Error(`Invalid tag slug: ${value}. Use [a-z0-9._:-].`);
  }
  return slug;
}

function normalizeTagSlugs(values?: string[]): string[] {
  return [
    ...new Set(
      (values ?? [])
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter(Boolean)
        .map(normalizeCanonicalTagSlug),
    ),
  ];
}

function syncTaskCanonicalTags(task: TaskRecord, profile: ResolvedTaskProfile, input: CreateTaskInput): void {
  const actor = input.createdBy ?? input.createdBySessionName ?? input.createdByAgentId ?? "task-runtime";
  const profileTagSlugs = normalizeTagSlugs(profile.defaultTags);
  if (profileTagSlugs.length > 0) {
    const metadata = {
      profileId: profile.id,
      profileVersion: profile.version,
      profileSource: profile.source,
    };
    attachTagSlugsToAsset({
      assetType: "profile",
      assetId: profile.id,
      tags: profileTagSlugs,
      source: "task_profile.defaultTags",
      kind: "system",
      definitionMetadata: { source: "task_profile.defaultTags" },
      metadata,
      createdBy: actor,
    });
    attachTagSlugsToAsset({
      assetType: "task",
      assetId: task.id,
      tags: profileTagSlugs,
      source: "task_profile.defaultTags",
      kind: "system",
      definitionMetadata: { source: "task_profile.defaultTags" },
      metadata,
      createdBy: actor,
    });
  }

  const createTagSlugs = normalizeTagSlugs(input.tagSlugs);
  if (createTagSlugs.length > 0) {
    attachTagSlugsToAsset({
      assetType: "task",
      assetId: task.id,
      tags: createTagSlugs,
      source: "task.create",
      kind: "user",
      definitionMetadata: { source: "task.create" },
      createdBy: actor,
    });
  }
}
export const TASK_STREAM_TOPIC_PATTERNS = ["ravi.task.>"] as const;
export const TASK_STREAM_COMMAND_NAMES = [
  "task.create",
  "task.dispatch",
  "task.report",
  "task.comment",
  "task.archive",
  "task.unarchive",
  "task.done",
  "task.block",
  "task.fail",
] as const;
export const TASK_STREAM_CAPABILITIES = ["snapshot.open", "ping", ...TASK_STREAM_COMMAND_NAMES] as const;

export interface TaskSurfaceArtifactPath {
  absolutePath: string | null;
  workspaceRelativePath: string | null;
  displayPath: string | null;
}

export interface TaskSurfaceArtifact {
  kind: TaskProfileArtifactKind;
  role: "primary" | "supporting";
  label: string;
  exists: boolean | null;
  path: TaskSurfaceArtifactPath;
}

export interface TaskArtifactSummary {
  status: "planned";
  supportedKinds: Array<(typeof TASK_ARTIFACT_KINDS)[number]>;
  workspaceRoot: string | null;
  items: TaskSurfaceArtifact[];
  primary: TaskSurfaceArtifact | null;
}

export interface TaskDependencySurface {
  dependencies: TaskDependencyEdge[];
  dependents: TaskDependencyEdge[];
  readiness: TaskReadiness;
  launchPlan: TaskLaunchPlan | null;
}

export interface TaskStreamTaskEntity {
  id: string;
  title: string;
  instructions: string;
  status: TaskStatus;
  visualStatus: TaskStatus | "waiting";
  priority: TaskPriority;
  progress: number;
  profileId: string;
  taskProfile: ResolvedTaskProfile;
  runtime: TaskRuntimeResolution;
  checkpointIntervalMs: number | null;
  reportToSessionName: string | null;
  reportEvents: TaskReportEvent[];
  parentTaskId: string | null;
  taskDir: string | null;
  createdBy: string | null;
  createdByAgentId: string | null;
  createdBySessionName: string | null;
  assigneeAgentId: string | null;
  assigneeSessionName: string | null;
  workSessionName: string | null;
  worktree: TaskWorktreeConfig | null;
  summary: string | null;
  blockerReason: string | null;
  archivedAt: number | null;
  archivedBy: string | null;
  archiveReason: string | null;
  createdAt: number;
  updatedAt: number;
  dispatchedAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  readiness: TaskReadiness;
  launchPlan: TaskLaunchPlan | null;
  dependencyCount: number;
  satisfiedDependencyCount: number;
  unsatisfiedDependencyCount: number;
  workflow: TaskWorkflowSurface | null;
  artifacts: TaskArtifactSummary;
}

export interface TaskStreamStats {
  total: number;
  open: number;
  dispatched: number;
  inProgress: number;
  blocked: number;
  done: number;
  failed: number;
}

export interface TaskStreamSelection {
  task: TaskStreamTaskEntity;
  parentTask: TaskStreamTaskEntity | null;
  childTasks: TaskStreamTaskEntity[];
  dependencies: TaskDependencyEdge[];
  dependents: TaskDependencyEdge[];
  launchPlan: TaskLaunchPlan | null;
  readiness: TaskReadiness;
  activeAssignment: TaskAssignment | null;
  assignments: TaskAssignment[];
  events: TaskEvent[];
  comments: TaskComment[];
}

export interface TaskStreamSnapshotEntity {
  query: {
    taskId: string | null;
    status: TaskStatus | null;
    agentId: string | null;
    sessionName: string | null;
    archiveMode: TaskArchiveMode;
    eventsLimit: number;
  };
  items: TaskStreamTaskEntity[];
  stats: TaskStreamStats;
  artifacts: TaskArtifactSummary;
  selectedTask: TaskStreamSelection | null;
}

export interface TaskStreamEventPayload {
  kind: "task.event";
  taskId: string;
  status: TaskStatus;
  visualStatus: TaskStatus | "waiting";
  priority: TaskPriority;
  progress: number;
  profileId: string;
  taskProfile: ResolvedTaskProfile;
  archivedAt: number | null;
  archivedBy: string | null;
  archiveReason: string | null;
  parentTaskId: string | null;
  createdByAgentId: string | null;
  createdBySessionName: string | null;
  dispatcherSessionName: string | null;
  reportToSessionName: string | null;
  reportEvents: TaskReportEvent[];
  assigneeAgentId: string | null;
  assigneeSessionName: string | null;
  readiness: TaskReadiness;
  launchPlan: TaskLaunchPlan | null;
  activeAssignment: TaskAssignment | null;
  task: TaskStreamTaskEntity;
  event: TaskEvent;
  artifacts: TaskArtifactSummary;
}

export interface TaskRecoveryResult {
  recoveredTaskIds: string[];
  skipped: Array<{ taskId: string; reason: string; code?: string }>;
}

export function deriveTaskReadStatus(
  task: Pick<TaskRecord, "status">,
  activeAssignment?: Pick<TaskAssignment, "status" | "acceptedAt"> | null,
): TaskStatus {
  if (
    task.status === "dispatched" &&
    activeAssignment &&
    (activeAssignment.status === "accepted" || typeof activeAssignment.acceptedAt === "number")
  ) {
    return "in_progress";
  }

  return task.status;
}

export function isTaskRecoveryFresh(task: TaskRecord, assignment: TaskAssignment, now = Date.now()): boolean {
  const freshestActivity = Math.max(task.updatedAt ?? 0, assignment.acceptedAt ?? 0, assignment.assignedAt ?? 0);
  return now - freshestActivity <= TASK_RECOVERY_MAX_STALE_MS;
}

export type TaskStreamCommandName = (typeof TASK_STREAM_COMMAND_NAMES)[number];

const TaskSnapshotArgsSchema = z
  .object({
    taskId: z.string().trim().min(1).optional(),
    status: z.enum(TASK_STATUSES).optional(),
    agentId: z.string().trim().min(1).optional(),
    sessionName: z.string().trim().min(1).optional(),
    archived: z.boolean().optional(),
    all: z.boolean().optional(),
    eventsLimit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.archived && value.all) {
      ctx.addIssue({
        code: "custom",
        message: "snapshot.open cannot combine archived=true with all=true.",
        path: ["archived"],
      });
    }
  });

const TaskStreamActorSchema = z.object({
  actor: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  sessionName: z.string().trim().min(1).optional(),
});

const TaskWorktreeInputSchema = z
  .object({
    mode: z.enum(TASK_WORKTREE_MODES).optional(),
    path: z.string().trim().min(1).optional(),
    branch: z.string().trim().min(1).optional(),
  })
  .strict()
  .transform((value) => createTaskWorktreeConfig(value));

const TaskRuntimeOptionsSchema = z
  .object({
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
    thinking: z.enum(TASK_RUNTIME_THINKING_LEVELS).optional(),
  })
  .strict()
  .transform((value) => normalizeTaskRuntimeOptions(value));

const TaskCreateCommandArgsSchema = TaskStreamActorSchema.extend({
  title: z.string().trim().min(1),
  instructions: z.string().trim().min(1),
  priority: z.enum(TASK_PRIORITIES).default("normal"),
  profileId: z.string().trim().min(1).optional(),
  dependsOnTaskIds: z.array(z.string().trim().min(1)).optional(),
  checkpointIntervalMs: z.coerce.number().int().positive().optional(),
  reportToSessionName: z.string().trim().min(1).optional(),
  reportEvents: z.array(z.enum(TASK_REPORT_EVENTS)).min(1).optional(),
  parentTaskId: z.string().trim().min(1).optional(),
  tagSlugs: z.array(z.string().trim().min(1)).optional(),
  createdByAgentId: z.string().trim().min(1).optional(),
  createdBySessionName: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  createdBy: z.string().trim().min(1).optional(),
  assigneeAgentId: z.string().trim().min(1).optional(),
  sessionName: z.string().trim().min(1).optional(),
  worktree: TaskWorktreeInputSchema.optional(),
  runtimeOverride: TaskRuntimeOptionsSchema.optional(),
}).strict();

const TaskDispatchCommandArgsSchema = z
  .object({
    taskId: z.string().trim().min(1),
    agentId: z.string().trim().min(1),
    sessionName: z.string().trim().min(1).optional(),
    checkpointIntervalMs: z.coerce.number().int().positive().optional(),
    reportToSessionName: z.string().trim().min(1).optional(),
    reportEvents: z.array(z.enum(TASK_REPORT_EVENTS)).min(1).optional(),
    assignedBy: z.string().trim().min(1).optional(),
    actor: z.string().trim().min(1).optional(),
    worktree: TaskWorktreeInputSchema.optional(),
    runtimeOverride: TaskRuntimeOptionsSchema.optional(),
  })
  .strict();

const TaskReportCommandArgsSchema = TaskStreamActorSchema.extend({
  taskId: z.string().trim().min(1),
  message: z.string().trim().min(1).optional(),
  progress: z.coerce.number().int().min(0).max(100).optional(),
}).strict();

const TaskCommentCommandArgsSchema = z
  .object({
    taskId: z.string().trim().min(1),
    body: z.string().trim().min(1),
    author: z.string().trim().min(1).optional(),
    authorAgentId: z.string().trim().min(1).optional(),
    authorSessionName: z.string().trim().min(1).optional(),
  })
  .strict();

const TaskArchiveCommandArgsSchema = TaskStreamActorSchema.extend({
  taskId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
}).strict();

const TaskUnarchiveCommandArgsSchema = TaskStreamActorSchema.extend({
  taskId: z.string().trim().min(1),
}).strict();

const TaskDoneCommandArgsSchema = TaskStreamActorSchema.extend({
  taskId: z.string().trim().min(1),
  summary: z.string().trim().min(1),
}).strict();

const TaskBlockCommandArgsSchema = TaskStreamActorSchema.extend({
  taskId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  progress: z.coerce.number().int().min(0).max(100).optional(),
}).strict();

const TaskFailCommandArgsSchema = TaskStreamActorSchema.extend({
  taskId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
}).strict();

function createEmptyTaskArtifactSummary(workspaceRoot: string | null = null): TaskArtifactSummary {
  return {
    status: "planned",
    supportedKinds: [...TASK_ARTIFACT_KINDS],
    workspaceRoot,
    items: [],
    primary: null,
  };
}

function resolveTaskArtifactWorkspaceRoot(task: TaskRecord, activeAssignment?: TaskAssignment | null): string | null {
  const agentId =
    normalizeTaskString(activeAssignment?.agentId) ??
    normalizeTaskString(task.assigneeAgentId) ??
    normalizeTaskString(task.createdByAgentId);
  if (!agentId) {
    return null;
  }

  try {
    return requireTaskRuntimeAgent(agentId).cwd;
  } catch {
    return null;
  }
}

function resolveWorkspaceRelativePath(targetPath: string | null, workspaceRoot: string | null): string | null {
  if (!targetPath || !workspaceRoot) {
    return null;
  }

  const relativeTargetPath = relativePath(workspaceRoot, targetPath);
  if (!relativeTargetPath) {
    return null;
  }
  if (
    relativeTargetPath === ".." ||
    relativeTargetPath.startsWith("../") ||
    relativeTargetPath.startsWith("..\\") ||
    isAbsolute(relativeTargetPath)
  ) {
    return null;
  }
  return relativeTargetPath;
}

function createTaskSurfaceArtifact(input: {
  kind: TaskProfileArtifactKind;
  role: "primary" | "supporting";
  label: string;
  absolutePath: string | null;
  workspaceRelativePath: string | null;
  exists: boolean | null;
}): TaskSurfaceArtifact {
  return {
    kind: input.kind,
    role: input.role,
    label: input.label,
    exists: input.exists,
    path: {
      absolutePath: input.absolutePath,
      workspaceRelativePath: input.workspaceRelativePath,
      displayPath: input.workspaceRelativePath ?? input.absolutePath,
    },
  };
}

export function buildTaskArtifactSummary(
  task: TaskRecord,
  activeAssignment?: TaskAssignment | null,
): TaskArtifactSummary {
  const profile = resolveTaskProfileForTask(task);
  const workspaceRoot = resolveTaskArtifactWorkspaceRoot(task, activeAssignment);
  const effectiveCwd = workspaceRoot ?? "/tmp";
  const artifactWorkspaceRoot = workspaceRoot ?? effectiveCwd;
  const taskDocPath = taskProfileUsesTaskDocument(profile) ? getTaskDocPath(task) : null;
  const primaryArtifact = resolveTaskProfilePrimaryArtifact(task, {
    effectiveCwd,
    taskProfile: profile,
    ...(taskDocPath !== null ? { taskDocPath } : {}),
    ...((activeAssignment?.agentId ?? task.assigneeAgentId ?? task.createdByAgentId)
      ? { agentId: activeAssignment?.agentId ?? task.assigneeAgentId ?? task.createdByAgentId }
      : {}),
    ...((activeAssignment?.sessionName ?? task.assigneeSessionName)
      ? { sessionName: activeAssignment?.sessionName ?? task.assigneeSessionName }
      : {}),
  });
  const items = resolveTaskProfileArtifacts(task, {
    effectiveCwd,
    taskProfile: profile,
    ...(taskDocPath !== null ? { taskDocPath } : {}),
    ...((activeAssignment?.agentId ?? task.assigneeAgentId ?? task.createdByAgentId)
      ? { agentId: activeAssignment?.agentId ?? task.assigneeAgentId ?? task.createdByAgentId }
      : {}),
    ...((activeAssignment?.sessionName ?? task.assigneeSessionName)
      ? { sessionName: activeAssignment?.sessionName ?? task.assigneeSessionName }
      : {}),
  }).map((artifact) => {
    const absolutePath = workspaceRoot || !artifact.path.startsWith("/tmp/") ? artifact.path : null;
    return createTaskSurfaceArtifact({
      kind: artifact.kind,
      role:
        primaryArtifact && primaryArtifact.kind === artifact.kind && primaryArtifact.path === artifact.path
          ? "primary"
          : "supporting",
      label: artifact.label,
      absolutePath,
      workspaceRelativePath: resolveWorkspaceRelativePath(artifact.path, artifactWorkspaceRoot),
      exists: absolutePath ? existsSync(absolutePath) : null,
    });
  });

  return {
    ...createEmptyTaskArtifactSummary(workspaceRoot),
    items,
    primary: items.find((item) => item.role === "primary") ?? null,
  };
}

function resolveTaskDocumentPathForProfile(
  task: Pick<TaskRecord, "id" | "taskDir">,
  profile: ResolvedTaskProfile,
): string | null {
  return taskProfileUsesTaskDocument(profile) ? getTaskDocPath(task) : null;
}

function formatTaskSurfaceArtifactPath(artifact: TaskSurfaceArtifact | null | undefined): string | null {
  return artifact?.path.displayPath ?? artifact?.path.absolutePath ?? null;
}

function resolvePrimaryArtifactLine(task: TaskRecord): string | null {
  const primaryArtifact = buildTaskArtifactSummary(task).primary;
  const primaryArtifactPath = formatTaskSurfaceArtifactPath(primaryArtifact);
  if (!primaryArtifact || !primaryArtifactPath) {
    return null;
  }
  return `${primaryArtifact.label}: ${primaryArtifactPath}`;
}

function normalizeTaskString(value?: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function resolveTaskArchiveMode(input?: {
  archived?: boolean;
  all?: boolean;
  archiveMode?: TaskArchiveMode;
}): TaskArchiveMode {
  if (input?.archiveMode) {
    return input.archiveMode;
  }
  if (input?.archived) {
    return "only";
  }
  if (input?.all) {
    return "include";
  }
  return "exclude";
}

function buildTaskDependencyEdge(
  dependency: TaskDependencyRecord,
  direction: "dependency" | "dependent",
): TaskDependencyEdge {
  const relatedTaskId = direction === "dependency" ? dependency.dependsOnTaskId : dependency.taskId;
  const relatedTask = dbGetTask(relatedTaskId);
  const relatedActiveAssignment = relatedTask ? dbGetActiveAssignment(relatedTaskId) : null;
  return {
    direction,
    taskId: dependency.taskId,
    relatedTaskId,
    relatedTaskTitle: relatedTask?.title ?? relatedTaskId,
    relatedTaskStatus: relatedTask ? deriveTaskReadStatus(relatedTask, relatedActiveAssignment) : "open",
    relatedTaskProgress: relatedTask?.progress ?? 0,
    ...(relatedTask?.assigneeAgentId ? { relatedTaskAssigneeAgentId: relatedTask.assigneeAgentId } : {}),
    ...(relatedTask?.assigneeSessionName ? { relatedTaskAssigneeSessionName: relatedTask.assigneeSessionName } : {}),
    satisfied: typeof dependency.satisfiedAt === "number",
    createdAt: dependency.createdAt,
    ...(typeof dependency.satisfiedAt === "number" ? { satisfiedAt: dependency.satisfiedAt } : {}),
    ...(typeof dependency.satisfiedByEventId === "number" ? { satisfiedByEventId: dependency.satisfiedByEventId } : {}),
  };
}

export function getTaskDependencySurface(
  task: Pick<TaskRecord, "id" | "status"> & Partial<TaskRecord>,
  activeAssignment?: TaskAssignment | null,
): TaskDependencySurface {
  const dependencies = dbListTaskDependencies(task.id).map((dependency) =>
    buildTaskDependencyEdge(dependency, "dependency"),
  );
  const dependents = dbListTaskDependents(task.id).map((dependency) =>
    buildTaskDependencyEdge(dependency, "dependent"),
  );
  const launchPlan = dbGetTaskLaunchPlan(task.id);
  const satisfiedDependencyCount = dependencies.filter((dependency) => dependency.satisfied).length;
  const unsatisfiedDependencies = dependencies.filter((dependency) => !dependency.satisfied);
  const activeStatus = deriveTaskReadStatus(task as Pick<TaskRecord, "status">, activeAssignment);

  let state: TaskReadiness["state"];
  let label: string;
  let canStart = false;
  if (activeStatus === "done" || activeStatus === "failed") {
    state = "terminal";
    label = `terminal (${activeStatus})`;
  } else if (activeStatus === "dispatched" || activeStatus === "in_progress" || activeStatus === "blocked") {
    state = "active";
    label = activeStatus === "blocked" ? "already started; currently blocked" : "already started";
  } else if (unsatisfiedDependencies.length > 0) {
    state = "waiting";
    label = `waiting on ${unsatisfiedDependencies.length}/${dependencies.length} dependencies`;
  } else {
    state = "ready";
    label = launchPlan ? "ready; launch plan armed" : "ready to start";
    canStart = true;
  }

  return {
    dependencies,
    dependents,
    launchPlan,
    readiness: {
      state,
      label,
      canStart,
      dependencyCount: dependencies.length,
      satisfiedDependencyCount,
      unsatisfiedDependencyCount: unsatisfiedDependencies.length,
      unsatisfiedDependencyIds: unsatisfiedDependencies.map((dependency) => dependency.relatedTaskId),
      hasLaunchPlan: Boolean(launchPlan),
    },
  };
}

export function deriveTaskVisualStatus(
  task: Pick<TaskRecord, "id" | "status"> & Partial<TaskRecord>,
  readiness?: TaskReadiness,
  activeAssignment?: Pick<TaskAssignment, "status" | "acceptedAt"> | null,
): TaskStatus | "waiting" {
  const activeStatus = deriveTaskReadStatus(task as Pick<TaskRecord, "status">, activeAssignment);
  const effectiveReadiness =
    readiness ?? getTaskDependencySurface(task, activeAssignment as TaskAssignment | null).readiness;
  if (activeStatus === "open" && effectiveReadiness.state === "waiting") {
    return "waiting";
  }
  return activeStatus;
}

export function createTaskWorktreeConfig(input?: {
  mode?: string | null;
  path?: string | null;
  branch?: string | null;
}): TaskWorktreeConfig | undefined {
  const modeInput = normalizeTaskString(input?.mode);
  const path = normalizeTaskString(input?.path);
  const branch = normalizeTaskString(input?.branch);

  if (!modeInput && !path && !branch) {
    return undefined;
  }

  const mode = (modeInput ?? (path || branch ? "path" : "inherit")) as TaskWorktreeMode;
  if (mode !== "inherit" && mode !== "path") {
    throw new Error(`Invalid worktree mode: ${modeInput}. Use inherit|path.`);
  }

  if (mode === "inherit") {
    if (path || branch) {
      throw new Error("worktree mode 'inherit' cannot be combined with path or branch.");
    }
    return { mode };
  }

  if (!path) {
    throw new Error("worktree path is required when worktree mode is 'path'.");
  }

  return {
    mode,
    path,
    ...(branch ? { branch } : {}),
  };
}

export function formatTaskWorktree(worktree?: TaskWorktreeConfig | null): string {
  if (!worktree) {
    return "agent default cwd";
  }

  if (worktree.mode === "inherit") {
    return "inherit agent cwd";
  }

  return `${worktree.path}${worktree.branch ? ` (branch ${worktree.branch})` : ""}`;
}

function buildTaskDocSection(title: string, timestamp: number | undefined, lines: string[]): TaskDocSection {
  return {
    title,
    timestamp,
    lines,
  };
}

function buildTaskCreatedDocSection(task: TaskRecord, event: TaskEvent): TaskDocSection {
  return buildTaskDocSection("Task Created", event.createdAt, [
    `Initial status: \`${task.status}\``,
    `Priority: \`${task.priority}\``,
    ...(task.parentTaskId ? [`Parent task: \`${task.parentTaskId}\``] : []),
    "TASK.md initialized by the task runtime.",
  ]);
}

function buildTaskMaterializedDocSection(task: TaskRecord): TaskDocSection {
  return buildTaskDocSection("Task Document Materialized", task.updatedAt, [
    "TASK.md materialized from the current runtime state.",
    `Current status: \`${task.status}\``,
    `Current progress: \`${task.progress}%\``,
    ...(task.parentTaskId ? [`Parent task: \`${task.parentTaskId}\``] : []),
  ]);
}

function buildTaskCommentDocSection(comment: TaskComment): TaskDocSection {
  const author = comment.authorSessionName ?? comment.authorAgentId ?? comment.author ?? "unknown";
  const commentLines = comment.body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return buildTaskDocSection("Comment", comment.createdAt, [
    `Author: \`${author}\``,
    "Comment:",
    ...(commentLines.length > 0 ? commentLines : [comment.body]),
  ]);
}

function buildTaskCommentEventMessage(comment: TaskComment): string {
  const author = comment.authorSessionName ?? comment.authorAgentId ?? comment.author ?? "unknown";
  return `${author}: ${comment.body.replace(/\s+/g, " ").trim()}`;
}

function buildTaskCommentSteerPrompt(task: TaskRecord, comment: TaskComment): string {
  const author = comment.authorSessionName ?? comment.authorAgentId ?? comment.author ?? "unknown";
  const profile = resolveTaskProfileForTask(task);
  const primaryArtifactLine = resolvePrimaryArtifactLine(task);
  const syncInstruction = taskProfileUsesObserver(profile)
    ? "Take it into account in the work. The task observer keeps the task status."
    : taskProfileRequiresTaskDocument(profile)
      ? "If this changes your plan, update TASK.md first and then sync the runtime with ravi tasks report|block|done|fail."
      : "If this changes your plan, update the profile artifact/context and sync the runtime with ravi tasks report|block|done|fail.";
  return `[System] Inform: New comment on task ${task.id} (${task.title}).

Author: ${author}
Current status: ${task.status}
Current progress: ${task.progress}%
Profile: ${profile.id}
${primaryArtifactLine ? `${primaryArtifactLine}\n` : ""}

Comment:
${comment.body}

${syncInstruction}`;
}

export function buildTaskCheckpointReminderPrompt(
  task: TaskRecord,
  assignment: Pick<TaskAssignment, "checkpointDueAt" | "checkpointIntervalMs" | "checkpointOverdueCount">,
): string {
  const profile = resolveTaskProfileForTask(task);
  const primaryArtifactLine = resolvePrimaryArtifactLine(task);
  const syncInstruction = taskProfileRequiresTaskDocument(profile)
    ? "Update TASK.md first and then sync via ravi tasks report|block|done|fail."
    : "Update the profile artifact/context and then sync via ravi tasks report|block|done|fail.";

  return `[System] Inform: Checkpoint overdue on task ${task.id} (${task.title}).

Current status: ${task.status}
Current progress: ${task.progress}%
Profile: ${profile.id}
${primaryArtifactLine ? `Primary artifact: ${primaryArtifactLine}\n` : ""}Overdues: ${assignment.checkpointOverdueCount ?? 1}
Next checkpoint: ${assignment.checkpointDueAt ? new Date(assignment.checkpointDueAt).toISOString() : "-"}

${syncInstruction}`;
}

function shouldSteerTaskComment(task: TaskRecord): boolean {
  return (
    (task.status === "dispatched" || task.status === "in_progress" || task.status === "blocked") &&
    Boolean(task.assigneeSessionName)
  );
}

function buildChildStateEventType(
  task: TaskRecord,
): Extract<TaskEvent["type"], "task.child.blocked" | "task.child.done" | "task.child.failed"> {
  switch (task.status) {
    case "blocked":
      return "task.child.blocked";
    case "done":
      return "task.child.done";
    default:
      return "task.child.failed";
  }
}

function buildChildStateCallbackMessage(task: TaskRecord, event: TaskEvent): string {
  const summary = event.message ?? task.summary ?? task.blockerReason ?? task.status;
  const profile = resolveTaskProfileForTask(task);
  const primaryArtifactLine = resolvePrimaryArtifactLine(task);
  if (task.status === "blocked") {
    return [
      `Child task ${task.id} (${task.title}) became blocked.`,
      `Profile: ${profile.id}.`,
      `Assignee: ${task.assigneeAgentId ?? "-"}.`,
      `Session: ${task.assigneeSessionName ?? "-"}.`,
      ...(primaryArtifactLine ? [`Artifact: ${primaryArtifactLine}.`] : []),
      `Blocker: ${summary}.`,
    ].join(" ");
  }

  return [
    `Child task ${task.id} (${task.title}) reached terminal status ${task.status}.`,
    `Profile: ${profile.id}.`,
    `Assignee: ${task.assigneeAgentId ?? "-"}.`,
    `Session: ${task.assigneeSessionName ?? "-"}.`,
    ...(primaryArtifactLine ? [`Artifact: ${primaryArtifactLine}.`] : []),
    `Summary: ${summary}.`,
  ].join(" ");
}

function buildChildStateDocSection(task: TaskRecord, callbackEvent: TaskEvent): TaskDocSection {
  const summary = task.summary ?? task.blockerReason ?? task.status;
  const profile = resolveTaskProfileForTask(task);
  const primaryArtifactLine = resolvePrimaryArtifactLine(task);
  const title =
    task.status === "blocked" ? "Child Task Blocked" : task.status === "done" ? "Child Task Done" : "Child Task Failed";
  const statusLabel = task.status === "blocked" ? "Current status" : "Final status";
  const summaryLabel = task.status === "blocked" ? "Blocker" : "Summary";
  return buildTaskDocSection(title, callbackEvent.createdAt, [
    `Child: \`${task.id}\` - ${task.title}`,
    `Profile: \`${profile.id}\``,
    `${statusLabel}: \`${task.status}\``,
    `Progress: \`${task.progress}%\``,
    `Assignee: \`${task.assigneeAgentId ?? "-"}\``,
    `Session: \`${task.assigneeSessionName ?? "-"}\``,
    ...(primaryArtifactLine ? [`Artifact: \`${primaryArtifactLine}\``] : []),
    `${summaryLabel}: ${summary}`,
  ]);
}

function buildTaskRuntimeStateDocSection(task: TaskRecord, event: TaskEvent): TaskDocSection {
  const title =
    event.type === "task.done"
      ? "Task Done"
      : event.type === "task.failed"
        ? "Task Failed"
        : event.type === "task.blocked"
          ? "Task Blocked"
          : event.type === "task.archived"
            ? "Task Archived"
            : event.type === "task.unarchived"
              ? "Task Restored"
              : event.type === "task.updated"
                ? "Task Updated"
                : "Task Runtime Update";

  const lines = [
    `Event: \`${event.type}\``,
    `Current status: \`${task.status}\``,
    `Current priority: \`${task.priority}\``,
    `Current progress: \`${task.progress}%\``,
  ];

  if (task.summary) {
    lines.push(`Summary: ${task.summary}`);
  } else if (event.type === "task.failed" && event.message) {
    lines.push(`Failure: ${event.message}`);
  }

  if (task.blockerReason) {
    lines.push(`Blocker: ${task.blockerReason}`);
  } else if (event.type === "task.blocked" && event.message) {
    lines.push(`Blocker: ${event.message}`);
  }

  if (typeof task.archivedAt === "number") {
    lines.push(`Archived at: \`${new Date(task.archivedAt).toISOString()}\``);
  }
  if (task.archiveReason) {
    lines.push(`Archive reason: ${task.archiveReason}`);
  } else if ((event.type === "task.archived" || event.type === "task.unarchived") && event.message) {
    lines.push(`Message: ${event.message}`);
  }

  if (
    !task.summary &&
    !task.blockerReason &&
    !task.archiveReason &&
    event.message &&
    event.type !== "task.archived" &&
    event.type !== "task.unarchived"
  ) {
    lines.push(`Message: ${event.message}`);
  }

  return buildTaskDocSection(title, event.createdAt, lines);
}

function syncRequiredTaskDocumentAfterRuntimeEvent(
  task: TaskRecord,
  profile: ResolvedTaskProfile,
  event: TaskEvent,
): TaskRecord {
  if (!taskProfileRequiresTaskDocument(profile)) {
    return task;
  }

  return appendTaskDocumentSection(
    task,
    { ...buildTaskRuntimeStateDocSection(task, event), eventId: event.id },
    {
      profile,
      initializeSection: buildTaskMaterializedDocSection(task),
    },
  );
}

function ensureResolvedTaskProfile(
  task: TaskRecord,
  options: {
    persistMissingProfileId?: boolean;
    persistMissingProfileState?: boolean;
  } = {},
): { task: TaskRecord; profile: ResolvedTaskProfile } {
  let resolvedTask = task;
  let profile = resolveTaskProfileForTask(resolvedTask);

  if (
    !resolvedTask.profileSnapshot ||
    !resolvedTask.profileVersion ||
    !resolvedTask.profileSource ||
    (options.persistMissingProfileId && !resolvedTask.profileId)
  ) {
    resolvedTask = dbSetTaskProfileResolution(resolvedTask.id, {
      profileId: profile.id,
      profileVersion: profile.version,
      profileSource: profile.source,
      profileSnapshot: buildTaskProfileSnapshot(profile),
    });
    profile = resolveTaskProfileForTask(resolvedTask);
  }

  if ((options.persistMissingProfileState ?? true) && shouldPersistTaskProfileState(resolvedTask, profile)) {
    const profileState = resolveTaskProfileState(resolvedTask, profile);
    if (profileState) {
      resolvedTask = dbSetTaskProfileState(resolvedTask.id, profileState);
    }
  }

  return { task: resolvedTask, profile };
}

function ensureTaskWorkspaceBootstrap(task: TaskRecord, profile: ResolvedTaskProfile): TaskRecord {
  let ensuredTask = task;
  if (profile.workspaceBootstrap.ensureTaskDir && !ensuredTask.taskDir) {
    ensuredTask = dbSetTaskDir(ensuredTask.id, getCanonicalTaskDir(ensuredTask.id));
  }

  if (profile.workspaceBootstrap.ensureTaskDir && ensuredTask.taskDir) {
    mkdirSync(ensuredTask.taskDir, { recursive: true });
  }

  return ensuredTask;
}

function assertTaskDocumentInvariant(
  task: Pick<TaskRecord, "id" | "taskDir">,
  profile: ResolvedTaskProfile,
  stage: string,
): void {
  if (!taskProfileUsesTaskDocument(profile) && taskDocExists(task)) {
    throw new Error(
      `Task ${task.id} profile ${profile.id} forbids TASK.md, but found unexpected ${getTaskDocPath(task)} during ${stage}. Remove the legacy TASK.md before continuing.`,
    );
  }
}

function validateTaskCreateProfileOrThrow(
  input: Pick<CreateTaskInput, "title" | "instructions" | "priority">,
  profile: ResolvedTaskProfile,
  profileInput: Record<string, string>,
): void {
  previewTaskProfile(profile.id, {
    title: input.title,
    instructions: input.instructions,
    priority: input.priority,
    input: profileInput,
  });
}

function validateTaskProfileRuntimeOrThrow(
  task: TaskRecord,
  profile: ResolvedTaskProfile,
  options: {
    stage: string;
    effectiveCwd: string;
    worktree?: TaskWorktreeConfig;
    agentId?: string;
    sessionName?: string;
    validateDispatch?: boolean;
    validateResume?: boolean;
  },
): { taskDocPath: string | null; primaryArtifact: TaskProfileArtifactRef | null } {
  assertTaskDocumentInvariant(task, profile, options.stage);

  const taskDocPath = resolveTaskDocumentPathForProfile(task, profile);
  const primaryArtifact = resolveTaskProfilePrimaryArtifact(task, {
    effectiveCwd: options.effectiveCwd,
    ...(options.worktree ? { worktree: options.worktree } : {}),
    ...(taskDocPath !== null ? { taskDocPath } : {}),
    taskProfile: profile,
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(options.sessionName ? { sessionName: options.sessionName } : {}),
  });

  resolveTaskProfileArtifacts(task, {
    effectiveCwd: options.effectiveCwd,
    ...(options.worktree ? { worktree: options.worktree } : {}),
    ...(taskDocPath !== null ? { taskDocPath } : {}),
    taskProfile: profile,
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(options.sessionName ? { sessionName: options.sessionName } : {}),
  });

  if (options.validateDispatch) {
    if (!options.agentId || !options.sessionName) {
      throw new Error(`Task ${task.id} dispatch validation requires agentId and sessionName.`);
    }
    buildTaskDispatchPromptForProfile(task, options.agentId, options.sessionName, {
      effectiveCwd: options.effectiveCwd,
      ...(options.worktree ? { worktree: options.worktree } : {}),
      ...(taskDocPath !== null ? { taskDocPath } : {}),
      taskProfile: profile,
      primaryArtifact,
    });
    buildTaskDispatchSummaryForProfile(task, {
      effectiveCwd: options.effectiveCwd,
      ...(options.worktree ? { worktree: options.worktree } : {}),
      ...(taskDocPath !== null ? { taskDocPath } : {}),
      taskProfile: profile,
      primaryArtifact,
      agentId: options.agentId,
      sessionName: options.sessionName,
    });
    buildTaskDispatchEventMessageForProfile(
      task,
      {
        agentId: options.agentId,
        sessionName: options.sessionName,
      },
      {
        effectiveCwd: options.effectiveCwd,
        ...(options.worktree ? { worktree: options.worktree } : {}),
        ...(taskDocPath !== null ? { taskDocPath } : {}),
        taskProfile: profile,
        primaryArtifact,
      },
    );
  }

  if (options.validateResume) {
    buildTaskResumePromptForProfile(task, {
      effectiveCwd: options.effectiveCwd,
      ...(options.worktree ? { worktree: options.worktree } : {}),
      ...(taskDocPath !== null ? { taskDocPath } : {}),
      taskProfile: profile,
      primaryArtifact,
      ...(options.agentId ? { agentId: options.agentId } : {}),
      ...(options.sessionName ? { sessionName: options.sessionName } : {}),
    });
  }

  return { taskDocPath, primaryArtifact };
}

function surfaceTaskRecordForRead(task: TaskRecord): { task: TaskRecord; profile: ResolvedTaskProfile } {
  const profile = resolveTaskProfileForTask(task);
  assertTaskDocumentInvariant(task, profile, "task.read");
  return {
    task: {
      ...task,
      profileId: task.profileId ?? profile.id,
      profileVersion: task.profileVersion ?? profile.version,
      profileSource: task.profileSource ?? profile.source,
      profileSnapshot: task.profileSnapshot ?? buildTaskProfileSnapshot(profile),
    },
    profile,
  };
}

export function resolveTaskWorktreeContext(
  agentCwd: string,
  task: TaskRecord,
  profile: ResolvedTaskProfile,
  worktree?: TaskWorktreeConfig,
): TaskWorktreeConfig | undefined {
  if (worktree) {
    if (worktree.mode === "inherit") {
      return worktree;
    }

    const expandedPath = expandHome(worktree.path ?? "");
    const resolvedPath = isAbsolute(expandedPath) ? expandedPath : resolvePath(agentCwd, expandedPath);
    return {
      ...worktree,
      path: resolvedPath,
    };
  }

  if (profile.workspaceBootstrap.mode === "task_dir" && task.taskDir) {
    return {
      mode: "path",
      path: task.taskDir,
      ...(profile.workspaceBootstrap.branch ? { branch: profile.workspaceBootstrap.branch } : {}),
    };
  }

  if (profile.workspaceBootstrap.mode === "path" && profile.workspaceBootstrap.path) {
    const expandedPath = expandHome(profile.workspaceBootstrap.path);
    const resolvedPath = isAbsolute(expandedPath) ? expandedPath : resolvePath(agentCwd, expandedPath);
    return {
      mode: "path",
      path: resolvedPath,
      ...(profile.workspaceBootstrap.branch ? { branch: profile.workspaceBootstrap.branch } : {}),
    };
  }

  return undefined;
}

export const TASK_SESSION_OWNERSHIP_CONFLICT = "TASK_SESSION_OWNERSHIP_CONFLICT";
export const TASK_SESSION_THREAD_IDENTITY_CONFLICT = "TASK_SESSION_THREAD_IDENTITY_CONFLICT";

/**
 * An open channel thread owns its session name. When that thread's session is
 * gone, or the name now resolves to a session under another key, creating or
 * reusing a session by the bare name would shadow the thread: replies would
 * stop routing and thread commands would refuse. Refuse before anything is
 * written.
 */
function assertTaskSessionThreadIdentity(sessionName: string): void {
  const assessment = assessSessionThreadIdentity(sessionName, resolveSession(sessionName));
  if (assessment.kind === "none" || assessment.kind === "ok") return;
  const { thread } = assessment;
  const reason =
    assessment.kind === "child_missing"
      ? `its session ${thread.childSessionKey} no longer exists`
      : `the name now resolves to ${assessment.sessionKey}, not ${thread.childSessionKey}`;
  throw new CliExpectedError(
    `Session ${sessionName} belongs to open thread ${thread.requestId} of ${thread.parentSessionName}, but ${reason}. Dispatching to it would create a session outside the thread.`,
    TASK_SESSION_THREAD_IDENTITY_CONFLICT,
    1,
    `Dispatch with another --session, or check the thread with: ravi sessions threads --session ${thread.parentSessionName}`,
  );
}

/**
 * A task session must run under the task's agent. A session of the same name
 * owned by another agent (for example one the router created under the
 * default agent) is a conflict the caller has to resolve, not a crash.
 */
function assertTaskSessionOwnership(sessionName: string, agentId: string): ReturnType<typeof resolveSession> {
  const existingSession = resolveSession(sessionName);
  if (existingSession && existingSession.agentId !== agentId) {
    throw new CliExpectedError(
      `Session ${sessionName} already belongs to agent ${existingSession.agentId}, not ${agentId}.`,
      TASK_SESSION_OWNERSHIP_CONFLICT,
      1,
      `Dispatch with another --session, or delete session ${sessionName} so it can be recreated for agent ${agentId}`,
    );
  }
  return existingSession;
}

export function resolveTaskSessionContext(
  task: TaskRecord,
  profile: ResolvedTaskProfile,
  agentId: string,
  sessionName: string,
  worktreeInput?: TaskWorktreeConfig,
): { agentId: string; sessionName: string; sessionCwd: string; worktree?: TaskWorktreeConfig } {
  const resolvedAgent = requireTaskRuntimeAgent(agentId);
  const sessionCwd = resolvedAgent.cwd;
  assertTaskSessionThreadIdentity(sessionName);
  const worktree = resolveTaskWorktreeContext(sessionCwd, task, profile, worktreeInput ?? task.worktree);
  const existingSession = assertTaskSessionOwnership(sessionName, resolvedAgent.id);

  const sessionKey = taskDispatchSessionKey(task, resolvedAgent.id, sessionName, existingSession?.sessionKey);
  const session = getOrCreateSession(sessionKey, resolvedAgent.id, sessionCwd, {
    name: existingSession?.name ?? sessionName,
  });
  applyTaskSessionTtlForAgent(session, resolvedAgent.id, { source: "task.session_context" });

  return {
    agentId: resolvedAgent.id,
    sessionName: session.name ?? sessionName,
    sessionCwd,
    ...(worktree ? { worktree } : {}),
  };
}

export type TaskAssigneeSessionTarget =
  | {
      ok: true;
      agentId: string;
      sessionName: string;
      sessionCwd: string;
      worktree?: TaskWorktreeConfig;
      /**
       * Set when the session record was gone (an expired TTL) and was created again for the assignee:
       * the new session has no context, so it gets the task brief before the prompt.
       */
      briefPrompt?: string;
    }
  | { ok: false; reason: string; code?: string };

/**
 * Resolves the assignee's work session before Ravi prompts it. A task session can expire while the
 * assignment still points at it, and a prompt published to the bare name cold-starts it on the
 * default agent. So the session is created again for assignment.agentId, as dispatch does, or the
 * caller gets a reason not to prompt it.
 */
export function resolveTaskAssigneeSession(
  task: TaskRecord,
  assignment?: Pick<TaskAssignment, "agentId" | "sessionName" | "worktree"> | null,
): TaskAssigneeSessionTarget {
  const activeAssignment = assignment === undefined ? dbGetActiveAssignment(task.id) : assignment;
  const agentId = activeAssignment?.agentId ?? task.assigneeAgentId;
  const sessionName = activeAssignment?.sessionName ?? task.assigneeSessionName;
  if (!agentId || !sessionName) {
    return { ok: false, reason: `Task ${task.id} has no assigned agent and session.` };
  }

  try {
    assertTaskSessionThreadIdentity(sessionName);
    const profile = resolveTaskProfileForTask(task);
    const worktreeInput = activeAssignment?.worktree ?? task.worktree;
    if (resolveSession(sessionName)) {
      return { ok: true, ...resolveTaskSessionContext(task, profile, agentId, sessionName, worktreeInput) };
    }
    // Build the brief before the session exists: a failure must not leave an empty session that
    // the next prompt would treat as live.
    const agent = requireTaskRuntimeAgent(agentId);
    const worktree = resolveTaskWorktreeContext(agent.cwd, task, profile, worktreeInput);
    const { taskDocPath, primaryArtifact } = validateTaskProfileRuntimeOrThrow(task, profile, {
      stage: "task.dispatch",
      effectiveCwd: agent.cwd,
      ...(worktree ? { worktree } : {}),
      agentId: agent.id,
      sessionName,
      validateDispatch: true,
    });
    const briefPrompt = buildTaskDispatchPrompt(task, agent.id, sessionName, {
      sessionCwd: agent.cwd,
      ...(worktree ? { worktree } : {}),
      taskDocPath,
      taskProfile: profile,
      primaryArtifact,
    });
    const context = resolveTaskSessionContext(task, profile, agentId, sessionName, worktreeInput);
    return { ok: true, ...context, briefPrompt };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      ...(error instanceof CliExpectedError ? { code: error.code } : {}),
    };
  }
}

/**
 * Publishes a prompt to a session resolved by resolveTaskAssigneeSession. The prompt names the
 * assignee agent, so the runtime never cold-starts it on the default agent, and a recreated
 * session is gated on the task like a dispatch.
 */
export async function publishTaskAssigneePrompt(
  task: TaskRecord,
  target: Extract<TaskAssigneeSessionTarget, { ok: true }>,
  payload: Record<string, unknown> & { prompt: string },
): Promise<void> {
  try {
    await publishTaskSessionPrompt(target.sessionName, {
      ...payload,
      ...(target.briefPrompt
        ? {
            prompt: `${target.briefPrompt}\n\n${payload.prompt}`,
            deliveryBarrier: "after_task",
            taskBarrierTaskId: task.id,
          }
        : {}),
      _agentId: target.agentId,
    });
  } catch (error) {
    // A recreated session that never got its brief is dropped, so the next prompt recreates it again.
    if (target.briefPrompt) deleteSessionByName(target.sessionName);
    throw error;
  }
}

function assertTaskStartAllowed(task: TaskRecord, action: "dispatch" | "arm a launch plan"): void {
  if (task.status === "done" || task.status === "failed") throw new Error("A terminal task cannot be dispatched again");
  if (task.archivedAt) {
    throw new Error(`Task ${task.id} is archived. Unarchive it before you ${action}.`);
  }
}

function prepareTaskDispatchContext(
  task: TaskRecord,
  input: DispatchTaskInput,
  action: "dispatch" | "arm a launch plan",
): {
  task: TaskRecord;
  profile: ResolvedTaskProfile;
  agentId: string;
  sessionName: string;
  sessionCwd: string;
  worktree?: TaskWorktreeConfig;
  taskDocPath: string | null;
  primaryArtifact: TaskProfileArtifactRef | null;
} {
  assertTaskStartAllowed(task, action);
  assertTaskTargetAuthorized({
    agentId: input.agentId,
    workerSessionName: input.sessionName,
    reportToSessionName: input.reportToSessionName,
  });
  assertTaskSessionThreadIdentity(input.sessionName);

  const { task: profiledTask, profile } = ensureResolvedTaskProfile(task, { persistMissingProfileId: true });
  const bootstrappedTask = ensureTaskWorkspaceBootstrap(profiledTask, profile);
  const resolvedAgent = requireTaskRuntimeAgent(input.agentId);
  const sessionCwd = resolvedAgent.cwd;
  const worktree = resolveTaskWorktreeContext(
    sessionCwd,
    bootstrappedTask,
    profile,
    input.worktree ?? bootstrappedTask.worktree,
  );
  const existingSession = assertTaskSessionOwnership(input.sessionName, resolvedAgent.id);

  const sessionName = existingSession?.name ?? input.sessionName;
  const { taskDocPath, primaryArtifact } = validateTaskProfileRuntimeOrThrow(bootstrappedTask, profile, {
    stage: "task.dispatch",
    effectiveCwd: sessionCwd,
    ...(worktree ? { worktree } : {}),
    agentId: resolvedAgent.id,
    sessionName,
    validateDispatch: true,
    validateResume: true,
  });

  return {
    task: bootstrappedTask,
    profile,
    agentId: resolvedAgent.id,
    sessionName,
    sessionCwd,
    ...(worktree ? { worktree } : {}),
    taskDocPath,
    primaryArtifact,
  };
}

function toTaskStreamEntity(task: TaskRecord, activeAssignment?: TaskAssignment | null): TaskStreamTaskEntity {
  const profile = resolveTaskProfileForTask(task);
  const status = deriveTaskReadStatus(task, activeAssignment);
  const dependencySurface = getTaskDependencySurface(task, activeAssignment);
  const workflow = dbGetTaskWorkflowSurface(task.id);
  const runtime = resolveTaskRuntimeForRead(task, {
    profile,
    assignment: activeAssignment,
    launchPlan: dependencySurface.launchPlan,
  });
  return {
    id: task.id,
    title: task.title,
    instructions: task.instructions,
    status,
    visualStatus: deriveTaskVisualStatus(task, dependencySurface.readiness, activeAssignment),
    priority: task.priority,
    progress: task.progress,
    profileId: profile.id,
    taskProfile: profile,
    runtime,
    checkpointIntervalMs: task.checkpointIntervalMs ?? null,
    reportToSessionName: task.reportToSessionName ?? null,
    reportEvents: resolveTaskReportEvents(task.reportEvents),
    parentTaskId: task.parentTaskId ?? null,
    taskDir: task.taskDir ?? null,
    createdBy: task.createdBy ?? null,
    createdByAgentId: task.createdByAgentId ?? null,
    createdBySessionName: task.createdBySessionName ?? null,
    assigneeAgentId: task.assigneeAgentId ?? null,
    assigneeSessionName: task.assigneeSessionName ?? null,
    workSessionName: task.assigneeSessionName ?? null,
    worktree: task.worktree ?? null,
    summary: task.summary ?? null,
    blockerReason: task.blockerReason ?? null,
    archivedAt: task.archivedAt ?? null,
    archivedBy: task.archivedBy ?? null,
    archiveReason: task.archiveReason ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    dispatchedAt: task.dispatchedAt ?? null,
    startedAt: task.startedAt ?? null,
    completedAt: task.completedAt ?? null,
    readiness: dependencySurface.readiness,
    launchPlan: dependencySurface.launchPlan,
    dependencyCount: dependencySurface.readiness.dependencyCount,
    satisfiedDependencyCount: dependencySurface.readiness.satisfiedDependencyCount,
    unsatisfiedDependencyCount: dependencySurface.readiness.unsatisfiedDependencyCount,
    workflow,
    artifacts: buildTaskArtifactSummary(task, activeAssignment),
  };
}

function resolveTaskReportEvents(events?: readonly TaskReportEvent[] | null): TaskReportEvent[] {
  const normalized = [
    ...new Set((events ?? []).filter((event): event is TaskReportEvent => TASK_REPORT_EVENT_SET.has(event))),
  ];
  return normalized.length > 0 ? normalized : [...DEFAULT_TASK_REPORT_EVENTS];
}

function toTaskReportEvent(type: TaskEvent["type"]): TaskReportEvent | null {
  switch (type) {
    case "task.blocked":
      return "blocked";
    case "task.done":
      return "done";
    case "task.failed":
      return "failed";
    default:
      return null;
  }
}

function resolveTaskReportEffectiveCwd(task: TaskRecord): string {
  const agentId = task.assigneeAgentId?.trim();
  if (!agentId) {
    return task.taskDir?.trim() || process.cwd();
  }

  const agent = getAgent(agentId);
  return agent?.cwd ? expandHome(agent.cwd) : task.taskDir?.trim() || process.cwd();
}

export function buildTaskSessionLink(task: TaskRecord): {
  alias: string;
  sessionName: string;
  readCommand: string;
  debugCommand: string;
  toolTopic: string;
} | null {
  const sessionName = task.assigneeSessionName?.trim();
  if (!sessionName) {
    return null;
  }

  return {
    alias: task.id,
    sessionName,
    readCommand: `ravi sessions read ${sessionName}`,
    debugCommand: `ravi sessions debug ${sessionName}`,
    toolTopic: `ravi.session.${sessionName}.tool`,
  };
}

/** Read the configured recipient without requiring that the session is online. */
export function taskReportDestination(task: TaskRecord, event: TaskEvent): string | null {
  const kind = toTaskReportEvent(event.type);
  if (!kind) return null;
  const latest = dbListAssignments(task.id)[0];
  if (!resolveTaskReportEvents(latest?.reportEvents ?? task.reportEvents).includes(kind)) return null;
  return latest?.reportToSessionName?.trim() || task.reportToSessionName?.trim() || null;
}

export async function reportTaskEvent(
  task: TaskRecord,
  event: TaskEvent,
  publish: typeof publishTaskSessionPrompt = publishTaskSessionPrompt,
): Promise<string | null> {
  const reportEvent = toTaskReportEvent(event.type);
  const reportToSessionName = taskReportDestination(task, event);
  if (!reportEvent || !reportToSessionName) return null;
  const latestAssignment = dbListAssignments(task.id)[0];
  const profile = resolveTaskProfileForTask(task);
  const sourceSessionName = task.assigneeSessionName?.trim() || event.sessionName?.trim() || task.id;
  const resolvedReportToSessionName = resolveTaskReportToSessionName(reportToSessionName, {
    callerSessionName: sourceSessionName,
  });
  if (!resolvedReportToSessionName) {
    return null;
  }
  const effectiveCwd = resolveTaskReportEffectiveCwd(task);
  const worktree = latestAssignment?.worktree ?? task.worktree;
  const taskDocPath = resolveTaskDocumentPathForProfile(task, profile);
  const primaryArtifact = resolveTaskProfilePrimaryArtifact(task, {
    effectiveCwd,
    ...(worktree ? { worktree } : {}),
    ...(taskDocPath !== undefined ? { taskDocPath } : {}),
    taskProfile: profile,
    ...(task.assigneeAgentId ? { agentId: task.assigneeAgentId } : {}),
    sessionName: sourceSessionName,
  });
  await publish(resolvedReportToSessionName, {
    prompt: `[System] Answer: [from: ${sourceSessionName}] ${buildTaskReportMessageForProfile(task, reportEvent, {
      effectiveCwd,
      sourceSessionName,
      ...(worktree ? { worktree } : {}),
      ...(taskDocPath !== undefined ? { taskDocPath } : {}),
      taskProfile: profile,
      ...(primaryArtifact !== undefined ? { primaryArtifact } : {}),
      ...(task.assigneeAgentId ? { agentId: task.assigneeAgentId } : {}),
      sessionName: sourceSessionName,
      message: neutralizeOptionalText(task.summary ?? task.blockerReason ?? event.message ?? null),
    })}`,
    deliveryBarrier: "after_response",
    _taskRuntime: { taskId: task.id, kind: "report", event: event.type },
  });

  return resolvedReportToSessionName;
}

function neutralizeOptionalText(value: string | null): string | null {
  return value === null ? null : neutralizeSystemMarkers(value);
}

/**
 * Tell the task's report target that an observed task went silent. Stalls
 * follow the `blocked` report filter: both mean the work stopped moving.
 */
export async function reportTaskStall(task: TaskRecord, event: TaskEvent): Promise<string | null> {
  const latestAssignment = dbListAssignments(task.id)[0] ?? null;
  const reportToSessionName = latestAssignment?.reportToSessionName?.trim() || task.reportToSessionName?.trim() || null;
  const reportEvents = resolveTaskReportEvents(latestAssignment?.reportEvents ?? task.reportEvents);
  if (!reportToSessionName || !reportEvents.includes("blocked")) {
    return null;
  }
  const sourceSessionName = task.assigneeSessionName?.trim() || event.sessionName?.trim() || task.id;
  const resolvedReportToSessionName = resolveTaskReportToSessionName(reportToSessionName, {
    callerSessionName: sourceSessionName,
  });
  if (!resolvedReportToSessionName) {
    return null;
  }
  const lines = [
    `Task stalled: ${task.id} · ${neutralizeSystemMarkers(task.title)}`,
    ...(event.message ? [neutralizeSystemMarkers(event.message)] : []),
    `Assignee: ${task.assigneeAgentId ?? "-"}/${sourceSessionName}`,
    `Inspect: ravi tasks show ${task.id}`,
  ];
  await publishTaskSessionPrompt(resolvedReportToSessionName, {
    prompt: `[System] Answer: [from: ${sourceSessionName}] ${lines.join("\n")}`,
    deliveryBarrier: "after_response",
    _taskRuntime: { taskId: task.id, kind: "stalled", event: event.type },
  });
  return resolvedReportToSessionName;
}

function summarizeTasks(tasks: TaskRecord[]): TaskStreamStats {
  const stats: TaskStreamStats = {
    total: tasks.length,
    open: 0,
    dispatched: 0,
    inProgress: 0,
    blocked: 0,
    done: 0,
    failed: 0,
  };

  for (const task of tasks) {
    switch (task.status) {
      case "open":
        stats.open += 1;
        break;
      case "dispatched":
        stats.dispatched += 1;
        break;
      case "in_progress":
        stats.inProgress += 1;
        break;
      case "blocked":
        stats.blocked += 1;
        break;
      case "done":
        stats.done += 1;
        break;
      case "failed":
        stats.failed += 1;
        break;
    }
  }

  return stats;
}

function summarizeTaskEntities(tasks: TaskStreamTaskEntity[]): TaskStreamStats {
  return summarizeTasks(tasks.map((task) => ({ status: task.status }) as TaskRecord));
}

function resolveTaskCommandActor(actor?: string, fallback = "ravi.stream"): string {
  return actor?.trim() || fallback;
}

function resolveTaskCreateAssignee(agentId?: string, assigneeAgentId?: string): string | undefined {
  if (agentId && assigneeAgentId && agentId !== assigneeAgentId) {
    throw new Error(`Conflicting task.create assignee values: agentId=${agentId}, assigneeAgentId=${assigneeAgentId}`);
  }
  return agentId ?? assigneeAgentId;
}

/**
 * The scope of a runtime agent turn that task authorization applies to, or null
 * for the local operator, an admin principal and daemon-internal callers.
 */
function enforcedTaskCallerScope(): (ScopeContext & { agentId: string }) | null {
  if (!getContext()?.context) return null;
  const scopeCtx = getScopeContext();
  if (!scopeCtx.agentId || !isScopeEnforced(scopeCtx)) return null;
  return scopeCtx as ScopeContext & { agentId: string };
}

function sessionRefsFor(nameOrKey: string): string[] {
  const session = resolveSession(nameOrKey);
  return [...new Set([nameOrKey, session?.name, session?.sessionKey].filter((v): v is string => Boolean(v)))];
}

/**
 * An agent turn may hand work only to itself or to an agent it may mutate, and
 * may report to or speak as only sessions it can reach. Without this, the
 * baseline tasks group would let any agent drive another agent's sessions
 * under that agent's ceiling. Refusals look like the target does not exist.
 */
export function assertTaskTargetAuthorized(input: {
  agentId?: string;
  workerSessionName?: string;
  reportToSessionName?: string;
  actorSessionName?: string;
}): void {
  assertNoUserOverlayAutomationWrite("tasks");
  const scopeCtx = enforcedTaskCallerScope();
  if (!scopeCtx) return;
  const agentId = input.agentId?.trim();
  if (agentId && agentId !== scopeCtx.agentId && !canAccessResource(scopeCtx, agentId, "mutate")) {
    throw new CliExpectedError(`Agent not found in runtime config: ${agentId}`, "TASK_AGENT_NOT_FOUND");
  }
  const workerSession = input.workerSessionName?.trim();
  // Fresh task sessions inherit the already-authorized agent target. Reusing
  // an existing session needs write authority, even for the same agent.
  if (
    workerSession &&
    resolveSession(workerSession) &&
    !sessionRefsFor(workerSession).some((ref) => canModifySession(scopeCtx, ref))
  ) {
    throw new CliExpectedError(`Worker session not found: ${workerSession}`, "SESSION_NOT_FOUND");
  }
  const reportTo = input.reportToSessionName?.trim();
  if (reportTo && !sessionRefsFor(reportTo).some((ref) => canAccessSession(scopeCtx, ref))) {
    throw new CliExpectedError(`Report target session not found: ${reportTo}`, "REPORT_TARGET_NOT_FOUND");
  }
  const actorSession = input.actorSessionName?.trim();
  if (actorSession && !sessionRefsFor(actorSession).some((ref) => canModifySession(scopeCtx, ref))) {
    throw new CliExpectedError(`Actor session not found: ${actorSession}`, "SESSION_NOT_FOUND");
  }
}

function taskRelatedAgentIds(task: TaskRecord, assignment: TaskAssignment | null): string[] {
  return [assignment?.agentId, task.assigneeAgentId, task.createdByAgentId, assignment?.assignedByAgentId].filter(
    (value): value is string => Boolean(value),
  );
}

/** True when task reads are filtered by {@link isTaskVisibleToCaller}. */
export function taskCallerVisibilityEnforced(): boolean {
  return enforcedTaskCallerScope() !== null;
}

/**
 * A task is visible to an agent turn when it holds a grant on the task, when it
 * can read the task's assignee, creator or dispatcher agent, when the task
 * reports to one of its sessions, or when an open decision on it waits on the
 * agent (it must read the question to answer it).
 */
export function isTaskVisibleToCaller(task: TaskRecord): boolean {
  const scopeCtx = enforcedTaskCallerScope();
  if (!scopeCtx) return true;
  if (
    scopeHasCapability(scopeCtx, "read", "task", task.id) ||
    scopeHasCapability(scopeCtx, "mutate", "task", task.id)
  ) {
    return true;
  }
  const assignment = dbGetActiveAssignment(task.id);
  if (taskRelatedAgentIds(task, assignment).some((agentId) => canAccessResource(scopeCtx, agentId, "read"))) {
    return true;
  }
  const reportTo = assignment?.reportToSessionName ?? task.reportToSessionName;
  if (
    reportTo &&
    [scopeCtx.sessionName, scopeCtx.sessionKey].some((ref) => ref && sessionRefsFor(reportTo).includes(ref))
  ) {
    return true;
  }
  return dbListTaskDecisions(task.id).some(
    (decision) => decision.status === "open" && decision.ownerType === "agent" && decision.ownerId === scopeCtx.agentId,
  );
}

/**
 * Lifecycle and decision mutations belong to the task's assignee, creator and
 * dispatcher, or to whoever holds an explicit task grant. The command gate alone
 * lets every agent with the baseline tasks group through for any task id.
 */
export function assertTaskMutationAuthorized(
  task: TaskRecord,
  action: string,
  options: { verb: string; extraAgentIds?: Array<string | null | undefined> },
): void {
  const scopeCtx = enforcedTaskCallerScope();
  if (!scopeCtx) return;
  const assignment = dbGetActiveAssignment(task.id);
  const related = [...taskRelatedAgentIds(task, assignment), ...(options.extraAgentIds ?? [])];
  if (related.includes(scopeCtx.agentId)) return;
  if (
    scopeHasCapability(scopeCtx, "mutate", "task", task.id) ||
    scopeHasCapability(scopeCtx, "mutate", "tasks", action)
  ) {
    return;
  }
  if (!isTaskVisibleToCaller(task)) {
    throw new Error(`Task not found: ${task.id}`);
  }
  throw new CliExpectedError(
    `Cannot ${options.verb} task ${task.id}: only its assignee, creator or dispatcher may do that.`,
    "PERMISSION_DENIED",
    1,
    `Ask the task's owner, or have an operator grant mutate task:${task.id}`,
  );
}

export function requireTaskRuntimeAgent(agentId: string): { id: string; cwd: string } {
  const normalizedAgentId = agentId.trim();
  const agent = getAgent(normalizedAgentId);
  if (!agent) {
    throw new CliExpectedError(`Agent not found in runtime config: ${normalizedAgentId}`, "TASK_AGENT_NOT_FOUND");
  }

  return {
    id: normalizedAgentId,
    cwd: expandHome(agent.cwd),
  };
}

export function resolveTaskCreateAssigneeAgent(agentId?: string, assigneeAgentId?: string): string | undefined {
  const resolvedAgentId = resolveTaskCreateAssignee(agentId, assigneeAgentId);
  if (!resolvedAgentId) {
    return undefined;
  }

  return requireTaskRuntimeAgent(resolvedAgentId).id;
}

export function resolveTaskRuntimeForRead(
  task: TaskRecord,
  options: {
    profile?: ResolvedTaskProfile;
    assignment?: TaskAssignment | null;
    launchPlan?: TaskLaunchPlan | null;
    sessionModelOverride?: string | null;
    sessionEffortOverride?: string | null;
    sessionThinkingLevel?: string | null;
  } = {},
): TaskRuntimeResolution {
  const profile = options.profile ?? resolveTaskProfileForTask(task);
  const launchPlan = options.launchPlan === undefined ? dbGetTaskLaunchPlan(task.id) : options.launchPlan;
  const agentId =
    options.assignment?.agentId ?? launchPlan?.agentId ?? task.assigneeAgentId ?? task.createdByAgentId ?? undefined;
  const agent = agentId ? getAgent(agentId) : undefined;
  const agentModel = agent?.model;
  const agentEffort = agent?.effort;
  const runtimeSessionName = options.assignment?.sessionName ?? launchPlan?.sessionName ?? task.assigneeSessionName;
  const runtimeSession = runtimeSessionName ? getSessionByName(runtimeSessionName) : null;
  const sessionModelOverride =
    options.sessionModelOverride !== undefined ? options.sessionModelOverride : runtimeSession?.modelOverride;
  const sessionEffortOverride =
    options.sessionEffortOverride !== undefined ? options.sessionEffortOverride : runtimeSession?.effortOverride;
  const sessionThinkingLevel =
    options.sessionThinkingLevel !== undefined ? options.sessionThinkingLevel : runtimeSession?.thinkingLevel;
  const defaults = resolveRuntimeDefaults();
  return resolveTaskRuntimeOptions({
    task,
    profile,
    assignment: options.assignment,
    launchPlan,
    sessionModelOverride,
    sessionEffortOverride,
    sessionThinkingLevel,
    agentModel,
    agentEffort,
    configModel: defaults.model.value,
    configModelSource: defaults.model.source,
  });
}

export function isTaskStreamCommand(name: string): name is TaskStreamCommandName {
  return (TASK_STREAM_COMMAND_NAMES as readonly string[]).includes(name);
}

export function buildTaskEventPayload(task: TaskRecord, event: TaskEvent): TaskStreamEventPayload {
  const latestAssignment = dbListAssignments(task.id)[0] ?? null;
  const reportToSessionName = latestAssignment?.reportToSessionName ?? task.reportToSessionName ?? null;
  const reportEvents = resolveTaskReportEvents(latestAssignment?.reportEvents ?? task.reportEvents);
  const profile = resolveTaskProfileForTask(task);
  const artifacts = buildTaskArtifactSummary(task, latestAssignment);
  const dependencySurface = getTaskDependencySurface(task, latestAssignment);
  const taskEntity = toTaskStreamEntity(task, latestAssignment);
  return {
    kind: "task.event",
    taskId: task.id,
    status: task.status,
    visualStatus: deriveTaskVisualStatus(task, dependencySurface.readiness, latestAssignment),
    priority: task.priority,
    progress: task.progress,
    profileId: profile.id,
    taskProfile: profile,
    archivedAt: task.archivedAt ?? null,
    archivedBy: task.archivedBy ?? null,
    archiveReason: task.archiveReason ?? null,
    parentTaskId: task.parentTaskId ?? null,
    createdByAgentId: task.createdByAgentId ?? null,
    createdBySessionName: task.createdBySessionName ?? null,
    dispatcherSessionName: latestAssignment?.assignedBySessionName ?? latestAssignment?.assignedBy ?? null,
    reportToSessionName,
    reportEvents,
    assigneeAgentId: task.assigneeAgentId ?? null,
    assigneeSessionName: task.assigneeSessionName ?? null,
    readiness: dependencySurface.readiness,
    launchPlan: dependencySurface.launchPlan,
    activeAssignment: dbGetActiveAssignment(task.id),
    task: taskEntity,
    event,
    artifacts,
  };
}

export function buildTaskStreamSnapshot(args: Record<string, unknown> = {}): TaskStreamSnapshotEntity {
  const parsed = TaskSnapshotArgsSchema.parse(args);
  const archiveMode = resolveTaskArchiveMode(parsed);
  if (parsed.taskId) {
    const details = getTaskDetails(parsed.taskId);
    if (!details.task) {
      throw new Error(`Task not found: ${parsed.taskId}`);
    }
    const selectedTask = toTaskStreamEntity(details.task, details.activeAssignment);
    const dependencySurface = getTaskDependencySurface(details.task, details.activeAssignment);

    return {
      query: {
        taskId: parsed.taskId,
        status: null,
        agentId: null,
        sessionName: null,
        archiveMode,
        eventsLimit: parsed.eventsLimit,
      },
      items: [selectedTask],
      stats: summarizeTaskEntities([selectedTask]),
      artifacts: selectedTask.artifacts,
      selectedTask: {
        task: selectedTask,
        parentTask: details.parentTask ? toTaskStreamEntity(details.parentTask) : null,
        childTasks: details.childTasks.map((childTask) => toTaskStreamEntity(childTask)),
        dependencies: dependencySurface.dependencies,
        dependents: dependencySurface.dependents,
        launchPlan: dependencySurface.launchPlan,
        readiness: dependencySurface.readiness,
        activeAssignment: details.activeAssignment,
        assignments: details.assignments,
        events: details.events.slice(-parsed.eventsLimit),
        comments: details.comments.slice(-parsed.eventsLimit),
      },
    };
  }

  const rawStatusFilter = parsed.status === "dispatched" || parsed.status === "in_progress" ? undefined : parsed.status;
  const tasks = listTasks({
    ...(rawStatusFilter ? { status: rawStatusFilter } : {}),
    ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
    ...(parsed.sessionName ? { sessionName: parsed.sessionName } : {}),
    archiveMode,
  });
  const items = tasks
    .map((task) => {
      const activeAssignment = dbGetActiveAssignment(task.id);
      return toTaskStreamEntity(task, activeAssignment);
    })
    .filter((task) => (parsed.status ? task.status === parsed.status : true));

  return {
    query: {
      taskId: null,
      status: parsed.status ?? null,
      agentId: parsed.agentId ?? null,
      sessionName: parsed.sessionName ?? null,
      archiveMode,
      eventsLimit: parsed.eventsLimit,
    },
    items,
    stats: summarizeTaskEntities(items),
    artifacts: createEmptyTaskArtifactSummary(),
    selectedTask: null,
  };
}

export async function executeTaskStreamCommand(
  name: TaskStreamCommandName,
  rawArgs: Record<string, unknown> = {},
  options: { actor?: string } = {},
): Promise<Record<string, unknown>> {
  switch (name) {
    case "task.create": {
      const args = TaskCreateCommandArgsSchema.parse(rawArgs);
      const assigneeAgentId = resolveTaskCreateAssigneeAgent(args.agentId, args.assigneeAgentId);
      assertTaskTargetAuthorized({
        agentId: assigneeAgentId,
        workerSessionName: args.sessionName,
        reportToSessionName: args.reportToSessionName,
      });
      const created = await createTask({
        title: args.title,
        instructions: args.instructions,
        priority: args.priority,
        ...(args.profileId ? { profileId: args.profileId } : {}),
        ...(args.dependsOnTaskIds ? { dependsOnTaskIds: args.dependsOnTaskIds } : {}),
        ...(typeof args.checkpointIntervalMs === "number" ? { checkpointIntervalMs: args.checkpointIntervalMs } : {}),
        ...(args.reportToSessionName ? { reportToSessionName: args.reportToSessionName } : {}),
        ...(args.reportEvents ? { reportEvents: args.reportEvents } : {}),
        ...(args.parentTaskId ? { parentTaskId: args.parentTaskId } : {}),
        ...(args.tagSlugs ? { tagSlugs: args.tagSlugs } : {}),
        ...(args.runtimeOverride ? { runtimeOverride: args.runtimeOverride } : {}),
        createdBy: args.createdBy ?? resolveTaskCommandActor(args.actor, options.actor),
        createdByAgentId: args.createdByAgentId,
        createdBySessionName: args.createdBySessionName,
        ...(args.worktree ? { worktree: args.worktree } : {}),
      });
      await emitTaskEvent(created.task, created.event);
      for (const relatedEvent of created.relatedEvents) {
        await emitTaskEvent(relatedEvent.task, relatedEvent.event);
      }

      if (assigneeAgentId) {
        const dispatch = await queueOrDispatchTask(created.task.id, {
          agentId: assigneeAgentId,
          sessionName: args.sessionName ?? getDefaultTaskSessionNameForTask(created.task),
          assignedBy: args.createdBy ?? resolveTaskCommandActor(args.actor, options.actor),
          ...(args.createdByAgentId ? { assignedByAgentId: args.createdByAgentId } : {}),
          ...(args.createdBySessionName ? { assignedBySessionName: args.createdBySessionName } : {}),
          ...(typeof args.checkpointIntervalMs === "number" ? { checkpointIntervalMs: args.checkpointIntervalMs } : {}),
          ...(args.reportToSessionName ? { reportToSessionName: args.reportToSessionName } : {}),
          ...(args.reportEvents ? { reportEvents: args.reportEvents } : {}),
          ...(args.runtimeOverride ? { runtimeOverride: args.runtimeOverride } : {}),
          ...(args.worktree ? { worktree: args.worktree } : {}),
        });
        await emitTaskEvent(dispatch.task, dispatch.event);
        return {
          action: name,
          task: toTaskStreamEntity(dispatch.task),
          event: created.event,
          ...(dispatch.mode === "dispatched"
            ? {
                dispatch: {
                  assignment: dispatch.assignment,
                  event: dispatch.event,
                  sessionName: dispatch.sessionName,
                },
              }
            : {
                launchPlan: dispatch.launchPlan,
                readiness: dispatch.readiness,
              }),
        };
      }

      return {
        action: name,
        task: toTaskStreamEntity(created.task),
        event: created.event,
        relatedEvents: created.relatedEvents,
      };
    }

    case "task.dispatch": {
      const args = TaskDispatchCommandArgsSchema.parse(rawArgs);
      const task = dbGetTask(args.taskId);
      const result = await queueOrDispatchTask(args.taskId, {
        agentId: args.agentId,
        sessionName:
          args.sessionName ?? (task ? getDefaultTaskSessionNameForTask(task) : getDefaultTaskSessionName(args.taskId)),
        assignedBy: args.assignedBy ?? resolveTaskCommandActor(args.actor, options.actor),
        ...(typeof args.checkpointIntervalMs === "number" ? { checkpointIntervalMs: args.checkpointIntervalMs } : {}),
        ...(args.reportToSessionName ? { reportToSessionName: args.reportToSessionName } : {}),
        ...(args.reportEvents ? { reportEvents: args.reportEvents } : {}),
        ...(args.runtimeOverride ? { runtimeOverride: args.runtimeOverride } : {}),
        ...(args.worktree ? { worktree: args.worktree } : {}),
      });
      await emitTaskEvent(result.task, result.event);
      return {
        action: name,
        task: toTaskStreamEntity(result.task),
        event: result.event,
        ...(result.mode === "dispatched"
          ? {
              assignment: result.assignment,
              sessionName: result.sessionName,
            }
          : {
              launchPlan: result.launchPlan,
              readiness: result.readiness,
            }),
      };
    }

    case "task.report": {
      const args = TaskReportCommandArgsSchema.parse(rawArgs);
      const { task, event } = reportTaskProgress(args.taskId, {
        ...(args.actor ? { actor: args.actor } : options.actor ? { actor: options.actor } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.sessionName ? { sessionName: args.sessionName } : {}),
        message: args.message ?? "",
        ...(typeof args.progress === "number" ? { progress: args.progress } : {}),
      });
      await emitTaskEvent(task, event);
      return {
        action: name,
        task: toTaskStreamEntity(task),
        event,
      };
    }

    case "task.comment": {
      const args = TaskCommentCommandArgsSchema.parse(rawArgs);
      const result = await commentTask(args.taskId, {
        author: args.author ?? resolveTaskCommandActor(options.actor),
        authorAgentId: args.authorAgentId,
        authorSessionName: args.authorSessionName,
        body: args.body,
      });
      await emitTaskEvent(result.task, result.event);
      return {
        action: name,
        task: toTaskStreamEntity(result.task),
        event: result.event,
        comment: result.comment,
        steeredSessionName: result.steeredSessionName ?? null,
      };
    }

    case "task.archive": {
      const args = TaskArchiveCommandArgsSchema.parse(rawArgs);
      const result = archiveTask(args.taskId, {
        ...(args.actor ? { actor: args.actor } : options.actor ? { actor: options.actor } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.sessionName ? { sessionName: args.sessionName } : {}),
        reason: args.reason,
      });
      if (!result.wasNoop) {
        await emitTaskEvent(result.task, result.event);
      }
      return {
        action: name,
        task: toTaskStreamEntity(result.task),
        event: result.event,
      };
    }

    case "task.unarchive": {
      const args = TaskUnarchiveCommandArgsSchema.parse(rawArgs);
      const result = unarchiveTask(args.taskId, {
        ...(args.actor ? { actor: args.actor } : options.actor ? { actor: options.actor } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.sessionName ? { sessionName: args.sessionName } : {}),
      });
      if (!result.wasNoop) {
        await emitTaskEvent(result.task, result.event);
      }
      return {
        action: name,
        task: toTaskStreamEntity(result.task),
        event: result.event,
      };
    }

    case "task.done": {
      const args = TaskDoneCommandArgsSchema.parse(rawArgs);
      const completion = await completeTask(args.taskId, {
        ...(args.actor ? { actor: args.actor } : options.actor ? { actor: options.actor } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.sessionName ? { sessionName: args.sessionName } : {}),
        message: args.summary,
      });
      if (!completion.wasNoop) {
        await emitTaskEvent(completion.task, completion.event);
        for (const relatedEvent of completion.relatedEvents) {
          await emitTaskEvent(relatedEvent.task, relatedEvent.event);
        }
      }
      return {
        action: name,
        task: toTaskStreamEntity(completion.task),
        event: completion.event,
      };
    }

    case "task.block": {
      const args = TaskBlockCommandArgsSchema.parse(rawArgs);
      const result = blockTask(args.taskId, {
        ...(args.actor ? { actor: args.actor } : options.actor ? { actor: options.actor } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.sessionName ? { sessionName: args.sessionName } : {}),
        message: args.reason,
        ...(typeof args.progress === "number" ? { progress: args.progress } : {}),
      });
      await emitTaskEvent(result.task, result.event);
      for (const relatedEvent of result.relatedEvents) {
        await emitTaskEvent(relatedEvent.task, relatedEvent.event);
      }
      return {
        action: name,
        task: toTaskStreamEntity(result.task),
        event: result.event,
      };
    }

    case "task.fail": {
      const args = TaskFailCommandArgsSchema.parse(rawArgs);
      const failure = failTask(args.taskId, {
        ...(args.actor ? { actor: args.actor } : options.actor ? { actor: options.actor } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.sessionName ? { sessionName: args.sessionName } : {}),
        message: args.reason,
      });
      await emitTaskEvent(failure.task, failure.event);
      for (const relatedEvent of failure.relatedEvents) {
        await emitTaskEvent(relatedEvent.task, relatedEvent.event);
      }
      return {
        action: name,
        task: toTaskStreamEntity(failure.task),
        event: failure.event,
      };
    }
  }

  const exhaustive: never = name;
  throw new Error(`Unsupported task command: ${exhaustive}`);
}

export function getDefaultTaskSessionName(taskId: string, profileId?: string | null): string {
  return getDefaultTaskSessionNameForProfile(taskId, profileId);
}

export function getTaskActor(): { actor?: string; agentId?: string; sessionName?: string } {
  const ctx = getContext();
  return {
    actor: ctx?.sessionName ?? ctx?.agentId ?? process.env.USER ?? "cli",
    ...(ctx?.agentId ? { agentId: ctx.agentId } : {}),
    ...(ctx?.sessionName ? { sessionName: ctx.sessionName } : {}),
  };
}

/** The watcher journals topic handoff separately from the per-event automation claims. */
export async function publishTaskEvent(task: TaskRecord, event: TaskEvent, beforePublish?: () => void) {
  const payload = buildTaskEventPayload(task, event);
  // A manual CLI and a resuming watcher can own the same dispatch task event.
  // A prompt receipt is never a receipt for this topic.
  const dispatch =
    event.type === "task.dispatched" &&
    (getDb()
      .query("SELECT topic_published_at FROM task_launch_dispatch_receipts WHERE task_id=? AND event_id=?")
      .get(task.id, event.id) as { topic_published_at: number | null } | null);
  if (dispatch && dispatch.topic_published_at !== null) return payload;
  await nats.emit(
    `${TASK_EVENT_PREFIX}.${task.id}.event`,
    payload as unknown as Record<string, unknown>,
    beforePublish ? { beforePublish } : undefined,
  );
  if (dispatch)
    getDb()
      .query(
        "UPDATE task_launch_dispatch_receipts SET topic_published_at=COALESCE(topic_published_at,?) WHERE task_id=? AND event_id=?",
      )
      .run(Date.now(), task.id, event.id);
  return payload;
}

export async function emitTaskEvent(task: TaskRecord, event: TaskEvent): Promise<void> {
  const payload = await publishTaskEvent(task, event);

  if (toTaskReportEvent(event.type)) {
    try {
      await reportTaskEvent(task, event);
    } catch (error) {
      log.warn("Failed to publish task report", {
        taskId: task.id,
        reportToSessionName: payload.reportToSessionName,
        reportEvents: payload.reportEvents,
        error,
      });
    }
  }

  try {
    const { executeTaskAutomationsForEvent } = await import("./automations.js");
    await executeTaskAutomationsForEvent(task, event);
  } catch (error) {
    log.warn("Failed to execute task automations", {
      taskId: task.id,
      eventType: event.type,
      error,
    });
  }
}

export function buildTaskDispatchPrompt(
  task: TaskRecord,
  agentId: string,
  sessionName: string,
  options: {
    sessionCwd: string;
    worktree?: TaskWorktreeConfig;
    taskDocPath?: string | null;
    taskProfile?: ResolvedTaskProfile;
    primaryArtifact?: TaskProfileArtifactRef | null;
  },
): string {
  const taskProfile = options.taskProfile ?? resolveTaskProfileForTask(task);
  return buildTaskDispatchPromptForProfile(task, agentId, sessionName, {
    effectiveCwd: options.sessionCwd,
    ...(options.worktree ? { worktree: options.worktree } : {}),
    ...(options.taskDocPath !== undefined ? { taskDocPath: options.taskDocPath } : {}),
    taskProfile,
    ...(options.primaryArtifact !== undefined ? { primaryArtifact: options.primaryArtifact } : {}),
  });
}

export function buildTaskResumePrompt(
  task: TaskRecord,
  _agentId: string,
  _sessionName: string,
  options: {
    sessionCwd: string;
    worktree?: TaskWorktreeConfig;
    taskDocPath?: string | null;
    taskProfile?: ResolvedTaskProfile;
    primaryArtifact?: TaskProfileArtifactRef | null;
  },
): string {
  const taskProfile = options.taskProfile ?? resolveTaskProfileForTask(task);
  return buildTaskResumePromptForProfile(task, {
    effectiveCwd: options.sessionCwd,
    ...(options.worktree ? { worktree: options.worktree } : {}),
    ...(options.taskDocPath !== undefined ? { taskDocPath: options.taskDocPath } : {}),
    taskProfile,
    ...(options.primaryArtifact !== undefined ? { primaryArtifact: options.primaryArtifact } : {}),
  });
}

function resolveTaskSubjectFromRuntime(): SubjectRef | undefined {
  const ctx = getContext();
  const target = ctx?.context?.metadata?.turnReplyTarget as { chatId?: string; canonicalChatId?: string } | undefined;

  // A relayed turn carries an agent actor and no context `source`; the reply
  // target is the only place that still knows which conversation asked.
  return resolveSubject({
    env: process.env,
    chatIds: [
      ctx?.source?.chatId,
      ctx?.source?.canonicalChatId,
      target?.chatId,
      target?.canonicalChatId,
      process.env.RAVI_CHAT_ID,
      process.env.RAVI_CANONICAL_CHAT_ID,
    ],
  });
}

/**
 * Record the verified human request behind the turn creating this task, so
 * the task's dispatch turns act for that person in Bases (see
 * `src/runtime/delegated-requester.ts`). No verified request, no requester.
 */
function recordTaskRequester(taskId: string): void {
  const requesterContextId = resolveRequesterContextIdFor(getContext()?.context);
  if (requesterContextId) dbSetTaskRequesterContext(taskId, requesterContextId);
}

export function createTask(input: CreateTaskInput): {
  wasNoop?: boolean;
  task: TaskRecord;
  event: TaskEvent;
  relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }>;
} {
  const replay = dbFindTaskCreation(input);
  if (replay) return { ...replay, relatedEvents: [] };
  const resolvedInput = resolveCreateTaskReportTarget(input);

  if (resolvedInput.parentTaskId) {
    const parentTask = dbGetTask(resolvedInput.parentTaskId);
    if (!parentTask) {
      throw new Error(`Parent task not found: ${resolvedInput.parentTaskId}`);
    }
  }

  const dependencyIds = [
    ...new Set((resolvedInput.dependsOnTaskIds ?? []).map((taskId) => taskId.trim()).filter(Boolean)),
  ];
  for (const dependencyId of dependencyIds) {
    if (!dbGetTask(dependencyId)) {
      throw new Error(`Dependency task not found: ${dependencyId}`);
    }
  }

  const profile = resolveTaskProfile(requireTaskProfileDefinition(resolvedInput.profileId).id);
  const profileInput = resolveTaskProfileInputValues(profile, resolvedInput.profileInput);
  validateTaskCreateProfileOrThrow(resolvedInput, profile, profileInput);
  const initialProfileState = resolveTaskProfileState(
    {
      title: resolvedInput.title,
      profileId: profile.id,
      profileSnapshot: buildTaskProfileSnapshot(profile),
      profileInput,
    },
    profile,
  );
  const created = dbCreateTask(
    {
      ...resolvedInput,
      ...(resolvedInput.subject ? {} : { subject: resolveTaskSubjectFromRuntime() }),
      ...(taskProfileUsesObserver(profile) && typeof resolvedInput.checkpointIntervalMs !== "number"
        ? { checkpointIntervalMs: DEFAULT_TASK_OBSERVER_STALL_INTERVAL_MS }
        : {}),
      profileId: profile.id,
      profileVersion: profile.version,
      profileSource: profile.source,
      profileSnapshot: buildTaskProfileSnapshot(profile),
      ...(Object.keys(profileInput).length > 0 ? { profileInput } : {}),
      ...(initialProfileState ? { profileState: initialProfileState } : {}),
      ...(resolvedInput.runtimeOverride
        ? { runtimeOverride: normalizeTaskRuntimeOptions(resolvedInput.runtimeOverride) }
        : {}),
    },
    input,
  );

  if (created.wasNoop) return { task: created.task, event: created.event, relatedEvents: [], wasNoop: true };
  recordTaskRequester(created.task.id);

  try {
    const { task: profiledTask, profile: resolvedProfile } = ensureResolvedTaskProfile(created.task, {
      persistMissingProfileState: true,
    });
    const bootstrappedTask = ensureTaskWorkspaceBootstrap(profiledTask, resolvedProfile);
    let task = taskProfileRequiresTaskDocument(resolvedProfile)
      ? ensureRequiredTaskDocument(bootstrappedTask, {
          profile: resolvedProfile,
          initializeSection: buildTaskCreatedDocSection(bootstrappedTask, created.event),
        })
      : bootstrappedTask;
    assertTaskDocumentInvariant(task, resolvedProfile, "task.create");
    const relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }> = [];
    for (const dependencyId of dependencyIds) {
      dbAddTaskDependency(task.id, dependencyId);
      const eventResult = dbAppendTaskEvent(
        task.id,
        "task.dependency.added",
        {
          actor: input.createdBy,
          agentId: input.createdByAgentId,
          sessionName: input.createdBySessionName,
          message: formatDependencyMutationMessage(task.id, dependencyId, "added"),
          relatedTaskId: dependencyId,
          progress: task.progress,
        },
        { touchTask: true },
      );
      task = eventResult.task;
      relatedEvents.push({ task: eventResult.task, event: eventResult.event });
    }
    syncTaskCanonicalTags(task, resolvedProfile, resolvedInput);
    return { task, event: created.event, relatedEvents };
  } catch (error) {
    dbRollbackTaskCreation(created.task);
    rmSync(getCanonicalTaskDir(created.task.id), { recursive: true, force: true });
    throw error;
  }
}

export function listTasks(options: ListTasksOptions = {}): TaskRecord[] {
  return dbListTasks(options);
}

export function getTaskDetails(taskId: string): {
  task: TaskRecord | null;
  taskProfile: ResolvedTaskProfile | null;
  tags: TagBinding[];
  parentTask: TaskRecord | null;
  childTasks: TaskRecord[];
  activeAssignment: ReturnType<typeof dbGetActiveAssignment>;
  assignments: ReturnType<typeof dbListAssignments>;
  events: ReturnType<typeof dbListTaskEvents>;
  comments: ReturnType<typeof dbListTaskComments>;
  decisions: TaskDecision[];
} {
  const task = dbGetTask(taskId);
  const surfacedTask = task ? surfaceTaskRecordForRead(task) : null;
  const parentTask =
    surfacedTask?.task.parentTaskId && dbGetTask(surfacedTask.task.parentTaskId)
      ? surfaceTaskRecordForRead(dbGetTask(surfacedTask.task.parentTaskId)!).task
      : null;
  return {
    task: surfacedTask?.task ?? null,
    taskProfile: surfacedTask?.profile ?? null,
    tags: surfacedTask ? searchTagBindingsForSelector({ selector: { task: surfacedTask.task.id } }).bindings : [],
    parentTask,
    childTasks: surfacedTask
      ? dbListChildTasks(surfacedTask.task.id).map((childTask) => surfaceTaskRecordForRead(childTask).task)
      : [],
    activeAssignment: dbGetActiveAssignment(taskId),
    assignments: dbListAssignments(taskId),
    events: dbListTaskEvents(taskId, 200),
    comments: dbListTaskComments(taskId, 200),
    decisions: dbListTaskDecisions(taskId),
  };
}

function isTaskDependencyEditable(task: TaskRecord): boolean {
  return task.status === "open";
}

function assertTaskDependencyEditable(task: TaskRecord, action: "add" | "remove"): void {
  if (!isTaskDependencyEditable(task)) {
    throw new Error(
      `Cannot ${action} dependencies for task ${task.id} while status is ${task.status}. Dependencies gate start; edit them before dispatching work.`,
    );
  }
}

function taskDependsOn(taskId: string, targetTaskId: string, visited = new Set<string>()): boolean {
  if (taskId === targetTaskId) {
    return true;
  }
  if (visited.has(taskId)) {
    return false;
  }
  visited.add(taskId);
  return dbListTaskDependencies(taskId).some((dependency) =>
    taskDependsOn(dependency.dependsOnTaskId, targetTaskId, visited),
  );
}

function assertTaskDependencyEdge(taskId: string, dependsOnTaskId: string): void {
  if (taskId === dependsOnTaskId) {
    throw new Error("A task cannot depend on itself.");
  }
  if (taskDependsOn(dependsOnTaskId, taskId)) {
    throw new Error(`Dependency cycle detected: ${taskId} cannot depend on ${dependsOnTaskId}.`);
  }
}

function formatDependencyMutationMessage(taskId: string, dependsOnTaskId: string, verb: "added" | "removed"): string {
  return verb === "added"
    ? `Dependency added: ${taskId} now waits for ${dependsOnTaskId}.`
    : `Dependency removed: ${taskId} no longer waits for ${dependsOnTaskId}.`;
}

function buildDependencySatisfiedMessage(taskId: string, dependsOnTaskId: string): string {
  return `Dependency satisfied: ${taskId} no longer waits for ${dependsOnTaskId}.`;
}

function buildReadyMessage(_task: TaskRecord, launchPlan?: TaskLaunchPlan | null): string {
  return launchPlan
    ? `All dependencies satisfied; auto-dispatching via launch plan to ${launchPlan.agentId}/${launchPlan.sessionName}.`
    : "All dependencies satisfied; task is ready to start.";
}

export function getTaskLaunchPlan(taskId: string): TaskLaunchPlan | null {
  return dbGetTaskLaunchPlan(taskId);
}

function recordTaskReadiness(taskId: string, beforeUnsatisfiedCount: number): RelatedTaskEvent[] {
  const task = dbGetTask(taskId);
  if (!task) {
    return [];
  }

  const dependencySurface = getTaskDependencySurface(task);
  if (
    task.archivedAt ||
    task.status !== "open" ||
    beforeUnsatisfiedCount <= 0 ||
    dependencySurface.readiness.unsatisfiedDependencyCount > 0
  ) {
    return [];
  }

  const readyEvent = dbAppendTaskEvent(
    taskId,
    "task.ready",
    {
      actor: "task.dependencies",
      message: buildReadyMessage(task, dependencySurface.launchPlan),
      progress: task.progress,
    },
    { touchTask: true },
  );
  return [readyEvent];
}

async function reconcileTaskReadinessTransition(taskId: string, beforeUnsatisfiedCount: number) {
  const events = recordTaskReadiness(taskId, beforeUnsatisfiedCount);
  return dispatchReadyTasks(events);
}

function launchInput(launchPlan: TaskLaunchPlan): DispatchTaskInput {
  return {
    agentId: launchPlan.agentId,
    sessionName: launchPlan.sessionName,
    assignedBy: launchPlan.assignedBy ?? "task.launch-plan",
    ...(launchPlan.assignedByAgentId ? { assignedByAgentId: launchPlan.assignedByAgentId } : {}),
    ...(launchPlan.assignedBySessionName ? { assignedBySessionName: launchPlan.assignedBySessionName } : {}),
    ...(launchPlan.worktree ? { worktree: launchPlan.worktree } : {}),
    ...(typeof launchPlan.checkpointIntervalMs === "number"
      ? { checkpointIntervalMs: launchPlan.checkpointIntervalMs }
      : {}),
    ...(launchPlan.reportToSessionName ? { reportToSessionName: launchPlan.reportToSessionName } : {}),
    ...(launchPlan.reportEvents ? { reportEvents: launchPlan.reportEvents } : {}),
    ...(launchPlan.runtimeOverride ? { runtimeOverride: launchPlan.runtimeOverride } : {}),
  };
}

type RelatedTaskEvent = { task: TaskRecord; event: TaskEvent };

async function dispatchReadyTasks(events: RelatedTaskEvent[]) {
  const related: RelatedTaskEvent[] = [];
  for (const item of events) {
    related.push(item);
    if (item.event.type !== "task.ready") continue;
    const launch = dbGetTaskLaunchPlan(item.task.id);
    if (!launch) continue;
    const { task, event } = await dispatchTask(item.task.id, launchInput(launch));
    related.push({ task, event });
  }
  return related;
}

// The dispatch event and the handoff fence share the assignment transaction.
// After admission, an uncertain worker publication requires reconciliation.
export async function dispatchJournaledLaunch(
  launch: TaskLaunchPlan,
  guard: () => void,
  record: (event: TaskEvent, assignmentId: string) => void,
) {
  const taskId = launch.taskId;
  const input = launchInput(launch);
  const fulfilled = getDb()
    .transaction(() => {
      guard();
      if (dbGetTaskLaunchPlan(taskId)) return false;
      const manual = getDb()
        .query(`SELECT p.assignment_id,p.event_id FROM task_launch_dispatch_receipts p
        JOIN task_assignments a ON a.id=p.assignment_id
        WHERE p.task_id=? AND p.plan_json=? AND a.task_id=p.task_id AND a.status!='superseded'
        AND (a.dispatch_published_at IS NOT NULL OR a.execution_status='admitted')`)
        .get(taskId, JSON.stringify(launch)) as { assignment_id: string; event_id: number } | null;
      if (!manual) throw new Error("Dependent launch missing matching dispatch proof");
      const event = dbGetTaskEvent(taskId, manual.event_id);
      if (event.type !== "task.dispatched") throw new Error("Dependent dispatch event changed");
      record(event, manual.assignment_id);
      return true;
    })
    .immediate();
  if (fulfilled) return;
  const prepared = prepareLocalTask(taskId, input);
  const admitted = getDb()
    .transaction(() => {
      guard();
      const task = dbGetTask(taskId);
      if (
        !task ||
        task.archivedAt ||
        task.status !== "open" ||
        dbListTaskDecisions(taskId).some((d) => d.status === "open") ||
        JSON.stringify(dbGetTaskLaunchPlan(taskId)) !== JSON.stringify(launch)
      )
        throw new Error("Dependent launch changed or suspended");
      const result = admitLocalTask(taskId, input, prepared);
      record(result.event, result.assignment.id);
      return result;
    })
    .immediate();
  guard();
  await publishLocalTask(admitted, guard);
}

export async function queueTaskLaunch(
  taskId: string,
  input: DispatchTaskInput,
): Promise<{
  mode: "launch_planned";
  task: TaskRecord;
  launchPlan: TaskLaunchPlan;
  readiness: TaskReadiness;
  event: TaskEvent;
}> {
  const task = dbGetTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const dependencySurface = getTaskDependencySurface(task);
  if (dependencySurface.readiness.unsatisfiedDependencyCount === 0) {
    throw new Error(`Task ${taskId} is already ready; dispatch it instead of arming a launch plan.`);
  }
  const resolvedInput = resolveDispatchTaskReportTarget(input);
  assertLocalExecutor(taskId);
  const prepared = prepareTaskDispatchContext(task, resolvedInput, "arm a launch plan");
  const launchPlan = getDb()
    .transaction(() => {
      assertLocalExecutor(taskId);
      return dbSetTaskLaunchPlan(taskId, {
        ...resolvedInput,
        agentId: prepared.agentId,
        sessionName: prepared.sessionName,
        ...(prepared.worktree ? { worktree: prepared.worktree } : {}),
      });
    })
    .immediate();
  const eventResult = dbAppendTaskEvent(
    taskId,
    "task.launch-planned",
    {
      actor: resolvedInput.assignedBy,
      agentId: launchPlan.agentId,
      sessionName: launchPlan.sessionName,
      message: `Launch plan armed for ${launchPlan.agentId}/${launchPlan.sessionName}.`,
      progress: task.progress,
    },
    { touchTask: true },
  );

  return {
    mode: "launch_planned",
    task: eventResult.task,
    launchPlan,
    readiness: getTaskDependencySurface(eventResult.task).readiness,
    event: eventResult.event,
  };
}

export async function queueOrDispatchTask(
  taskId: string,
  input: DispatchTaskInput,
): Promise<
  | ({
      mode: "launch_planned";
      launchPlan: TaskLaunchPlan;
      readiness: TaskReadiness;
    } & Awaited<ReturnType<typeof queueTaskLaunch>>)
  | ({
      mode: "dispatched";
      readiness: TaskReadiness;
    } & Awaited<ReturnType<typeof dispatchTask>>)
> {
  const task = dbGetTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const dependencySurface = getTaskDependencySurface(task);
  if (task.status === "open" && dependencySurface.readiness.unsatisfiedDependencyCount > 0) {
    const planned = await queueTaskLaunch(taskId, input);
    return {
      ...planned,
      mode: "launch_planned",
      readiness: planned.readiness,
    };
  }

  const dispatched = await dispatchTask(taskId, input);
  return {
    ...dispatched,
    mode: "dispatched",
    readiness: getTaskDependencySurface(dispatched.task, dispatched.assignment).readiness,
  };
}

export async function addTaskDependency(
  taskId: string,
  dependsOnTaskId: string,
): Promise<{
  task: TaskRecord;
  dependency: TaskDependencyRecord;
  event: TaskEvent;
  readiness: TaskReadiness;
  relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }>;
  wasNoop?: boolean;
}> {
  const task = dbGetTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskDependencyEditable(task, "add");
  if (!dbGetTask(dependsOnTaskId)) {
    throw new Error(`Dependency task not found: ${dependsOnTaskId}`);
  }
  assertTaskDependencyEdge(taskId, dependsOnTaskId);
  const beforeUnsatisfiedCount = getTaskDependencySurface(task).readiness.unsatisfiedDependencyCount;
  const added = dbAddTaskDependency(taskId, dependsOnTaskId);
  if (added.wasNoop) {
    return {
      task,
      dependency: added.dependency,
      event: dbListTaskEvents(taskId, 1)[0] ?? {
        id: 0,
        taskId,
        type: "task.created",
        createdAt: task.createdAt,
      },
      readiness: getTaskDependencySurface(task).readiness,
      relatedEvents: [],
      wasNoop: true,
    };
  }
  const eventResult = dbAppendTaskEvent(
    taskId,
    "task.dependency.added",
    {
      actor: "task.dependencies",
      message: formatDependencyMutationMessage(taskId, dependsOnTaskId, "added"),
      relatedTaskId: dependsOnTaskId,
      progress: task.progress,
    },
    { touchTask: true },
  );
  const relatedEvents = await reconcileTaskReadinessTransition(taskId, beforeUnsatisfiedCount);
  return {
    task: eventResult.task,
    dependency: added.dependency,
    event: eventResult.event,
    readiness: getTaskDependencySurface(eventResult.task).readiness,
    relatedEvents,
    ...(added.wasNoop ? { wasNoop: true } : {}),
  };
}

export async function removeTaskDependency(
  taskId: string,
  dependsOnTaskId: string,
): Promise<{
  task: TaskRecord;
  dependency: TaskDependencyRecord | null;
  event: TaskEvent;
  readiness: TaskReadiness;
  relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }>;
  wasNoop?: boolean;
}> {
  const task = dbGetTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskDependencyEditable(task, "remove");
  const beforeUnsatisfiedCount = getTaskDependencySurface(task).readiness.unsatisfiedDependencyCount;
  const removed = dbRemoveTaskDependency(taskId, dependsOnTaskId);
  if (removed.wasNoop) {
    return {
      task,
      dependency: removed.dependency,
      event: dbListTaskEvents(taskId, 1)[0] ?? {
        id: 0,
        taskId,
        type: "task.created",
        createdAt: task.createdAt,
      },
      readiness: getTaskDependencySurface(task).readiness,
      relatedEvents: [],
      wasNoop: true,
    };
  }
  const eventResult = dbAppendTaskEvent(
    taskId,
    "task.dependency.removed",
    {
      actor: "task.dependencies",
      message: formatDependencyMutationMessage(taskId, dependsOnTaskId, "removed"),
      relatedTaskId: dependsOnTaskId,
      progress: task.progress,
    },
    { touchTask: true },
  );
  const relatedEvents = await reconcileTaskReadinessTransition(taskId, beforeUnsatisfiedCount);
  return {
    task: eventResult.task,
    dependency: removed.dependency,
    event: eventResult.event,
    readiness: getTaskDependencySurface(eventResult.task).readiness,
    relatedEvents,
    ...(removed.wasNoop ? { wasNoop: true } : {}),
  };
}

function buildChildStateRelatedEvents(
  task: TaskRecord,
  event: TaskEvent,
  deferDocument = false,
): Array<{ task: TaskRecord; event: TaskEvent }> {
  if (!task.parentTaskId || (task.status !== "blocked" && task.status !== "done" && task.status !== "failed")) {
    return [];
  }

  const parentTask = dbGetTask(task.parentTaskId);
  if (!parentTask) {
    return [];
  }

  const callback = dbAppendTaskEvent(
    parentTask.id,
    buildChildStateEventType(task),
    {
      actor: event.actor,
      agentId: task.assigneeAgentId ?? event.agentId,
      sessionName: task.assigneeSessionName ?? event.sessionName,
      message: buildChildStateCallbackMessage(task, event),
      progress: task.progress,
      relatedTaskId: task.id,
    },
    { touchTask: true },
  );
  if (deferDocument) return [callback];
  return [{ task: syncCallbackDocument(task, callback), event: callback.event }];
}

function syncCallbackDocument(task: TaskRecord, callback: RelatedTaskEvent) {
  const { task: callbackTask, profile } = ensureResolvedTaskProfile(callback.task, { persistMissingProfileId: true });
  const documentedParent = appendTaskDocumentSection(
    callbackTask,
    { ...buildChildStateDocSection(task, callback.event), eventId: callback.event.id },
    {
      profile,
      initializeSection: buildTaskMaterializedDocSection(callbackTask),
    },
  );
  return documentedParent;
}

function recordSatisfiedDependencies(task: TaskRecord, event: TaskEvent): RelatedTaskEvent[] {
  if (task.status !== "done" || typeof event.id !== "number") {
    return [];
  }

  const satisfiedDependencies = dbMarkTaskDependenciesSatisfiedByUpstream(task.id, event);
  const relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }> = [];
  const seen = new Set<string>();

  for (const dependency of satisfiedDependencies) {
    const dependentTask = dbGetTask(dependency.taskId);
    if (!dependentTask) {
      continue;
    }
    const beforeUnsatisfiedCount = getTaskDependencySurface(dependentTask).readiness.unsatisfiedDependencyCount + 1;
    const satisfiedEvent = dbAppendTaskEvent(
      dependentTask.id,
      "task.dependency.satisfied",
      {
        actor: event.actor ?? "task.dependencies",
        agentId: event.agentId,
        sessionName: event.sessionName,
        message: buildDependencySatisfiedMessage(dependentTask.id, task.id),
        relatedTaskId: task.id,
        progress: dependentTask.progress,
      },
      { touchTask: true },
    );
    relatedEvents.push(satisfiedEvent);

    if (seen.has(dependentTask.id)) {
      continue;
    }
    seen.add(dependentTask.id);
    const readinessEvents = recordTaskReadiness(dependentTask.id, beforeUnsatisfiedCount);
    relatedEvents.push(...readinessEvents);
  }

  return relatedEvents;
}

function assertLocalExecutor(taskId: string) {
  assertNoVmAttempt(taskId);
  if (dbHasCloudAttemptForTask(taskId)) {
    throw new Error("Remote start pending or active. Reconcile before local dispatch.");
  }
}

/** Called under the same writer lock that claims the remote attempt. No auto-resume here. */
export function requireRemoteTask(taskId: string, executor: "vm" | "cloud"): TaskRecord {
  const task = dbGetTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  assertTaskMutationAuthorized(task, "dispatch", { verb: "delegate" });
  assertTaskStartAllowed(task, "dispatch");
  const { readiness, launchPlan, dependencies, dependents } = getTaskDependencySurface(task);
  if (
    task.status !== "open" ||
    !readiness.canStart ||
    launchPlan ||
    dbGetActiveAssignment(taskId) ||
    dbListTaskDecisions(taskId).some((d) => d.status === "open")
  ) {
    throw new Error("Remote dispatch requires a ready task without a local assignment, plan or open decision");
  }
  const profile = resolveTaskProfileForTask(task);
  if (executor === "cloud") assertNoVmAttempt(taskId);
  else {
    if (
      profile.id !== "default" ||
      task.parentTaskId ||
      dbListChildTasks(taskId).length ||
      dependencies.length ||
      dependents.length ||
      task.worktree ||
      task.assigneeAgentId ||
      task.assigneeSessionName
    ) {
      throw new Error("VM pilot requires an independent default-profile task");
    }
    if (dbHasCloudAttemptForTask(taskId)) {
      throw new Error("Cloud dispatch already pending or active");
    }
  }
  return task;
}

export function dispatchTask(taskId: string, input: VmDispatch): Promise<VmReceipt>;
export function dispatchTask(
  taskId: string,
  input: DispatchTaskInput,
): Promise<{
  task: TaskRecord;
  assignment: TaskAssignment;
  event: TaskEvent;
  sessionName: string;
  primaryArtifact: TaskProfileArtifactRef | null;
  dispatchSummary: string;
}>;
export async function dispatchTask(taskId: string, input: DispatchTaskInput | VmDispatch) {
  if ("executor" in input) {
    if (input.executor !== "vm") throw new Error("Unknown task executor");
    return dispatchVmAttempt(
      input,
      () => requireRemoteTask(taskId, "vm"),
      (receipt) => {
        const failed = receipt.outcome === "failed";
        assertTaskMutationAuthorized(requireRemoteTask(taskId, "vm"), failed ? "fail" : "done", { verb: "finish" });
        const finish = failed ? dbFailTask : dbCompleteTask;
        finish(taskId, {
          actor: "vm-executor",
          message: `Public version check ${receipt.outcome} (run ${receipt.runId}, SHA-256 ${receipt.digest})`,
        });
      },
    );
  }
  return dispatchLocalTask(taskId, input);
}

export function dispatchLocalTask(taskId: string, input: DispatchTaskInput, guard?: () => void) {
  const plan = prepareLocalTask(taskId, input);
  const admitted = getDb()
    .transaction(() => {
      guard?.();
      return admitLocalTask(taskId, input, plan);
    })
    .immediate();
  return publishLocalTask(admitted, guard);
}

function assertLocalReadiness(task: TaskRecord) {
  if (task.status !== "open") return;
  const waiting = dbListTaskDependencies(task.id).filter((d) => typeof d.satisfiedAt !== "number").length;
  if (waiting)
    throw new Error(
      `Task ${task.id} is waiting on ${waiting} dependencies. Arm a launch plan instead of dispatching it early.`,
    );
}

// No worker exists yet. Workspace I/O, document checks and dispatch/resume
// template validation must not hold the router writer.
function prepareLocalTask(taskId: string, input: DispatchTaskInput) {
  assertLocalExecutor(taskId);
  const task = dbGetTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (dbListTaskDecisions(taskId).some((d) => d.status === "open"))
    throw new Error("Cannot dispatch a task with an open decision");
  assertLocalReadiness(task);
  const resolvedInput = resolveDispatchTaskReportTarget(input);
  const assignment = dbGetActiveAssignment(taskId);
  const launch = dbGetTaskLaunchPlan(taskId);
  const sessionKey = resolveSession(input.sessionName)?.sessionKey;
  const prepared = prepareTaskDispatchContext(task, resolvedInput, "dispatch");
  if (prepared.task.status !== task.status || prepared.task.updatedAt !== task.updatedAt)
    throw new Error("Task changed during dispatch preparation");
  // Dispatch auto-resumes a blocked task before writing its event.
  const projected: TaskRecord =
    prepared.task.status === "blocked"
      ? { ...prepared.task, status: "in_progress", blockerReason: undefined }
      : prepared.task;
  const { agentId, sessionName, sessionCwd, profile, worktree, taskDocPath, primaryArtifact } = prepared;
  const eventMessage = buildTaskDispatchEventMessageForProfile(
    projected,
    { ...resolvedInput, agentId, sessionName, ...(worktree ? { worktree } : {}) },
    { effectiveCwd: sessionCwd, ...(worktree ? { worktree } : {}), taskDocPath, taskProfile: profile, primaryArtifact },
  );
  return { resolvedInput, prepared, assignment, launch, sessionKey, eventMessage };
}

function admitLocalTask(taskId: string, input: DispatchTaskInput, plan: ReturnType<typeof prepareLocalTask>) {
  assertLocalExecutor(taskId);
  const { resolvedInput, prepared } = plan;
  const current = dbGetTask(taskId);
  if (
    !current ||
    !isDeepStrictEqual(current, prepared.task) ||
    !isDeepStrictEqual(dbGetActiveAssignment(taskId), plan.assignment) ||
    !isDeepStrictEqual(dbGetTaskLaunchPlan(taskId), plan.launch) ||
    resolveDispatchTaskReportTarget(input).reportToSessionName !== resolvedInput.reportToSessionName
  )
    throw new Error("Task changed during dispatch preparation");
  assertTaskStartAllowed(current, "dispatch");
  if (dbListTaskDecisions(taskId).some((d) => d.status === "open"))
    throw new Error("Cannot dispatch a task with an open decision");
  assertLocalReadiness(current);
  assertTaskTargetAuthorized({
    agentId: resolvedInput.agentId,
    workerSessionName: resolvedInput.sessionName,
    reportToSessionName: resolvedInput.reportToSessionName,
  });
  assertTaskSessionThreadIdentity(resolvedInput.sessionName);
  const agent = requireTaskRuntimeAgent(resolvedInput.agentId);
  const existing = assertTaskSessionOwnership(resolvedInput.sessionName, agent.id);
  if (
    agent.id !== prepared.agentId ||
    agent.cwd !== prepared.sessionCwd ||
    existing?.sessionKey !== plan.sessionKey ||
    (existing?.name ?? resolvedInput.sessionName) !== prepared.sessionName
  )
    throw new Error("Worker identity changed during dispatch preparation");
  const session = getOrCreateSession(
    taskDispatchSessionKey(current, agent.id, resolvedInput.sessionName, existing?.sessionKey),
    agent.id,
    agent.cwd,
    { name: prepared.sessionName },
  );
  if ((session.name ?? prepared.sessionName) !== prepared.sessionName) throw new Error("Worker session name changed");
  applyTaskSessionTtlForAgent(session, agent.id, { source: "task.dispatch_context" });
  const resumeResult = dbAutoResumeBlockedTask(taskId, "dispatch", {
    actor: input.assignedBy,
    agentId: input.assignedByAgentId,
    sessionName: input.assignedBySessionName,
  });
  const bootstrappedTask = resumeResult.resumed ? resumeResult.task : prepared.task;
  const { profile, agentId, sessionName, sessionCwd, worktree, primaryArtifact } = prepared;
  // Observed tasks use the checkpoint only as a silence window, so it defaults
  // far above the old worker-nudge cadence unless the caller set one.
  // A task created before it was observed carries the old 5 min default.
  const defaultInterval =
    taskProfileUsesObserver(profile) &&
    resolveTaskCheckpointIntervalMs(bootstrappedTask.checkpointIntervalMs) === DEFAULT_TASK_CHECKPOINT_INTERVAL_MS
      ? DEFAULT_TASK_OBSERVER_STALL_INTERVAL_MS
      : bootstrappedTask.checkpointIntervalMs;
  const observerStallIntervalMs = resolvedInput.checkpointIntervalMs === undefined ? defaultInterval : undefined;

  const { task, assignment, event } = dbDispatchTask(
    taskId,
    {
      ...resolvedInput,
      ...(observerStallIntervalMs ? { checkpointIntervalMs: observerStallIntervalMs } : {}),
      agentId,
      sessionName,
      ...(worktree ? { worktree } : {}),
    },
    {
      eventMessage: plan.eventMessage,
    },
  );
  if (plan.launch) {
    const expected = launchInput(plan.launch);
    const settings = (value: DispatchTaskInput) => [
      value.agentId,
      value.sessionName,
      value.worktree,
      value.runtimeOverride,
      resolveTaskCheckpointIntervalMs(value.checkpointIntervalMs),
      value.reportToSessionName ? resolveSession(value.reportToSessionName)?.sessionKey : undefined,
      resolveTaskReportEvents(value.reportEvents).sort(),
    ];
    const effective = {
      ...expected,
      worktree: expected.worktree ?? bootstrappedTask.worktree,
      checkpointIntervalMs: expected.checkpointIntervalMs ?? defaultInterval,
      reportToSessionName: expected.reportToSessionName ?? bootstrappedTask.reportToSessionName,
      reportEvents: expected.reportEvents ?? bootstrappedTask.reportEvents,
    };
    if (
      (!effective.reportToSessionName || resolveSession(effective.reportToSessionName)) &&
      (!assignment.reportToSessionName || resolveSession(assignment.reportToSessionName)) &&
      isDeepStrictEqual(settings(effective), settings(assignment))
    ) {
      getDb()
        .query(`INSERT INTO task_launch_dispatch_receipts(task_id,plan_json,assignment_id,event_id)
        VALUES (?,?,?,?)`)
        .run(taskId, JSON.stringify(plan.launch), assignment.id, event.id);
    }
  }
  return {
    task,
    assignment,
    event,
    resumeResult,
    agentId,
    sessionName,
    sessionCwd,
    worktree,
    primaryArtifact,
  };
}

async function publishLocalTask(
  {
    task,
    assignment,
    event,
    resumeResult,
    agentId,
    sessionName,
    sessionCwd,
    worktree,
    primaryArtifact,
  }: ReturnType<typeof admitLocalTask>,
  guard?: () => void,
) {
  const taskProfile = resolveTaskProfileForTask(task);
  const documentedTask = taskProfileRequiresTaskDocument(taskProfile)
    ? ensureRequiredTaskDocument(task, {
        profile: taskProfile,
        initializeSection: buildTaskMaterializedDocSection(task),
      })
    : ensureTaskWorkspaceBootstrap(task, taskProfile);
  const documentedTaskDocPath = resolveTaskDocumentPathForProfile(documentedTask, taskProfile);

  // The observer is a real, stored rule matching this worker session; it is
  // created here, at dispatch, and never synthesized by the observation plane.
  if (taskProfileUsesObserver(taskProfile)) {
    const observerAgent = getAgent(agentId);
    if (observerAgent) {
      ensureTaskObserverRuleForDispatch({ task: documentedTask, sessionName, agent: observerAgent });
      const workerSession = getSessionByName(sessionName);
      if (workerSession) {
        try {
          reconcileObserverBindingsForSession({
            sessionName,
            session: workerSession,
            agent: observerAgent,
            mode: "refresh-profile",
          });
        } catch (error) {
          log.warn("Failed to attach the task observer binding", { taskId: task.id, sessionName, error });
        }
      }
    }
  }

  const prompt = buildTaskDispatchPrompt(documentedTask, agentId, sessionName, {
    sessionCwd,
    worktree,
    taskDocPath: documentedTaskDocPath,
    taskProfile,
    primaryArtifact,
  });
  syncWorkflowNodeRunForTask(documentedTask.id);
  await publishTaskDispatch(documentedTask, assignment, prompt, guard);
  // Emit the resume only after the dispatch is recorded and published, so a
  // failed event publish cannot leave a resumed task with no dispatch.
  if (resumeResult.resumed) {
    await emitTaskEvent(resumeResult.task, resumeResult.event);
  }

  return {
    task: documentedTask,
    assignment,
    event,
    sessionName,
    primaryArtifact,
    dispatchSummary: buildTaskDispatchSummaryForProfile(documentedTask, {
      effectiveCwd: sessionCwd,
      ...(worktree ? { worktree } : {}),
      taskDocPath: documentedTaskDocPath,
      taskProfile,
      primaryArtifact,
      agentId,
      sessionName,
    }),
  };
}

export async function recoverActiveTasksAfterRestart(): Promise<TaskRecoveryResult> {
  const recoveredTaskIds: string[] = [];
  const skipped: Array<{ taskId: string; reason: string; code?: string }> = [];
  const seen = new Set<string>();
  const now = Date.now();

  for (const status of TASK_RECOVERY_STATUSES) {
    const tasks = listTasks({ status });
    for (const task of tasks) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);

      const assignment = dbGetActiveAssignment(task.id);
      if (!assignment) {
        skipped.push({ taskId: task.id, reason: "no_active_assignment" });
        continue;
      }
      if (assignment.executionStatus && assignment.executionStatus !== "pending") {
        skipped.push({ taskId: task.id, reason: "assignment_already_admitted_or_uncertain" });
        continue;
      }
      if (!isTaskRecoveryFresh(task, assignment, now)) {
        skipped.push({ taskId: task.id, reason: "stale_active_task" });
        continue;
      }

      try {
        const { task: profiledTask, profile } = ensureResolvedTaskProfile(task, { persistMissingProfileId: true });
        const documentedTask = taskProfileRequiresTaskDocument(profile)
          ? ensureRequiredTaskDocument(profiledTask, {
              profile,
              initializeSection: buildTaskMaterializedDocSection(profiledTask),
            })
          : ensureTaskWorkspaceBootstrap(profiledTask, profile);
        const { sessionName, sessionCwd, worktree } = resolveTaskSessionContext(
          documentedTask,
          profile,
          assignment.agentId,
          assignment.sessionName,
          assignment.worktree ?? documentedTask.worktree,
        );
        const { taskDocPath, primaryArtifact } = validateTaskProfileRuntimeOrThrow(documentedTask, profile, {
          stage: "task.resume",
          effectiveCwd: sessionCwd,
          ...(worktree ? { worktree } : {}),
          agentId: assignment.agentId,
          sessionName,
          validateResume: true,
        });
        const prompt = buildTaskResumePrompt(documentedTask, assignment.agentId, sessionName, {
          sessionCwd,
          ...(worktree ? { worktree } : {}),
          ...(taskDocPath !== null ? { taskDocPath } : {}),
          taskProfile: profile,
          primaryArtifact,
        });
        if (await publishTaskDispatch(documentedTask, assignment, prompt)) {
          recoveredTaskIds.push(documentedTask.id);
        } else {
          skipped.push({ taskId: task.id, reason: "assignment_already_admitted_or_uncertain" });
        }
      } catch (error) {
        skipped.push({
          taskId: task.id,
          reason: error instanceof Error ? error.message : String(error),
          ...(error instanceof CliExpectedError ? { code: error.code } : {}),
        });
      }
    }
  }

  const openTasks = listTasks({ status: "open", archiveMode: "exclude" });
  for (const task of openTasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);

    const dependencySurface = getTaskDependencySurface(task);
    if (dependencySurface.readiness.state !== "ready" || !dependencySurface.launchPlan) {
      continue;
    }

    try {
      const dispatched = await dispatchTask(task.id, {
        agentId: dependencySurface.launchPlan.agentId,
        sessionName: dependencySurface.launchPlan.sessionName,
        assignedBy: dependencySurface.launchPlan.assignedBy ?? "task.launch-plan",
        ...(dependencySurface.launchPlan.assignedByAgentId
          ? { assignedByAgentId: dependencySurface.launchPlan.assignedByAgentId }
          : {}),
        ...(dependencySurface.launchPlan.assignedBySessionName
          ? { assignedBySessionName: dependencySurface.launchPlan.assignedBySessionName }
          : {}),
        ...(dependencySurface.launchPlan.worktree ? { worktree: dependencySurface.launchPlan.worktree } : {}),
        ...(typeof dependencySurface.launchPlan.checkpointIntervalMs === "number"
          ? { checkpointIntervalMs: dependencySurface.launchPlan.checkpointIntervalMs }
          : {}),
        ...(dependencySurface.launchPlan.reportToSessionName
          ? { reportToSessionName: dependencySurface.launchPlan.reportToSessionName }
          : {}),
        ...(dependencySurface.launchPlan.reportEvents
          ? { reportEvents: dependencySurface.launchPlan.reportEvents }
          : {}),
        ...(dependencySurface.launchPlan.runtimeOverride
          ? { runtimeOverride: dependencySurface.launchPlan.runtimeOverride }
          : {}),
      });
      await emitTaskEvent(dispatched.task, dispatched.event);
      recoveredTaskIds.push(dispatched.task.id);
    } catch (error) {
      skipped.push({
        taskId: task.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { recoveredTaskIds, skipped };
}

/**
 * The assignment's session speaks for the task only while it runs as the assigned agent. A session
 * recreated under another agent with the same name must not report progress or finish the task.
 */
function assertTaskActorMatchesAssignment(
  taskId: string,
  input: { agentId?: string; sessionName?: string },
  action: string,
): void {
  if (!input.agentId || !input.sessionName) return;
  const assignment = dbGetActiveAssignment(taskId);
  if (!assignment || assignment.sessionName !== input.sessionName || assignment.agentId === input.agentId) return;
  throw new Error(
    `Cannot ${action} task ${taskId} from session ${input.sessionName}: it runs as agent ${input.agentId}, ` +
      `but the task is assigned to ${assignment.agentId}. Re-dispatch the task to its assignee.`,
  );
}

export function reportTaskProgress(taskId: string, input: TaskProgressInput): { task: TaskRecord; event: TaskEvent } {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "report", { verb: "report progress on" });
  assertTaskActorMatchesAssignment(taskId, input, "report progress on");
  ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  return dbReportTaskProgress(taskId, {
    ...input,
    message: requireTaskProgressMessage(
      input.message,
      "Task progress requires a descriptive message. Update TASK.md frontmatter.progress_note or provide --message.",
    ),
  });
}

/** Persist the observer checklist written by `tasks report --checklist`. */
export function saveTaskObserverChecklist(
  taskId: string,
  checklist: TaskObserverChecklistItem[],
): ReturnType<typeof dbSaveTaskObserverChecklist> {
  if (!dbGetTask(taskId)) {
    throw new Error(`Task not found: ${taskId}`);
  }
  return dbSaveTaskObserverChecklist(taskId, checklist);
}

export function getTaskObserverChecklist(taskId: string): TaskObserverChecklistItem[] {
  return dbGetTaskObserverState(taskId)?.checklist ?? [];
}

export function archiveTask(
  taskId: string,
  input: TaskArchiveInput,
): {
  task: TaskRecord;
  event: TaskEvent;
  wasNoop?: boolean;
} {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "archive", { verb: "archive" });
  const { profile } = ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  const result = dbArchiveTask(taskId, input);
  const documentedTask = result.wasNoop
    ? result.task
    : syncRequiredTaskDocumentAfterRuntimeEvent(result.task, profile, result.event);
  if (!result.wasNoop) disableTaskObserverRule(taskId);
  return { ...result, task: documentedTask };
}

export function unarchiveTask(
  taskId: string,
  input: TaskUnarchiveInput,
): {
  task: TaskRecord;
  event: TaskEvent;
  wasNoop?: boolean;
} {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "unarchive", { verb: "unarchive" });
  const { profile } = ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  const result = dbUnarchiveTask(taskId, input);
  const documentedTask = result.wasNoop
    ? result.task
    : syncRequiredTaskDocumentAfterRuntimeEvent(result.task, profile, result.event);
  return { ...result, task: documentedTask };
}

export function updateTask(
  taskId: string,
  input: TaskUpdateInput,
): {
  task: TaskRecord;
  event: TaskEvent;
  wasNoop?: boolean;
} {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const { profile } = ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  const result = dbUpdateTask(taskId, input);
  const documentedTask = result.wasNoop
    ? result.task
    : syncRequiredTaskDocumentAfterRuntimeEvent(result.task, profile, result.event);
  syncWorkflowNodeRunForTask(taskId);
  return { ...result, task: documentedTask };
}

export async function commentTask(
  taskId: string,
  input: TaskCommentInput,
): Promise<{
  task: TaskRecord;
  comment: TaskComment;
  event: TaskEvent;
  steeredSessionName?: string;
  steerSkippedReason?: string;
}> {
  const task = dbGetTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(task, "comment", { verb: "comment on" });

  const { task: profiledTask, profile: taskProfile } = ensureResolvedTaskProfile(task, {
    persistMissingProfileId: true,
  });
  const documentedTask = ensureTaskWorkspaceBootstrap(profiledTask, taskProfile);
  assertTaskDocumentInvariant(documentedTask, taskProfile, "task.comment");
  const steerTarget = shouldSteerTaskComment(documentedTask) ? resolveTaskAssigneeSession(documentedTask) : null;
  const comment = dbAddTaskComment(taskId, input);
  const eventResult = dbAppendTaskEvent(
    taskId,
    "task.comment",
    {
      actor: input.author,
      agentId: input.authorAgentId,
      sessionName: input.authorSessionName,
      message: buildTaskCommentEventMessage(comment),
      progress: documentedTask.progress,
    },
    { touchTask: true },
  );
  const updatedTask = appendTaskDocumentSection(eventResult.task, buildTaskCommentDocSection(comment), {
    profile: taskProfile,
    initializeSection: buildTaskMaterializedDocSection(eventResult.task),
  });

  // A blocked task stays blocked when the comment cannot reach its assignee.
  const resumeResult = !steerTarget?.ok
    ? { task: updatedTask, resumed: false as const }
    : dbAutoResumeBlockedTask(taskId, "comment_steer", {
        actor: input.author,
        agentId: input.authorAgentId,
        sessionName: input.authorSessionName,
      });
  const taskAfterResume = resumeResult.resumed ? resumeResult.task : updatedTask;

  let steeredSessionName: string | undefined;
  if (steerTarget?.ok && shouldSteerTaskComment(taskAfterResume)) {
    await publishTaskAssigneePrompt(taskAfterResume, steerTarget, {
      prompt: buildTaskCommentSteerPrompt(taskAfterResume, comment),
      deliveryBarrier: "after_response",
      // The steer belongs to this task: it runs in the task's binding.
      taskBarrierTaskId: taskAfterResume.id,
    });
    steeredSessionName = steerTarget.sessionName;
  } else if (steerTarget && !steerTarget.ok) {
    log.warn("Task comment not steered to the assignee", { taskId, reason: steerTarget.reason });
  }
  // Emit the resume after the prompt, so a failed event publish cannot leave a
  // resumed task with no prompt.
  if (resumeResult.resumed) {
    await emitTaskEvent(resumeResult.task, resumeResult.event);
  }

  return {
    task: taskAfterResume,
    comment,
    event: eventResult.event,
    ...(steeredSessionName ? { steeredSessionName } : {}),
    ...(steerTarget && !steerTarget.ok ? { steerSkippedReason: steerTarget.reason } : {}),
  };
}

/**
 * Ask (or re-ask) a task decision. A decision is task metadata, never a task
 * status: it records who owns the answer and whether the task is parked on it.
 */
export function decideTask(
  taskId: string,
  input: TaskDecisionInput,
): { task: TaskRecord; decision: TaskDecision; event: TaskEvent; created: boolean } {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "decide", { verb: "open a decision on" });
  const result = dbDecideTask(taskId, input);
  return {
    task: dbGetTask(taskId) ?? existingTask,
    decision: result.decision,
    event: result.event,
    created: result.created,
  };
}

/**
 * Close a decision by answering it. Only whoever is not the assignee that holds
 * the work may answer: a worker cannot answer its own pending question.
 */
export function answerTaskDecision(
  taskId: string,
  input: TaskDecisionAnswerInput,
): { task: TaskRecord; decision: TaskDecision; event: TaskEvent } {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const openDecision = dbListTaskDecisions(taskId).find(
    (decision) => decision.status === "open" && decision.key === input.key,
  );
  assertTaskMutationAuthorized(existingTask, "answer", {
    verb: "answer a decision on",
    extraAgentIds: openDecision?.ownerType === "agent" ? [openDecision.ownerId] : [],
  });
  const assignment = dbGetActiveAssignment(taskId);
  if (assignment && input.sessionName && assignment.sessionName === input.sessionName) {
    throw new DecisionError(
      "DECISION_SELF_ANSWER",
      `Cannot answer decision "${input.key}" on task ${taskId} from its own work session ${assignment.sessionName}. ` +
        `The pending decision is waiting on someone else.`,
      { suggestedAction: "Answer it from the requesting session, a human turn, or another agent session." },
    );
  }

  const result = dbAnswerTaskDecision(taskId, input);
  return { task: dbGetTask(taskId) ?? existingTask, ...result };
}

/**
 * Deterministic, side-effect-free attention fold over open decisions. It reads
 * decisions only and never detects stalls or blocked tasks.
 */
export function listTaskDecisionAttention(
  options: TaskDecisionAttentionOptions = {},
  now?: number,
): TaskDecisionAttentionReport {
  const rows = dbListOpenTaskDecisions(options);
  return foldTaskDecisionAttention(rows, { filters: options, ...(typeof now === "number" ? { now } : {}) });
}

export function blockTask(
  taskId: string,
  input: TaskTerminalInput,
): {
  task: TaskRecord;
  event: TaskEvent;
  relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }>;
  wasNoop?: boolean;
} {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "block", { verb: "block" });
  const { profile } = ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  const result = dbBlockTask(taskId, input);
  const documentedTask = result.wasNoop
    ? result.task
    : syncRequiredTaskDocumentAfterRuntimeEvent(result.task, profile, result.event);
  syncWorkflowNodeRunForTask(taskId);
  return {
    ...result,
    task: documentedTask,
    relatedEvents: result.wasNoop ? [] : buildChildStateRelatedEvents(result.task, result.event),
  };
}

export function syncJournaledDocument(source: TaskRecord, task: TaskRecord, event: TaskEvent) {
  if (task.id !== source.id) {
    if (event.relatedTaskId !== source.id || !event.type.startsWith("task.child."))
      throw new Error("Unexpected parent callback");
    syncCallbackDocument(source, { task, event });
    return;
  }
  syncRequiredTaskDocumentAfterRuntimeEvent(task, resolveTaskProfileForTask(task), event);
}

type TerminalJournal = {
  guard: () => void;
  record: (task: TaskRecord, event: TaskEvent, wasNoop: boolean, related: RelatedTaskEvent[]) => void;
};

/** The transition and the durable event reference commit or roll back together.
 * Document and network work stays outside this writer transaction. */
function commitTerminal(
  transition: typeof dbFailTask,
  taskId: string,
  input: TaskTerminalInput,
  journal?: TerminalJournal,
) {
  if (!journal) return transition(taskId, input);
  // Schema caches must never outlive DDL rolled back with the journal.
  ensureObservationSchema();
  dbGetTaskWorkflowSurface(taskId);
  return getDb()
    .transaction(() => {
      const result = transition(taskId, input, journal.guard);
      const related: RelatedTaskEvent[] = [];
      if (!result.wasNoop) {
        disableTaskObserverRule(taskId);
        syncWorkflowNodeRunForTask(taskId);
        related.push(
          ...recordSatisfiedDependencies(result.task, result.event),
          ...buildChildStateRelatedEvents(result.task, result.event, true),
        );
      }
      journal.record(result.task, result.event, !!result.wasNoop, related);
      return result;
    })
    .immediate();
}

export function failTask(
  taskId: string,
  input: TaskTerminalInput,
  journal?: TerminalJournal,
): {
  task: TaskRecord;
  event: TaskEvent;
  relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }>;
  wasNoop?: boolean;
} {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "fail", { verb: "fail" });
  const { profile } = ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  const result = commitTerminal(dbFailTask, taskId, input, journal);
  if (journal) return { ...result, relatedEvents: [] };
  const documentedTask = result.wasNoop
    ? result.task
    : syncRequiredTaskDocumentAfterRuntimeEvent(result.task, profile, result.event);
  if (!result.wasNoop) disableTaskObserverRule(taskId);
  syncWorkflowNodeRunForTask(taskId);
  return {
    ...result,
    task: documentedTask,
    relatedEvents: result.wasNoop ? [] : buildChildStateRelatedEvents(result.task, result.event),
  };
}

export async function completeTask(
  taskId: string,
  input: TaskTerminalInput,
  journal?: TerminalJournal,
): Promise<{
  task: TaskRecord;
  event: TaskEvent;
  relatedEvents: Array<{ task: TaskRecord; event: TaskEvent }>;
  wasNoop?: boolean;
}> {
  const existingTask = dbGetTask(taskId);
  if (!existingTask) {
    throw new Error(`Task not found: ${taskId}`);
  }
  assertTaskMutationAuthorized(existingTask, "done", { verb: "complete" });
  assertTaskActorMatchesAssignment(taskId, input, "complete");
  const { profile } = ensureResolvedTaskProfile(existingTask, { persistMissingProfileId: true });
  const result = commitTerminal(dbCompleteTask, taskId, input, journal);
  if (journal) return { ...result, relatedEvents: [] };
  const documentedTask = result.wasNoop
    ? result.task
    : syncRequiredTaskDocumentAfterRuntimeEvent(result.task, profile, result.event);
  if (!result.wasNoop) disableTaskObserverRule(taskId);
  syncWorkflowNodeRunForTask(taskId);
  const dependencyRelatedEvents = result.wasNoop
    ? []
    : await dispatchReadyTasks(recordSatisfiedDependencies(result.task, result.event));
  return {
    ...result,
    task: documentedTask,
    relatedEvents: result.wasNoop
      ? []
      : [...buildChildStateRelatedEvents(result.task, result.event), ...dependencyRelatedEvents],
  };
}
