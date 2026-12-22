/**
 * Local watch events — derivacao de eventos a partir de estado observado.
 *
 * O Console entrega eventos já prontos (webhook). Um watch local não: ele observa
 * estado, então o evento precisa ser *derivado* da diferença entre duas leituras.
 * Essa derivação é pura de propósito, porque é aqui que mora o risco (evento
 * faltando, evento duplicado, transição inventada) e é aqui que dá pra testar.
 */

export interface LocalPullRequestState {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  /** SHA do commit de topo: é o que distingue "commits novos na PR". */
  headSha?: string;
  /**
   * Branch de origem. É a ponte entre um run de CI e a PR: `gh run list` não diz
   * a qual PR o run pertence, só em qual branch ele rodou.
   */
  headRefName?: string;
  /**
   * Last mergeability GitHub reported: `CONFLICTING` = the PR no longer merges
   * into its base. GitHub computes it in the background and answers `UNKNOWN`
   * meanwhile; an unknown reading is never stored, so the last known value carries
   * over and a PR whose state is still being computed does not flap.
   */
  mergeable?: LocalMergeableState;
  /** Base branch, so the owner knows what to integrate (`git merge origin/<base>`). */
  baseRefName?: string;
  /** Base tip when the PR was read; tells two conflicts with the same head apart. */
  baseSha?: string;
}

export type LocalMergeableState = "MERGEABLE" | "CONFLICTING";

export interface LocalWorkflowRunState {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  branch?: string;
  headSha?: string;
  url?: string;
}

/**
 * Comentário lido do GitHub neste tick.
 *
 * `key` identifica o comentário entre ticks (`issue:123` / `review:456`); o corpo
 * viaja só no evento, nunca no snapshot — estado durável não guarda texto de
 * terceiro.
 */
export interface LocalCommentObservation {
  key: string;
  id: number;
  number: number;
  url: string;
  body: string;
  author: string;
  updatedAt: string;
}

export interface LocalCommentState {
  updatedAt: string;
}

export interface LocalWatchSnapshot {
  version: 1;
  pullRequests: Record<string, LocalPullRequestState>;
  workflowRuns: Record<string, LocalWorkflowRunState>;
  /**
   * Comentários já vistos. Ausente = este snapshot é de antes de existir leitura
   * de comentário, e vira baseline: não emitimos o histórico inteiro de uma vez.
   */
  comments?: Record<string, LocalCommentState>;
  /**
   * The reading asked GitHub for mergeability. Absent = a snapshot from before
   * conflicts were tracked: it is a baseline, so a PR already in conflict at upgrade
   * time is not announced as if the conflict had just happened.
   */
  mergeableTracked?: true;
}

/** PR que saiu da lista de abertas: só o estado final interessa. */
export interface DepartedPullRequest {
  state: string;
  title: string;
  url: string;
}

export interface DerivedLocalEvent {
  eventType: string;
  payload: Record<string, unknown>;
}

export interface DeriveLocalEventsInput {
  previous: LocalWatchSnapshot | null;
  current: LocalWatchSnapshot;
  departed: Record<string, DepartedPullRequest>;
  /** Ausente = este tick não leu comentários; o estado anterior é preservado. */
  comments?: LocalCommentObservation[];
}

export interface DeriveLocalEventsResult {
  events: DerivedLocalEvent[];
  snapshot: LocalWatchSnapshot;
}

/**
 * Eventos que esta derivação sabe emitir.
 *
 * É a fonte única do que o placement local do GitHub suporta: o catálogo do
 * connector lê este conjunto, então a declaração não pode divergir do que o
 * runner realmente publica.
 */
export const LOCAL_GITHUB_DERIVABLE_EVENTS = [
  "pull_request.opened",
  "pull_request.closed",
  "pull_request.merged",
  "pull_request.ready_for_review",
  "pull_request.converted_to_draft",
  "pull_request.synchronize",
  "pull_request.conflict",
  "pull_request.conflict_resolved",
  "workflow_run.completed",
  "workflow_run.failed",
  "workflow_run.succeeded",
  "workflow_run.cancelled",
  "pull_request_comment.created",
] as const;

/**
 * Comentário novo em PR.
 *
 * Um só evento para os dois endpoints do GitHub (comentário de conversa e
 * comentário de review): quem acompanha a PR quer saber que comentaram, e separar
 * isso em dois tipos obrigaria todo trigger a assinar os dois.
 */
export const PULL_REQUEST_COMMENT_EVENT = "pull_request_comment.created";

/** Corpo de comentário não é canal de transporte: o evento carrega o suficiente. */
/**
 * The PR stopped merging into its base (`mergeable` went to `CONFLICTING`).
 *
 * GitHub sends no webhook for this: the base moves (another PR merged) and the PR
 * silently becomes unmergeable, CI stops running on it, and whoever waits for its
 * quality gate waits forever. The local poller reads mergeability in the same
 * `gh pr list` call it already makes, so the event costs no extra API call.
 */
export const PULL_REQUEST_CONFLICT_EVENT = "pull_request.conflict";
/** A PR that was in conflict merges again (usually: the owner integrated the base). */
export const PULL_REQUEST_CONFLICT_RESOLVED_EVENT = "pull_request.conflict_resolved";

