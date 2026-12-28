"use client";

import { ArrowLeft, Check, Download, FileInput, FileText, MessageCircleQuestion, RotateCcw, Send, ShieldQuestion, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { useWorkspace } from "@/features/shell/workspace";
import type { CloudApproval, CloudQuestion, CloudRun, CloudRunEvent } from "@/server/console/cloud-agents/types";
import { Badge, StatusDot, type Tone } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyValue } from "@/ui/copy";
import { Field, FormMessage, Input, Textarea } from "@/ui/form";
import { PageHeader, Panel, Section } from "@/ui/layout";
import { Dialog } from "@/ui/overlay";
import { ErrorState, Notice, Skeleton } from "@/ui/states";
import { formatDate, RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";

import {
  cloudErrorText,
  outputHref,
  useAnswerCloudQuestion,
  useCloudAgents,
  useCloudRun,
  useCloudRunEvents,
  useDecideCloudApproval,
  useSendCloudRunMessage,
  useStopCloudRun,
} from "./api";
import { CloudProjectGate, type CloudScope } from "./cloud-frame";
import {
  approvalStatus,
  ASK_TTL_MS,
  canFollowUp,
  continueUntil,
  deliveryText,
  eventLine,
  formatBytes,
  formatSeconds,
  formatTokens,
  formatUsd,
  isActiveRun,
  outcomeResult,
  questionStatus,
  runCost,
  runDuration,
  runPhase,
  runStatus,
  triggerLabel,
  type RunPhase,
} from "./format";
import { parseAnswer } from "./forms";
import { RunDialog } from "./run-dialog";
import { RUN_INPUTS_DIR } from "./run-files";

export function CloudRunScreen({ projectId, runId }: { projectId: string; runId: string }) {
  return <CloudProjectGate projectRef={projectId}>{(scope) => <RunDetail runId={runId} scope={scope} />}</CloudProjectGate>;
}

function RunDetail({ runId, scope }: { runId: string; scope: CloudScope }) {
  const { organization } = useWorkspace();
  const query = useCloudRun(runId);
  const run = query.data;
  const back = (
    <Button className="-ml-2.5 mb-3" href={`/p/${scope.project.id}/cloud/runs`} icon={ArrowLeft} size="sm" variant="ghost">
      All runs
    </Button>
  );

  if (query.isPending) {
    return (
      <>
        {back}
        <div aria-busy aria-label="Loading" className="space-y-4" role="status">
          <Skeleton className="h-8 w-1/2" />
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-48 w-full" />
        </div>
      </>
    );
  }
  if (query.isError || !run) {
    return (
      <>
        {back}
        <ErrorState error={query.error} onRetry={() => void query.refetch()} role={organization.roleLabel} title="This run couldn't load" />
      </>
    );
  }
  return (
    <>
      {back}
      <RunView canManageKey={scope.availability.canManageKey} canWrite={scope.availability.canWrite} run={run} viewerId={scope.viewerId} />
    </>
  );
}

function RunView({ canManageKey, canWrite, run, viewerId }: { canManageKey: boolean; canWrite: boolean; run: CloudRun; viewerId: string }) {
  const [stopOpen, setStopOpen] = useState(false);
  const [againOpen, setAgainOpen] = useState(false);
  const status = runStatus(run.status);
  const active = isActiveRun(run);
  const events = useCloudRunEvents(run.id, active);
  const agents = useCloudAgents(run.projectId);
  const agent = agents.data?.find((item) => item.id === run.agentId && item.status === "ready" && !item.cap.pausedAt) ?? null;
  const pending = run.approvals.filter((approval) => approval.status === "pending");
  const decided = run.approvals.filter((approval) => approval.status !== "pending");
  const questions = run.questions ?? [];
  const openQuestions = questions.filter((question) => question.status === "pending");
  const closedQuestions = questions.filter((question) => question.status !== "pending");
  const isActor = run.actor.id === viewerId;
  // Approvals and answers are the run's actor's, or an owner's or admin's.
  const canDecide = canWrite && (isActor || canManageKey);
  // Follow-ups too; an owner or admin who is not the actor takes the run over by sending.
  const canMessage = canDecide;
  const phase = runPhase(run);

  return (
    <>
      <PageHeader
        actions={
          <>
            {canWrite && agent && !active ? (
              <Button icon={RotateCcw} onClick={() => setAgainOpen(true)} variant="secondary">
                Run again
              </Button>
            ) : null}
            {canWrite && active ? (
              <Button icon={Square} onClick={() => setStopOpen(true)} variant="danger">
                Stop run
              </Button>
            ) : null}
          </>
        }
        className="mb-4"
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="min-w-0 break-words">{run.agentName}</span>
            <Badge dot={active} tone={status.tone}>
              {status.label}
            </Badge>
          </span>
        }
      >
        <p className="text-[13px] text-ink-3">
          {triggerLabel(run.trigger)} · acts as {isActor ? "you" : run.actor.name} · started <RelativeTime value={run.startedAt} />
        </p>
      </PageHeader>

      <StatusAnnouncer label={status.label} />
      <PhaseLine actorName={run.actor.name} canDecide={canDecide} canMessage={canMessage} phase={phase} run={run} />
      <RunNotices run={run} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-6">
          {openQuestions.length ? (
            <Section
              description={canDecide ? "It waits for your answer, then goes on with it." : `It waits for ${run.actor.name}, or an owner or admin, to answer.`}
              title={openQuestions.length === 1 ? "The agent asks" : `The agent asks ${openQuestions.length} questions`}
            >
              {openQuestions.map((question) => (
                <QuestionCard canAnswer={canDecide} key={question.id} question={question} runId={run.id} />
              ))}
            </Section>
          ) : null}

          {pending.length ? (
            <Section
              description={
                canDecide
                  ? "The agent stopped to ask before it changes something through Ravi's tools. It goes on once you decide."
                  : `The agent waits for ${run.actor.name}, or an owner or admin, to decide.`
              }
              title={pending.length === 1 ? "Waiting for approval" : `${pending.length} changes wait for approval`}
            >
              {pending.map((approval) => (
                <ApprovalCard approval={approval} canDecide={canDecide} key={approval.id} runId={run.id} />
              ))}
            </Section>
          ) : null}

          <Section title="Task">
            <Panel padded>
              <p className="text-sm whitespace-pre-wrap break-words text-ink">{run.prompt}</p>
            </Panel>
          </Section>

          {run.result ? (
            <Section title={active ? "Latest answer" : "Result"}>
              <Panel padded>
                <p className="text-sm whitespace-pre-wrap break-words text-ink">{run.result}</p>
              </Panel>
            </Section>
          ) : null}

          <Section description={active ? "Updates on its own while the run works." : undefined} title="Activity">
            <Timeline
              active={active}
              actorName={run.actor.name}
              error={events.isError ? events.error : null}
              events={events.data?.events}
              onRetry={() => void events.refetch()}
            />
          </Section>

          {canMessage && canFollowUp(run) && phase !== "ended" ? (
            <FollowUp events={events.data?.events ?? []} run={run} takesOver={!isActor} />
          ) : null}

          {decided.length || closedQuestions.length ? <History decided={decided} questions={closedQuestions} /> : null}
        </div>

        <aside aria-label="Run details" className="space-y-6">
          <DeliveryFacts run={run} />
          <CostFacts run={run} />
          <Panel className="px-4">
            <dl className="divide-y divide-line text-sm">
              <Fact label="Working time">{formatSeconds(run.runningSeconds)}</Fact>
              <Fact label="Duration">{runDuration(run) ?? "Unknown"}</Fact>
              <Fact label="Tokens">
                {formatTokens(run.tokens.input)} in · {formatTokens(run.tokens.output)} out
              </Fact>
              <Fact label="Started">{formatDate(run.startedAt, true)}</Fact>
              <Fact label="Run">
                <CopyValue display={`${run.id.slice(0, 8)}…`} value={run.id} />
              </Fact>
            </dl>
          </Panel>
          {run.outcome ? <OutcomeFacts outcome={run.outcome} /> : null}
          {run.files?.length ? <Inputs run={run} /> : null}
          <Outputs run={run} />
        </aside>
      </div>

      <StopDialog onClose={() => setStopOpen(false)} open={stopOpen} run={run} />
      {againOpen && agent ? <RunDialog agent={agent} initialPrompt={run.prompt} onClose={() => setAgainOpen(false)} projectId={run.projectId} /> : null}
    </>
  );
}

