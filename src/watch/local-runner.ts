/**
 * Local watch runner — executa os watches que não passam pelo Console.
 *
 * O connector do GitHub anuncia `local` como placement e o CLI sugere
 * `--placement local` como fallback, mas nada publicava `ravi.watch.github.*`:
 * o watch era criado, os subjects apareciam em `watch events`, e nenhum evento
 * chegava nunca. Este runner é o lado que faltava.
 *
 * Um watch local observa *estado*, não eventos: a cada tick ele lê o recurso,
 * deriva as transições (ver local-events.ts) e publica no mesmo contrato do
 * Console, para que filtros e triggers funcionem igual.
 */

import { latestConsoleWatchItemAt } from "../inbox/inbox-db.js";
import { nats } from "../nats.js";
import { logger } from "../utils/logger.js";
import { getRaviStateDir } from "../utils/paths.js";
import { eventSubject } from "./connectors.js";
import { openLocalWatchState, watchStateErrorCode } from "./local-state.js";
import {
  deriveLocalGitHubEvents,
  PULL_REQUEST_COMMENT_EVENT,
  type DepartedPullRequest,
  type LocalCommentObservation,
  type LocalPullRequestState,
  type LocalWatchSnapshot,
  type LocalWorkflowRunState,
} from "./local-events.js";
import type { WatchNatsPayload, WatchRecord } from "./types.js";
import { GhDeadlineError, runLocalGh } from "./local-gh.js";
import {
  advanceLocalWatch,
  getWatch,
  isActiveGeneration,
  listWatches,
  markWatchEventDelivered,
  setWatchStateError,
} from "./watch-db.js";

const log = logger.child("watch:local-runner");

const DEFAULT_INTERVAL_MS = 60_000;
class WatchChangedError extends Error {}

/** Teto por tick: um repo com dezenas de PRs abertas não pode virar um poll caro. */
const MAX_PULL_REQUESTS = 30;
const MAX_WORKFLOW_RUNS = 30;

export interface LocalWatchTickResult {
  watchesScanned: number;
  eventsPublished: number;
  errors: number;
}

export interface LocalWatchSource {
  readSnapshot(repo: string): Promise<LocalWatchSnapshot>;
  /**
   * Comentários recentes das PRs abertas.
   *
   * Opcional e opt-in: custa duas chamadas `gh api` por repo e só interessa a
   * watch que assina o evento de comentário. `null` = não deu pra ler (não
   * afirmamos nada, o estado anterior fica).
   */
  readComments?(repo: string, openPullRequests: number[]): Promise<LocalCommentObservation[] | null>;
  /**
   * Estado final das PRs que saíram da lista de abertas desde a última leitura.
   *
   * Sem isso não dá pra distinguir merge de fechamento: as duas somem da lista de
   * abertas, e o estado final só existe numa consulta específica. A interface
   * separa de propósito — só consultamos quando alguma PR realmente saiu.
   */
  readDeparted(repo: string, numbers: number[]): Promise<Record<string, DepartedPullRequest>>;
}
export interface LocalWatchRunnerOptions {
  intervalMs?: number;
  source?: LocalWatchSource;
  /** Absolute test executable or the installed gh on PATH. */
  ghExecutable?: string;
  ghTimeoutMs?: number;
  listLocalWatches?: () => WatchRecord[];
  publish?: (subject: string, payload: WatchNatsPayload) => Promise<void>;
  /** Injetável para teste: sem fake, o teste escreveria no banco de verdade. */
  markEventDelivered?: (watchId: string) => void;
  /**
   * Última entrega comprovada de um watch do Console (epoch ms). Injetável para
   * teste; o padrão lê o espelho local do inbox do Console.
   */
  lastConsoleDeliveryAt?: (watchId: string) => number | null;
  now?: () => number;
  stateDir?: string;
}

interface GhPullRequest {
  number?: number;
  title?: string;
  url?: string;
  isDraft?: boolean;
  headRefOid?: string;
  headRefName?: string;
  mergeable?: string;
  baseRefName?: string;
  baseRefOid?: string;
}