const MAX_COMMENT_BODY_CHARS = 1_200;

/** Teto do mapa de comentários já vistos, podado pelos mais antigos. */
const MAX_COMMENT_STATE_ENTRIES = 500;

const WORKFLOW_OUTCOME_EVENTS: Record<string, string> = {
  success: "workflow_run.succeeded",
  failure: "workflow_run.failed",
  timed_out: "workflow_run.failed",
  startup_failure: "workflow_run.failed",
  cancelled: "workflow_run.cancelled",
  action_required: "workflow_run.completed",
  neutral: "workflow_run.completed",
  skipped: "workflow_run.completed",
  stale: "workflow_run.completed",
};

/**
 * Conclusions whose run already has its own outcome event (`succeeded`, `failed`,
 * `cancelled`). For these the derivation emits `workflow_run.completed` as well, so
 * a consumer that listens to both hears the same run twice. For every other
 * conclusion (`action_required`, `neutral`, `skipped`, `stale`, none) `completed`
 * is the only event the run produces.
 *
 * Read from the map above so a consumer that drops the repeat cannot drift from
 * what the derivation emits.
 */
export const WORKFLOW_CONCLUSIONS_WITH_OUTCOME_EVENT: readonly string[] = Object.entries(WORKFLOW_OUTCOME_EVENTS)
  .filter(([, eventType]) => eventType !== "workflow_run.completed")
  .map(([conclusion]) => conclusion);

function pullRequestPayload(repo: string, pr: LocalPullRequestState): Record<string, unknown> {
  return {
    repository: repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    draft: pr.draft,
    ...(pr.headSha ? { headSha: pr.headSha } : {}),
  };
}

function workflowRunPayload(
  repo: string,
  run: LocalWorkflowRunState,
  pullRequestNumber?: number,
): Record<string, unknown> {
  return {
    repository: repo,
    runId: run.id,
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    ...(run.branch ? { branch: run.branch } : {}),
    ...(run.headSha ? { headSha: run.headSha } : {}),
    ...(run.url ? { url: run.url } : {}),
    // Sem o número, um filtro de trigger por PR nunca casaria com evento de CI.
    ...(pullRequestNumber !== undefined ? { number: pullRequestNumber } : {}),
  };
}

/**
 * Compara duas leituras e devolve só as transições.
 *
 * `previous === null` é a linha de base: nada é emitido, senão o primeiro tick
 * depois de criar um watch despejaria o estado inteiro do repositório como se
 * tudo tivesse acabado de acontecer.
 */
export function deriveLocalGitHubEvents(repo: string, input: DeriveLocalEventsInput): DeriveLocalEventsResult {
  const events: DerivedLocalEvent[] = [];
  if (input.previous === null) {
    // A linha de base também grava o estado de comentários: sem isso o tick
    // seguinte releria a mesma janela como se tudo fosse novo.
    return {
      events,
      snapshot: { ...input.current, ...commentState(input.comments, input.current.comments) },
    };
  }

  const pullRequestsWithMergeability = carryMergeability(input.previous, input.current);

  const previousPrs = input.previous.pullRequests;
  const currentPrs = input.current.pullRequests;

  for (const [key, pr] of Object.entries(currentPrs)) {
    const before = previousPrs[key];
    if (!before) {
      events.push({ eventType: "pull_request.opened", payload: pullRequestPayload(repo, pr) });
      continue;
    }
    if (before.draft !== pr.draft) {
      events.push({
        eventType: pr.draft ? "pull_request.converted_to_draft" : "pull_request.ready_for_review",
        payload: pullRequestPayload(repo, pr),
      });
    }
    // Commits novos na PR. Se qualquer um dos lados não tem SHA conhecido, não
    // afirma nada: um estado de baseline incompleto não é evidência de push.
    if (before.headSha && pr.headSha && before.headSha !== pr.headSha) {
      events.push({ eventType: "pull_request.synchronize", payload: pullRequestPayload(repo, pr) });
    }
  }

  // Conflicts. Only when both readings asked for mergeability: a snapshot from
  // before this was tracked is a baseline, not "every PR just started conflicting".
  if (input.previous.mergeableTracked && input.current.mergeableTracked) {
    for (const [key, pr] of Object.entries(currentPrs)) {
      const known = previousPrs[key]?.mergeable;
      if (pr.mergeable === "CONFLICTING" && known !== "CONFLICTING") {
        events.push({ eventType: PULL_REQUEST_CONFLICT_EVENT, payload: conflictPayload(repo, pr) });
      } else if (pr.mergeable === "MERGEABLE" && known === "CONFLICTING") {
        events.push({ eventType: PULL_REQUEST_CONFLICT_RESOLVED_EVENT, payload: conflictPayload(repo, pr) });
      }
    }
  }

  for (const key of Object.keys(previousPrs)) {
    if (currentPrs[key]) continue;
    const departed = input.departed[key];
    const state = departed?.state ?? "CLOSED";
    events.push({
      eventType: state === "MERGED" ? "pull_request.merged" : "pull_request.closed",
      payload: {
        repository: repo,
        number: Number.parseInt(key, 10),
        title: departed?.title ?? previousPrs[key]?.title ?? "",
        url: departed?.url ?? previousPrs[key]?.url ?? "",
        state,
      },
    });
  }

  const pullRequestsByBranch = new Map<string, number>();
  for (const pr of Object.values(currentPrs)) {
    if (pr.headRefName) pullRequestsByBranch.set(pr.headRefName, pr.number);
  }

  // Comentários: só o que apareceu desde a última leitura.
  //
  // `previous.comments === undefined` (snapshot antigo) é baseline, não ausência
  // de comentários: emitir aí despejaria o histórico como se fosse novidade.
  const previousComments = input.previous.comments;
  if (input.comments && previousComments) {
    for (const comment of input.comments) {
      if (previousComments[comment.key]) continue;
      events.push({
        eventType: PULL_REQUEST_COMMENT_EVENT,
        payload: {
          repository: repo,
          number: comment.number,
          // Duas formas do número: o filtro do follow aceita as duas, e o payload
          // fica no mesmo formato do evento de Console.
          pull_request: { number: comment.number },
          commentId: comment.id,
          url: comment.url,
          author: comment.author,
          body:
            comment.body.length > MAX_COMMENT_BODY_CHARS
              ? `${comment.body.slice(0, MAX_COMMENT_BODY_CHARS)}…`
              : comment.body,
        },
      });
    }
  }

  for (const [key, run] of Object.entries(input.current.workflowRuns)) {
    if (run.status !== "completed") continue;
    const before = input.previous.workflowRuns[key];
    // Só a transição para completed interessa: um run que já estava completed
    // não gera evento de novo em cada tick.
    if (before && before.status === "completed") continue;

    const payload = workflowRunPayload(repo, run, run.branch ? pullRequestsByBranch.get(run.branch) : undefined);
    const outcomeEvent = WORKFLOW_OUTCOME_EVENTS[run.conclusion ?? ""] ?? "workflow_run.completed";
    if (outcomeEvent !== "workflow_run.completed") {
      events.push({ eventType: outcomeEvent, payload });
    }
    events.push({ eventType: "workflow_run.completed", payload });
  }

  return {
    events,
    snapshot: {
      ...input.current,
      pullRequests: pullRequestsWithMergeability,
      ...commentState(input.comments, input.previous?.comments ?? input.current.comments),
    },
  };
}