const PHASE: Record<RunPhase, { title: string; tone: Tone }> = {
  queued: { title: "Queued", tone: "info" },
  busy: { title: "Busy", tone: "info" },
  approval: { title: "Waiting for approval", tone: "warn" },
  question: { title: "Waiting for an answer", tone: "warn" },
  can_continue: { title: "Can continue", tone: "ok" },
  ended: { title: "Ended", tone: "neutral" },
};

/** One line under the title: what the run is doing and what a person can do about it. */
function PhaseLine({
  actorName,
  canDecide,
  canMessage,
  phase,
  run,
}: {
  actorName: string;
  canDecide: boolean;
  canMessage: boolean;
  phase: RunPhase;
  run: CloudRun;
}) {
  const until = continueUntil(run);
  const detail = (() => {
    switch (phase) {
      case "queued":
        return "Ravi is preparing the session. The agent starts in a moment.";
      case "busy":
        return canMessage ? "The agent is working. A message you send now waits until it finishes its current step." : "The agent is working.";
      case "approval":
        return canDecide ? "Approve or deny below to let it go on." : `It waits for ${actorName}, or an owner or admin, to decide.`;
      case "question":
        return canDecide ? "Answer below; it goes on with your answer." : `It waits for ${actorName}, or an owner or admin, to answer.`;
      case "can_continue":
        return until
          ? `It finished its turn. ${canMessage ? "You can" : "Its person can"} send a follow-up until ${formatDate(until, true)}.`
          : "It finished its turn and takes follow-ups.";
      default:
        return run.status === "completed" ? "It finished and no longer takes follow-ups. Start a new run to go on." : "It no longer takes follow-ups.";
    }
  })();
  const { title, tone } = PHASE[phase];
  return (
    <p className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <StatusDot tone={tone} />
      <span className="font-medium text-ink">{title}</span>
      <span className="text-ink-2">{detail}</span>
    </p>
  );
}