interface GhWorkflowRun {
  databaseId?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  headBranch?: string;
  headSha?: string;
  url?: string;
}

interface GhIssueComment {
  id?: number;
  body?: string;
  html_url?: string;
  issue_url?: string;
  updated_at?: string;
  user?: { login?: string };
}

interface GhReviewComment {
  id?: number;
  body?: string;
  html_url?: string;
  pull_request_url?: string;
  updated_at?: string;
  user?: { login?: string };
}

/** Um repo inteiro em duas chamadas, independente de quantas PRs abertas tem. */
const RECENT_COMMENTS_QUERY = "sort=created&direction=desc&per_page=100";

function trailingNumber(value: string | undefined): number | null {
  const match = /(?:issues|pulls)\/(\d+)$/.exec(value?.trim() ?? "");
  if (!match) return null;
  const parsed = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Comentários recentes do repo, limitados às PRs abertas que a leitura viu.
 *
 * Um comentário em PR fechada não interessa ao acompanhamento, e o número da PR
 * só existe na URL (`issue_url` / `pull_request_url`), não no corpo do comentário.
 */
async function readRecentComments(
  runner: (args: string[]) => Promise<string>,
  repo: string,
  openPullRequests: Set<number>,
): Promise<LocalCommentObservation[] | null> {
  const observed: LocalCommentObservation[] = [];
  const read = async (endpoint: "issues" | "pulls"): Promise<Array<GhIssueComment & GhReviewComment> | null> => {
    try {
      return parseJson<Array<GhIssueComment & GhReviewComment>>(
        await runner(["api", `repos/${repo}/${endpoint}/comments?${RECENT_COMMENTS_QUERY}`]),
      );
    } catch (error) {
      if (error instanceof GhDeadlineError || error instanceof WatchChangedError) throw error;
      // Sem leitura de comentário não afirmamos nada: o estado anterior fica.
      return null;
    }
  };

  const issueComments = await read("issues");
  if (issueComments === null) return null;
  for (const comment of issueComments) {
    const number = trailingNumber(comment.issue_url);
    if (typeof comment.id !== "number" || number === null || !openPullRequests.has(number)) continue;
    observed.push({
      key: `issue:${comment.id}`,
      id: comment.id,
      number,
      url: comment.html_url ?? "",
      body: comment.body ?? "",
      author: comment.user?.login ?? "",
      updatedAt: comment.updated_at ?? "",
    });
  }

  const reviewComments = await read("pulls");
  if (reviewComments === null) return null;
  for (const comment of reviewComments) {
    const number = trailingNumber(comment.pull_request_url);
    if (typeof comment.id !== "number" || number === null || !openPullRequests.has(number)) continue;
    observed.push({
      key: `review:${comment.id}`,
      id: comment.id,
      number,
      url: comment.html_url ?? "",
      body: comment.body ?? "",
      author: comment.user?.login ?? "",
      updatedAt: comment.updated_at ?? "",
    });
  }

  return observed;
}

/**
 * Fonte padrão: `gh` local, que já está autenticado na máquina. A leitura é barata
 * (duas chamadas por repo por tick), e comentário acrescenta duas chamadas só para
 * watch que assina o evento.
 */
export function createGhLocalWatchSource(runner: (args: string[]) => Promise<string>): LocalWatchSource {
  return {
    async readSnapshot(repo: string) {
      const prs =
        parseJson<GhPullRequest[]>(
          await runner([
            "pr",
            "list",
            "--repo",
            repo,
            "--state",
            "open",
            "--limit",
            String(MAX_PULL_REQUESTS),
            "--json",
            // Mergeability rides on the same call: no webhook reports a conflict.
            "number,title,url,isDraft,headRefOid,headRefName,mergeable,baseRefName,baseRefOid",
          ]),
        ) ?? [];
      const runs =
        parseJson<GhWorkflowRun[]>(
          await runner([
            "run",
            "list",
            "--repo",
            repo,
            "--limit",
            String(MAX_WORKFLOW_RUNS),
            "--json",
            "databaseId,name,status,conclusion,headBranch,headSha,url",
          ]),
        ) ?? [];

      const pullRequests: Record<string, LocalPullRequestState> = {};
      for (const pr of prs) {
        if (typeof pr.number !== "number") continue;
        pullRequests[String(pr.number)] = {
          number: pr.number,
          title: pr.title ?? "",
          url: pr.url ?? "",
          draft: pr.isDraft === true,
          ...(pr.headRefOid ? { headSha: pr.headRefOid } : {}),
          ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
          // `UNKNOWN` (still computing) is not stored: the last known state carries over.
          ...(pr.mergeable === "MERGEABLE" || pr.mergeable === "CONFLICTING" ? { mergeable: pr.mergeable } : {}),
          ...(pr.baseRefName ? { baseRefName: pr.baseRefName } : {}),
          ...(pr.baseRefOid ? { baseSha: pr.baseRefOid } : {}),
        };
      }

      const workflowRuns: Record<string, LocalWorkflowRunState> = {};
      for (const run of runs) {
        if (typeof run.databaseId !== "number") continue;
        workflowRuns[String(run.databaseId)] = {
          id: run.databaseId,
          name: run.name ?? "",
          status: run.status ?? "",
          conclusion: run.conclusion ?? null,
          // `headBranch` era pedido ao gh e nunca gravado: a correlação run → PR
          // dependia de um campo que ficava sempre vazio.
          ...(run.headBranch ? { branch: run.headBranch } : {}),
          ...(run.headSha ? { headSha: run.headSha } : {}),
          // O texto do follow pede o link do evento; sem isto o CI não tinha nenhum.
          ...(run.url ? { url: run.url } : {}),
        };
      }

      return { version: 1, pullRequests, workflowRuns, mergeableTracked: true };
    },

    readComments(repo: string, openPullRequests: number[]) {
      return readRecentComments(runner, repo, new Set(openPullRequests));
    },
    async readDeparted(repo: string, numbers: number[]) {
      const departed: Record<string, DepartedPullRequest> = {};
      for (const number of numbers) {
        try {
          const parsed = parseJson<{ state?: string; title?: string; url?: string }>(
            await runner(["pr", "view", String(number), "--repo", repo, "--json", "state,title,url"]),
          );
          if (!parsed?.state) continue;
          departed[String(number)] = {
            state: parsed.state,
            title: parsed.title ?? "",
            url: parsed.url ?? "",
          };
        } catch (error) {
          if (error instanceof GhDeadlineError || error instanceof WatchChangedError) throw error;
          // Sem estado final não afirmamos nada: a derivação cai em CLOSED, e um
          // merge lido como fechamento é menos ruim que um evento inventado.
        }
      }
      return departed;
    },
  };
}

function parseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Janela em que uma entrega do Console prova que ele está entregando.
 *
 * Um watch do Console só tira eventos do local se entregou algo nesta janela.
 * Watch do Console que declara o evento mas não entrega (caso real: os watches do
 * Console de filipexyz/ravi ficaram mudos de 19/10 a 01/12) não pode calar o local:
 * evento perdido é pior que evento duplicado.
 */
export const CONSOLE_DELIVERY_PROOF_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ConsoleCoverageProof {
  now: number;
  lastConsoleDeliveryAt: (watchId: string) => number | null;
  windowMs?: number;
}

function consoleWatchProvenDelivering(watch: WatchRecord, proof: ConsoleCoverageProof): boolean {
  const fromRecord = watch.lastEventAt ? Date.parse(watch.lastEventAt) : Number.NaN;
  const fromInbox = proof.lastConsoleDeliveryAt(watch.id);
  const candidates = [fromRecord, fromInbox ?? Number.NaN].filter((value) => Number.isFinite(value));
  if (candidates.length === 0) return false;
  const last = Math.max(...candidates);
  return proof.now - last <= (proof.windowMs ?? CONSOLE_DELIVERY_PROOF_WINDOW_MS);
}

/**
 * Eventos que o Console comprovadamente entrega para este repo.
 *
 * Console e local podem observar o mesmo repo, e aí o mesmo evento sairia duas
 * vezes: o webhook chega na hora, o poll chega até um minuto depois, e o cooldown
 * do trigger não cobre essa distância. Regra: **onde o Console entrega, o local não
 * publica**. Declarar o evento não basta: o watch do Console precisa ter entregado
 * algo dentro de `CONSOLE_DELIVERY_PROOF_WINDOW_MS` (pelo `lastEventAt` do registro
 * ou pelo espelho local do inbox). Sem prova, o local publica.
 *
 * Os eventTypes do Console vêm prefixados (`watch.github.pull_request.opened`); os
 * do local são bare.
 */
export function consoleCoveredEventTypes(
  watches: WatchRecord[],
  provider: string,
  resourceRef: string,
  proof: ConsoleCoverageProof,
): Set<string> {
  const prefix = `watch.${provider}.`;
  const covered = new Set<string>();
  for (const watch of watches) {
    if (watch.placement !== "console" || watch.provider !== provider || watch.resourceRef !== resourceRef) continue;
    if (watch.status !== "active") continue;
    if (!consoleWatchProvenDelivering(watch, proof)) continue;
    for (const eventType of watch.eventTypes) {
      covered.add(eventType.startsWith(prefix) ? eventType.slice(prefix.length) : eventType);
    }
  }
  return covered;
}

/**
 * PRs que saíram da lista de abertas entre duas leituras.
 *
 * É a única razão pela qual o estado final precisa ser consultado, e é por isso que
 * vive fora do runner: o teste de contrato do connector percorre o mesmo caminho em
 * vez de reimplementá-lo.
 */
export function departedNumbersBetween(previous: LocalWatchSnapshot | null, current: LocalWatchSnapshot): number[] {
  return Object.keys(previous?.pullRequests ?? {})
    .filter((key) => !(key in current.pullRequests))
    .map((key) => Number.parseInt(key, 10))
    .filter((value) => Number.isFinite(value));
}

export class LocalWatchRunner {
  isRunning(): boolean {
    return this.running;
  }
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private readonly intervalMs: number;
  private readonly source?: LocalWatchSource;
  private readonly ghExecutable: string;
  private readonly ghTimeoutMs: number;
  private readonly lookup: (id: string) => WatchRecord | null | undefined;
  private activePoll?: AbortController;
  private pendingTick?: Promise<LocalWatchTickResult>;
  private childActive = false;
  private readonly listLocalWatches: (resourceRef?: string) => WatchRecord[];
  private readonly publish: (subject: string, payload: WatchNatsPayload) => Promise<void>;
  private readonly markEventDelivered: (watch: WatchRecord) => void;
  private readonly advance: typeof advanceLocalWatch;
  private readonly recordStateError?: typeof setWatchStateError;
  private readonly lastConsoleDeliveryAt: (watchId: string) => number | null;
  private readonly now: () => number;
  private readonly stateDir: string;

  constructor(options: LocalWatchRunnerOptions = {}) {
    this.intervalMs = options.intervalMs ?? resolveLocalWatchIntervalMs();
    this.source = options.source;
    this.ghExecutable = options.ghExecutable ?? "gh";
    this.ghTimeoutMs = Math.min(20_000, options.ghTimeoutMs ?? 20_000);
    // SQLite LIMIT -1 takes one complete snapshot. Recheck coverage only for the current repo.
    this.listLocalWatches =
      options.listLocalWatches ??
      ((resourceRef) => listWatches({ provider: "github", status: "active", resourceRef, limit: -1 }).items);
    this.lookup = options.listLocalWatches ? (id) => this.listLocalWatches().find((item) => item.id === id) : getWatch;
    this.publish = options.publish ?? ((subject, payload) => nats.emit(subject, { ...payload }));
    const mark = options.markEventDelivered;
    this.markEventDelivered = mark ? (watch) => mark(watch.id) : markWatchEventDelivered;
    if (!options.listLocalWatches) this.recordStateError = setWatchStateError;
    this.advance = options.listLocalWatches
      ? (watch, save) => {
          if (!isActiveGeneration(watch, this.lookup(watch.id))) return false;
          save();
          return true;
        }
      : advanceLocalWatch;
    this.lastConsoleDeliveryAt = options.lastConsoleDeliveryAt ?? latestConsoleWatchItemAt;
    this.now = options.now ?? Date.now;
    this.stateDir = options.stateDir ?? getRaviStateDir();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.armTimer(1_000);
    log.info("Local watch runner started", { intervalMs: this.intervalMs });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.activePoll?.abort();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // A publisher may itself stop the runner. Only wait for a tick that
    // owns a subprocess, never for the caller's own publish callback.
    if (this.childActive) await this.pendingTick;
    log.info("Local watch runner stopped");
  }

  async tick(): Promise<LocalWatchTickResult> {
    if (!this.running || this.activePoll) return { watchesScanned: 0, eventsPublished: 0, errors: 0 };
    const poll = new AbortController();
    this.activePoll = poll;
    this.pendingTick = this.runTick(poll.signal).finally(() => {
      this.activePoll = undefined;
      this.pendingTick = undefined;
      this.armTimer(poll.signal.aborted ? 1_000 : this.intervalMs);
    });
    return this.pendingTick;
  }

  private async runTick(signal: AbortSignal): Promise<LocalWatchTickResult> {
    const result: LocalWatchTickResult = { watchesScanned: 0, eventsPublished: 0, errors: 0 };
    const watches = this.listLocalWatches();
    for (const watch of watches) {
      if (signal.aborted) break;
      // Um watch local só é útil para provider que a gente sabe pollar.
      if (watch.placement !== "local" || watch.provider !== "github") continue;
      result.watchesScanned += 1;
      try {
        // An injected source exposes read boundaries. For the built-in source
        // validate at each subprocess, including multiple calls within a read.
        if (this.source) this.checkWatch(watch, signal);
        const source =
          this.source ??
          createGhLocalWatchSource(async (args) => {
            this.checkWatch(watch, signal);
            this.childActive = true;
            try {
              return await runLocalGh(this.ghExecutable, args, signal, this.ghTimeoutMs);
            } finally {
              this.childActive = false;
            }
          });
        result.eventsPublished += await this.pollWatch(watch, source, signal);
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof WatchChangedError) continue;
        result.errors += 1;
        log.warn("Local watch poll failed", { watchId: watch.id, resourceRef: watch.resourceRef, error });
      }
    }
    return result;
  }

  private checkWatch(watch: WatchRecord, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (!isActiveGeneration(watch, this.lookup(watch.id)))
      throw new WatchChangedError("Local watch changed during poll");
  }

  private async pollWatch(watch: WatchRecord, source: LocalWatchSource, signal: AbortSignal): Promise<number> {
    const repo = watch.resourceRef.trim();
    if (!repo) return 0;

    const cursor = this.withState(watch, () => openLocalWatchState(watch, this.stateDir));
    const previous = cursor.previous;
    const snapshot = await source.readSnapshot(repo);
    if (this.source) this.checkWatch(watch, signal);
    // Só pergunta o estado final de quem de fato saiu da lista de abertas.
    const departedNumbers = departedNumbersBetween(previous, snapshot);
    const departed = departedNumbers.length > 0 ? await source.readDeparted(repo, departedNumbers) : {};
    if (this.source && departedNumbers.length) this.checkWatch(watch, signal);
    // Comentário é caro (duas chamadas) e só quem assina paga.
    const comments = watch.eventTypes.includes(PULL_REQUEST_COMMENT_EVENT)
      ? await source.readComments?.(
          repo,
          Object.values(snapshot.pullRequests).map((pullRequest) => pullRequest.number),
        )
      : undefined;
    signal.throwIfAborted();
    // While gh was running a watch could have been removed, replaced or
    // disabled. Never recreate a discarded snapshot or publish a stale result.
    const current = this.listLocalWatches(watch.resourceRef);
    const live = current.find((item) => item.id === watch.id);
    if (!isActiveGeneration(watch, live)) return 0;
    const consoleCovered = consoleCoveredEventTypes(current, watch.provider, watch.resourceRef, {
      now: this.now(),
      lastConsoleDeliveryAt: this.lastConsoleDeliveryAt,
    });
    const { events, snapshot: next } = deriveLocalGitHubEvents(repo, {
      previous,
      current: snapshot,
      departed,
      ...(comments ? { comments } : {}),
    });
    signal.throwIfAborted();
    if (!this.withState(watch, () => this.advance(watch, () => cursor.advance(next)))) return 0;

    // O watch declara em quais eventos ele tem interesse; o que o Console já entrega
    // e o resto são descartados aqui, antes de virar tráfego no barramento.
    const allowed = new Set(watch.eventTypes.filter((eventType) => !consoleCovered.has(eventType)));
    let published = 0;
    for (const event of events) {
      // O watch declara em quais eventos ele tem interesse; o resto é descartado
      // aqui e nunca chega a virar tráfego no barramento.
      if (!allowed.has(event.eventType)) continue;
      if (!published && (signal.aborted || !isActiveGeneration(watch, this.lookup(watch.id)))) return 0;
      const payload = this.buildPayload(watch, event.eventType, event.payload);
      await this.publish(payload.subject, payload);
      published += 1;
      // The snapshot already advanced. Never replay the sent prefix or
      // send the rest of a stale batch, including its delivery marker.
      if (signal.aborted || !isActiveGeneration(watch, this.lookup(watch.id))) return published;
    }
    if (published > 0) {
      this.markEventDelivered(watch);
      log.info("Local watch published events", { watchId: watch.id, resourceRef: repo, count: published });
    }
    return published;
  }

  private buildPayload(watch: WatchRecord, eventType: string, payload: Record<string, unknown>): WatchNatsPayload {
    const now = new Date().toISOString();
    const dedupeKey = `${watch.id}:${eventType}:${JSON.stringify(payload)}`;
    return {
      version: 1,
      eventId: `local_${watch.id}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      watchId: watch.id,
      ...(watch.name ? { watchName: watch.name } : {}),
      connector: watch.provider,
      placement: "local",
      eventType,
      dedupeKey,
      subject: eventSubject(watch.provider, eventType),
      source: { provider: watch.provider, resource: watch.resourceRef, placement: "local" },
      payload,
      occurredAt: now,
      createdAt: now,
    };
  }

  // Only cursor failures affect local poll health. Provider errors never become state codes.
  private withState<T>(watch: WatchRecord, operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      this.recordStateError?.(watch, watchStateErrorCode(error));
      throw error;
    }
  }

  private armTimer(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.tick().catch((error) => log.error("Local watch tick crashed", { error }));
      },
      Math.max(1_000, delayMs),
    );
    this.timer.unref?.();
  }
}

export function resolveLocalWatchIntervalMs(value = process.env.RAVI_WATCH_LOCAL_INTERVAL_MS): number {
  const parsed = Number.parseInt(value?.trim() ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 10_000) return DEFAULT_INTERVAL_MS;
  return parsed;
}

let singleton: LocalWatchRunner | null = null;

export function getLocalWatchRunner(): LocalWatchRunner {
  if (!singleton) singleton = new LocalWatchRunner();
  return singleton;
}

export async function startLocalWatchRunner(): Promise<void> {
  if (process.env.RAVI_WATCH_LOCAL_ENABLED === "0") {
    log.info("Local watch runner disabled by RAVI_WATCH_LOCAL_ENABLED=0");
    return;
  }
  await getLocalWatchRunner().start();
}

export async function stopLocalWatchRunner(): Promise<void> {
  if (!singleton) return;
  await singleton.stop();
}