function conflictPayload(repo: string, pr: LocalPullRequestState): Record<string, unknown> {
  return {
    ...pullRequestPayload(repo, pr),
    // Same two shapes as the comment event: the follow filter accepts either.
    pull_request: { number: pr.number },
    mergeable: pr.mergeable,
    ...(pr.baseRefName ? { baseRefName: pr.baseRefName } : {}),
    ...(pr.baseSha ? { baseSha: pr.baseSha } : {}),
  };
}

/**
 * Current PRs with the last known mergeability.
 *
 * An `UNKNOWN` reading (GitHub still computing, typically right after a push to the
 * PR or to its base) is not a state: it keeps the previous one. Without this a PR in
 * conflict would read conflict -> unknown -> conflict and announce the same conflict
 * twice.
 */
function carryMergeability(
  previous: LocalWatchSnapshot,
  current: LocalWatchSnapshot,
): Record<string, LocalPullRequestState> {
  const pullRequests: Record<string, LocalPullRequestState> = {};
  for (const [key, pr] of Object.entries(current.pullRequests)) {
    const known = previous.pullRequests[key]?.mergeable;
    pullRequests[key] = pr.mergeable || !known ? pr : { ...pr, mergeable: known };
  }
  return pullRequests;
}

/**
 * Estado de comentários do próximo snapshot.
 *
 * Sem leitura neste tick, o mapa anterior fica: apagar faria o próximo tick ler
 * tudo como novo. A leitura é uma janela recente, mas o mapa é acumulado
 * (não substituído): um comentário que sai da janela — PR fechado, por exemplo —
 * voltaria como novo quando reaparecesse. Para não crescer sem limite, o mapa é
 * podado pelos mais antigos.
 */
function commentState(
  observed: LocalCommentObservation[] | undefined,
  previous: Record<string, LocalCommentState> | undefined,
): Pick<LocalWatchSnapshot, "comments"> {
  if (!observed) return previous ? { comments: previous } : {};
  const comments: Record<string, LocalCommentState> = { ...previous };
  for (const comment of observed) comments[comment.key] = { updatedAt: comment.updatedAt };
  return { comments: pruneCommentState(comments) };
}

/** Mantém os N comentários mais recentes: o resto já não pode reaparecer na janela. */
function pruneCommentState(comments: Record<string, LocalCommentState>): Record<string, LocalCommentState> {
  const entries = Object.entries(comments);
  if (entries.length <= MAX_COMMENT_STATE_ENTRIES) return comments;
  entries.sort((left, right) => (right[1].updatedAt ?? "").localeCompare(left[1].updatedAt ?? ""));
  return Object.fromEntries(entries.slice(0, MAX_COMMENT_STATE_ENTRIES));
}