function RunNotices({ run }: { run: CloudRun }) {
  const active = isActiveRun(run);
  return (
    <div aria-live="polite">
      {run.error && run.status === "failed" ? (
        <Notice className="mb-4" title="The run failed" tone="err">
          {run.error.message || run.error.code}
        </Notice>
      ) : run.error && active ? (
        <Notice className="mb-4" title="The latest update didn't arrive" tone="warn">
          {run.error.message || run.error.code} Ravi tries again on its own; if this stays, stop the run.
        </Notice>
      ) : null}
      {run.status === "budget_exceeded" && !run.error ? (
        <Notice className="mb-4" title="The run reached its budget" tone="warn">
          It spent {formatUsd(run.costUsd)} of {formatUsd(run.budgetUsd)} and was stopped. Run it again with a larger budget to go on.
        </Notice>
      ) : null}
    </div>
  );
}

function Fact({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 text-right text-ink">{children}</dd>
    </div>
  );
}

function DeliveryFacts({ run }: { run: CloudRun }) {
  const where = deliveryText(run.delivery);
  return (
    <Section title="Where the result goes">
      <Panel className="space-y-1 px-4 py-3">
        <p className="text-sm font-medium text-ink">{where.label}</p>
        <p className="text-[13px] text-ink-3">{where.detail}</p>
        {run.deliveredAt ? (
          <p className="text-[13px] text-ok">
            Delivered <RelativeTime value={run.deliveredAt} />
          </p>
        ) : run.delivery && run.delivery.kind !== "none" && !isActiveRun(run) ? (
          <p className="text-[13px] text-ink-3">Not delivered yet.</p>
        ) : null}
      </Panel>
    </Section>
  );
}

function CostFacts({ run }: { run: CloudRun }) {
  const cost = runCost(run);
  return (
    <Section title="Cost">
      <Panel className="px-4">
        <dl className="divide-y divide-line text-sm">
          <Fact label={isActiveRun(run) ? "Spent so far" : "Spent"}>
            {cost.spentUsd}
            {cost.spentBrl ? <span className="block text-[13px] text-ink-3">about {cost.spentBrl}</span> : null}
          </Fact>
          <Fact label="Budget">{formatUsd(run.budgetUsd)}</Fact>
          {run.billingMode === "credits" ? <Fact label="Charged">{cost.charged ?? "Not yet"}</Fact> : null}
        </dl>
        <p className="border-t border-line py-2.5 text-[13px] text-ink-3">{cost.note}</p>
      </Panel>
    </Section>
  );
}

function OutcomeFacts({ outcome }: { outcome: NonNullable<CloudRun["outcome"]> }) {
  const result = outcomeResult(outcome.lastResult);
  return (
    <Section title="Rubric">
      <Panel className="space-y-2 px-4 py-3">
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Badge dot tone={result.tone}>
            {result.label}
          </Badge>
          <span className="text-[13px] text-ink-3">
            {outcome.iterations} of {outcome.maxIterations} {outcome.maxIterations === 1 ? "check" : "checks"}
          </span>
        </p>
        {outcome.feedback ? <p className="text-[13px] whitespace-pre-wrap break-words text-ink-2">{outcome.feedback}</p> : null}
        <details className="text-[13px]">
          <summary className="cursor-pointer rounded text-ink-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40">
            What it&apos;s checked against
          </summary>
          <p className="mt-1.5 whitespace-pre-wrap break-words text-ink-3">{outcome.rubric}</p>
        </details>
      </Panel>
    </Section>
  );
}

/** Says the run's status to screen readers when it changes, not on first render. */
function StatusAnnouncer({ label }: { label: string }) {
  const [said, setSaid] = useState("");
  const first = useRef(label);
  useEffect(() => {
    if (label !== first.current) setSaid(`Run status: ${label}`);
  }, [label]);
  return (
    <p aria-live="polite" className="sr-only" role="status">
      {said}
    </p>
  );
}

function QuestionCard({ canAnswer, question, runId }: { canAnswer: boolean; question: CloudQuestion; runId: string }) {
  const toast = useToast();
  const answer = useAnswerCloudQuestion(runId);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const expires = Date.parse(question.askedAt) + ASK_TTL_MS;
  const send = (value: string) => {
    const parsed = parseAnswer(value);
    if (parsed.error !== null) {
      setError(parsed.error);
      return;
    }
    setError(null);
    answer.mutate(
      { questionId: question.id, answer: parsed.value },
      {
        onSuccess: () => {
          setText("");
          toast.show("Sent your answer. The agent goes on with it.");
        },
      },
    );
  };
  return (
    <Panel as="article" className="border-warn/40" padded>
      <div className="space-y-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <MessageCircleQuestion aria-hidden className="mt-0.5 shrink-0 text-warn" size={18} />
          <div className="min-w-0">
            <h3 className="text-sm font-medium whitespace-pre-wrap break-words text-ink">{question.question}</h3>
            <p className="text-[13px] text-ink-3">
              Asked <RelativeTime value={question.askedAt} />
              {Number.isFinite(expires) ? (
                <>
                  {" "}
                  · without an answer it goes on alone <RelativeTime value={expires} />
                </>
              ) : null}
            </p>
          </div>
        </div>
        {canAnswer ? (
          <>
            {question.options.length ? (
              <div aria-label="Answers the agent offers" className="flex flex-wrap gap-2" role="group">
                {question.options.map((option) => (
                  <Button
                    disabled={answer.isPending}
                    key={option}
                    loading={answer.isPending && answer.variables?.answer === option}
                    onClick={() => send(option)}
                    size="sm"
                    variant="secondary"
                  >
                    {option}
                  </Button>
                ))}
              </div>
            ) : null}
            <form
              className="space-y-2"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                send(text);
              }}
            >
              <Field error={error} label={question.options.length ? "Or write your own answer" : "Your answer"}>
                {(props) => (
                  <Textarea
                    {...props}
                    className="min-h-16"
                    maxLength={4000}
                    onChange={(event) => {
                      answer.reset();
                      setText(event.target.value);
                    }}
                    value={text}
                  />
                )}
              </Field>
              {answer.isError ? <FormMessage>{cloudErrorText(answer.error)}</FormMessage> : null}
              <div className="flex justify-end">
                <Button disabled={answer.isPending} icon={Send} loading={answer.isPending && answer.variables?.answer === text.trim()} type="submit" variant="primary">
                  Send answer
                </Button>
              </div>
            </form>
          </>
        ) : question.options.length ? (
          <p className="text-[13px] text-ink-3">It offers: {question.options.join(" · ")}</p>
        ) : null}
      </div>
    </Panel>
  );
}

function ApprovalCard({ approval, canDecide, runId }: { approval: CloudApproval; canDecide: boolean; runId: string }) {
  const toast = useToast();
  const decide = useDecideCloudApproval(runId);
  const [denyOpen, setDenyOpen] = useState(false);
  const [reason, setReason] = useState("");
  const expires = Date.parse(approval.requestedAt) + ASK_TTL_MS;
  const approve = () =>
    decide.mutate(
      { approvalId: approval.id, decision: "approve" },
      { onError: (error) => toast.show(cloudErrorText(error), "err"), onSuccess: () => toast.show(`Approved ${approval.tool}. The agent goes on.`) },
    );
  const deny = () =>
    decide.mutate(
      { approvalId: approval.id, decision: "deny", reason: reason.trim() || undefined },
      {
        onSuccess: () => {
          setDenyOpen(false);
          setReason("");
          toast.show(`Denied ${approval.tool}. The agent hears why and goes on without it.`);
        },
      },
    );

  return (
    <Panel as="article" className="border-warn/40" padded>
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <ShieldQuestion aria-hidden className="mt-0.5 shrink-0 text-warn" size={18} />
            <div className="min-w-0">
              <h3 className="text-sm font-medium break-words text-ink">
                <span className="font-mono text-[13px]">{approval.tool}</span>
                {approval.server ? <span className="font-normal text-ink-3"> on {approval.server}</span> : null}
              </h3>
              <p className="text-[13px] text-ink-3">
                Asked <RelativeTime value={approval.requestedAt} />
                {Number.isFinite(expires) ? (
                  <>
                    {" "}
                    · expires <RelativeTime value={expires} />
                  </>
                ) : null}
              </p>
            </div>
          </div>
          {canDecide ? (
            <div className="flex shrink-0 gap-2">
              <Button disabled={decide.isPending} icon={X} onClick={() => setDenyOpen(true)} variant="secondary">
                Deny
              </Button>
              <Button
                disabled={decide.isPending}
                icon={Check}
                loading={decide.isPending && decide.variables?.decision === "approve"}
                onClick={approve}
                variant="primary"
              >
                Approve
              </Button>
            </div>
          ) : null}
        </div>
        {approval.inputPreview ? (
          <pre
            aria-label={`What ${approval.tool} would receive`}
            className="max-h-64 overflow-auto rounded-md border border-line bg-sunken px-3 py-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink"
            tabIndex={0}
          >
            {approval.inputPreview}
          </pre>
        ) : null}
      </div>

      <Dialog
        description="The agent is told you said no, with your reason if you give one, and goes on without this change."
        footer={
          <>
            <Button onClick={() => setDenyOpen(false)} variant="ghost">
              Cancel
            </Button>
            <Button loading={decide.isPending} onClick={deny} variant="danger">
              Deny
            </Button>
          </>
        }
        onClose={() => {
          decide.reset();
          setDenyOpen(false);
        }}
        open={denyOpen}
        title={`Deny ${approval.tool}?`}
      >
        <Field label="Reason" optional>
          {(props) => (
            <Input {...props} autoFocus maxLength={500} onChange={(event) => setReason(event.target.value)} placeholder="Not this customer" value={reason} />
          )}
        </Field>
        {decide.isError ? (
          <div className="mt-3">
            <FormMessage>{cloudErrorText(decide.error)}</FormMessage>
          </div>
        ) : null}
      </Dialog>
    </Panel>
  );
}

const TONE_TEXT: Record<Tone, string> = { err: "text-err", warn: "text-warn", info: "text-info", ok: "text-ok", neutral: "text-ink" };

function Timeline({
  active,
  actorName,
  error,
  events,
  onRetry,
}: {
  active: boolean;
  actorName: string;
  error: unknown;
  events: CloudRunEvent[] | undefined;
  onRetry: () => void;
}) {
  if (!events) {
    if (error) return <ErrorState error={error} onRetry={onRetry} title="The activity couldn't load" />;
    return (
      <div aria-busy aria-label="Loading activity" className="space-y-2" role="status">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  const lines = events.flatMap((event) => {
    const line = eventLine(event, actorName);
    return line ? [{ event, line }] : [];
  });
  if (lines.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-line-strong bg-surface px-4 py-6 text-center text-sm text-ink-3">
        {active ? "Nothing yet. The agent's messages and tool calls show up here as they happen." : "This run recorded no activity."}
      </p>
    );
  }
  return (
    <ol aria-label="Run activity" className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
      {lines.map(({ event, line }) => (
        <li className="px-4 py-3" key={event.seq}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <span className={cn("text-[13px] font-medium", TONE_TEXT[line.tone])}>{line.title}</span>
            <time className="text-xs text-ink-3" dateTime={event.at}>
              {formatDate(event.at, true)}
            </time>
          </div>
          {line.body ? (
            <p
              className={cn(
                "mt-1 text-sm whitespace-pre-wrap break-words",
                event.type === "message" || event.type === "question" || event.type === "outcome" ? "text-ink-2" : "font-mono text-[12px] text-ink-3",
              )}
            >
              {line.body}
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

type Queued = { id: string; text: string; sentAt: number; state: "sending" | "queued" };

/** A sent message counts as delivered once the run's activity shows it. */
export function isEchoed(message: { text: string; sentAt: number }, events: readonly CloudRunEvent[]) {
  const head = message.text.trim().slice(0, 200);
  return events.some(
    (event) =>
      event.type === "message" &&
      event.role === "user" &&
      (event.text ?? "").trim().startsWith(head) &&
      Date.parse(event.at) >= message.sentAt - 120_000,
  );
}

/**
 * The follow-up box. Sending never locks the box: the text moves to a queue
 * at once and stays there, marked queued, until the agent's activity shows it.
 */
function FollowUp({ events, run, takesOver }: { events: readonly CloudRunEvent[]; run: CloudRun; takesOver: boolean }) {
  const send = useSendCloudRunMessage(run.id);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState<Queued[]>([]);
  const waiting = queued.filter((item) => !isEchoed(item, events));
  const busy = run.status === "running" || run.status === "starting";

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const message = text.trim();
    if (!message) {
      setError("Write the message first.");
      return;
    }
    if (send.isPending) return;
    setError(null);
    const item: Queued = { id: crypto.randomUUID(), text: message, sentAt: Date.now(), state: "sending" };
    setQueued((current) => [...current, item]);
    setText("");
    send.mutate(message, {
      onError: (failure) => {
        setQueued((current) => current.filter((entry) => entry.id !== item.id));
        setText((current) => current || message);
        setError(cloudErrorText(failure));
      },
      onSuccess: () => setQueued((current) => current.map((entry) => (entry.id === item.id ? { ...entry, state: "queued" } : entry))),
    });
  };

  return (
    <Section
      description={[
        run.status === "completed" ? "The run picks up where it stopped, with the same budget." : "The agent reads it after what it's doing now.",
        takesOver ? `Sending makes you the person this run acts for, instead of ${run.actor.name}: its Ravi tools and approvals become yours.` : null,
      ]
        .filter(Boolean)
        .join(" ")}
      title="Follow up"
    >
      {waiting.length ? (
        <ul aria-label="Messages waiting for the agent" className="space-y-2">
          {waiting.map((item) => (
            <li className="rounded-lg border border-line bg-sunken px-4 py-2.5" key={item.id}>
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <Badge dot tone="info">
                  {item.state === "sending" ? "Sending" : "Queued"}
                </Badge>
                <span className="text-[13px] text-ink-3">
                  {item.state === "sending" ? "On its way to the agent." : busy ? "The agent reads it after its current step." : "The agent picks it up in a moment."}
                </span>
              </div>
              <p className="text-sm whitespace-pre-wrap break-words text-ink-2">{item.text}</p>
            </li>
          ))}
        </ul>
      ) : null}
      <form className="space-y-2" noValidate onSubmit={submit}>
        <Field error={error} hint="Ctrl+Enter or ⌘+Enter sends." label="Message to the agent">
          {(props) => (
            <Textarea
              {...props}
              maxLength={100_000}
              onChange={(event) => {
                setError(null);
                setText(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="Also include the numbers from last month."
              value={text}
            />
          )}
        </Field>
        <div className="flex justify-end">
          <Button icon={Send} loading={send.isPending} type="submit" variant="primary">
            Send
          </Button>
        </div>
      </form>
    </Section>
  );
}

function History({ decided, questions }: { decided: CloudApproval[]; questions: CloudQuestion[] }) {
  return (
    <Section title="Decisions and answers">
      <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
        {questions.map((question) => {
          const state = questionStatus(question.status);
          return (
            <li className="space-y-1 px-4 py-3 text-sm" key={question.id}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 break-words text-ink">{question.question}</span>
                <Badge tone={state.tone}>{state.label}</Badge>
              </div>
              <p className="text-[13px] text-ink-3">
                {question.status === "answered" ? (
                  <>
                    {question.answeredBy ? `${question.answeredBy.name} answered ` : "Answered "}
                    {question.answeredAt ? <RelativeTime value={question.answeredAt} /> : null}: <span className="text-ink-2">{question.answer}</span>
                  </>
                ) : (
                  "Nobody answered within 24 hours, so the agent went on without it."
                )}
              </p>
            </li>
          );
        })}
        {decided.map((approval) => {
          const state = approvalStatus(approval.status);
          return (
            <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm" key={approval.id}>
              <span className="font-mono text-[13px] text-ink">{approval.tool}</span>
              <Badge tone={state.tone}>{state.label}</Badge>
              <span className="text-[13px] text-ink-3">
                {approval.decidedBy ? `by ${approval.decidedBy.name} ` : ""}
                {approval.decidedAt ? <RelativeTime value={approval.decidedAt} /> : null}
              </span>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function Inputs({ run }: { run: CloudRun }) {
  return (
    <Section title="Files it was given">
      <ul aria-label="Files given to this run" className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
        {run.files.map((file) => (
          <li className="flex items-center gap-3 px-3 py-2.5" key={file.fileId}>
            <FileInput aria-hidden className="shrink-0 text-ink-3" size={16} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm text-ink" title={`${RUN_INPUTS_DIR}/${file.name}`}>
                {file.name}
              </div>
              <div className="text-xs text-ink-3">{formatBytes(file.size)}</div>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Outputs({ run }: { run: CloudRun }) {
  return (
    <Section title="Files it made">
      {run.outputs.length === 0 ? (
        <p className="text-[13px] text-ink-3">
          {isActiveRun(run) ? "Files the agent saves as deliverables show up here." : "No files to show from this run."}
        </p>
      ) : (
        <ul aria-label="Files from this run" className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
          {run.outputs.map((output) => (
            <li className="flex items-center gap-3 px-3 py-2.5" key={output.id}>
              <FileText aria-hidden className="shrink-0 text-ink-3" size={16} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-ink" title={output.name}>
                  {output.name}
                </div>
                <div className="text-xs text-ink-3">{formatBytes(output.size)}</div>
              </div>
              <a
                aria-label={`Download ${output.name}`}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
                download={output.name}
                href={outputHref(run.id, output.id)}
                title={`Download ${output.name}`}
              >
                <Download aria-hidden size={16} />
              </a>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function StopDialog({ onClose, open, run }: { onClose: () => void; open: boolean; run: CloudRun }) {
  const stop = useStopCloudRun(run.id);
  const toast = useToast();
  const close = () => {
    stop.reset();
    onClose();
  };
  return (
    <Dialog
      description="The agent stops now and its access to Ravi ends. What it spent so far is kept, and so are its messages and files."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Keep running
          </Button>
          <Button
            loading={stop.isPending}
            onClick={() =>
              stop.mutate(undefined, {
                onSuccess: () => {
                  toast.show("The run is stopped.");
                  close();
                },
              })
            }
            variant="danger"
          >
            Stop run
          </Button>
        </>
      }
      onClose={close}
      open={open}
      title="Stop this run?"
    >
      {stop.isError ? <FormMessage>{cloudErrorText(stop.error)}</FormMessage> : null}
    </Dialog>
  );
}
