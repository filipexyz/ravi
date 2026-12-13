/**
 * Manutenção do ciclo de vida dos acompanhamentos de PR.
 *
 * Duas tarefas, as duas líder-gated, no mesmo tick porque são a mesma pergunta
 * ("essa PR ainda existe e ainda vive?"):
 *
 * 1. Resolver pendências. `gh pr create` registra intenção sem número, porque o
 *    número nasce durante a execução. O tick verifica a PR pelo número confirmado na saída.
 * 2. Remover acompanhamento de PR morta. Trigger não tem TTL, então sem isso cada
 *    PR já fechada deixa um trigger eterno avaliando filtro em todo evento.
 *
 * Regra que atravessa as duas: **na dúvida, não mexer**. Se não deu pra saber o
 * estado da PR, o trigger fica. Apagar o que não foi verificado é pior que manter
 * lixo por um tick.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  dbDeleteTrigger,
  dbListTriggers,
  dbUpdateTrigger,
  type Trigger,
  type TriggerInput,
} from "../triggers/index.js";
import { validateFilter } from "../triggers/filter.js";
import { listWatchRecords } from "../watch/index.js";
import { localWatchPauseCode } from "../watch/local-state.js";
import type { WatchRecord } from "../watch/types.js";
import { nats } from "../nats.js";
import { logger } from "../utils/logger.js";
import { clearTriggersRefreshPending, readTriggersRefreshPending } from "../triggers/refresh-intent.js";
import {
  ensureGhWatchFollow,
  ensureFollowWatchProducer,
  ghFollowFilter,
  ghFollowMessage,
  ghFollowDeliveryPatch,
  ghFollowReplyTargetPatch,
  isGhFollowManagedWatch,
  retireGhFollowWatch,
  isSupersededGhFollowFilter,
  isSupersededGhFollowMessage,
} from "./gh-watch.js";
import {
  addPendingGhFollow,
  dropExpiredPendingGhFollows,
  readPendingGhFollows,
  type PendingGhFollow,
  consumePendingGhFollows,
} from "./gh-follow-pending.js";

const log = logger.child("gh-follow");

const DEFAULT_INTERVAL_MS = 60_000;
const TRIGGER_PREFIX = "gh-follow:";

export interface GhFollowMaintenanceResult {
  pendingResolved: number;
  pendingDropped: number;
  triggersRemoved: number;
  triggersKept: number;
  triggersRepaired: number;
  watchesRemoved: number;
  watchesEnsured: number;
  errors: number;
  /** A refresh the runner had not been told about (a thread close handed it follows) was published again. */
  refreshRepublished?: boolean;
}

export interface GhFollowMaintenanceDeps {
  readPending?: () => PendingGhFollow[];
  writePending?: (entries: PendingGhFollow[]) => void;
  listTriggers?: () => Trigger[];
  deleteTrigger?: (id: string) => boolean;
  updateTrigger?: (id: string, updates: Partial<TriggerInput>) => unknown;
  listWatches?: () => WatchRecord[];
  retireWatch?: typeof retireGhFollowWatch;
  ensureFollow?: typeof ensureGhWatchFollow;
  ensureWatches?: (repo: string, options: { retireWatch: typeof retireGhFollowWatch }) => Promise<unknown>;
  resolvePrNumber?: (entry: PendingGhFollow) => number | null | Promise<number | null>;
  /** States of the repo's PRs; must cover `followed` (the PRs a follow names), not only the recent ones. */
  listPrStates?: (repo: string, followed: number[]) => Map<number, string> | null | Promise<Map<number, string> | null>;
  emitTriggersRefresh?: () => Promise<void>;
  now?: () => number;
}

/**
 * Watches locais que o follow criou e que não têm mais nenhuma PR acompanhada.
 *
 * Só removemos o que carrega a nossa marca: um watch criado pela pessoa não é
 * nosso para apagar. E só quando o repo ficou sem nenhum `gh-follow:` — senão
 * estaríamos derrubando o produtor de CI de um acompanhamento vivo.
 */
export function selectOrphanGhFollowWatches(watches: WatchRecord[], remainingTriggerRepos: Set<string>): WatchRecord[] {
  return watches.filter((watch) => {
    if (watch.placement !== "local" || watch.status !== "active") return false;
    if (!isGhFollowManagedWatch(watch)) return false;
    return !remainingTriggerRepos.has(watch.resourceRef) && !localWatchPauseCode(watch);
  });
}

/** `gh-follow:owner/repo#123` → partes. Formato inválido devolve null. */
export function parseGhFollowTriggerName(name: string): { repo: string; prNumber: number } | null {
  if (!name.startsWith(TRIGGER_PREFIX)) return null;
  const body = name.slice(TRIGGER_PREFIX.length);
  const separator = body.lastIndexOf("#");
  if (separator <= 0) return null;
  const repo = body.slice(0, separator);
  const prNumber = Number.parseInt(body.slice(separator + 1), 10);
  if (!repo.includes("/") || !Number.isFinite(prNumber)) return null;
  return { repo, prNumber };
}

/**
 * Triggers cuja PR não está mais aberta.
 *
 * Estado desconhecido (repo não consultado, PR fora da janela da listagem) mantém
 * o trigger: não removemos o que não conseguimos verificar.
 */
export function selectStaleGhFollowTriggers(
  triggers: Trigger[],
  statesByRepo: Map<string, Map<number, string>>,
): Trigger[] {
  const stale: Trigger[] = [];
  for (const trigger of triggers) {
    const parsed = parseGhFollowTriggerName(trigger.name ?? "");
    if (!parsed) continue;
    const states = statesByRepo.get(parsed.repo);
    if (!states) continue;
    const state = states.get(parsed.prNumber);
    if (!state) continue;
    if (state.toUpperCase() !== "OPEN") stale.push(trigger);
  }
  return stale;
}

/**
 * Follows whose filter must be rewritten to the canonical one derived from the name:
 *
 * - a filter that does not compile. The runner never activates it (fail-closed), so
 *   without the repair the follow would stay mute until the PR closes;
 * - a canonical filter an earlier release generated and this one has superseded.
 *   It compiles and works, so nothing else would ever move it: a follow created
 *   before a release that changed what a follow listens to would keep the old
 *   behavior until someone touched its PR.
 *
 * Any other valid filter, current or customised, is not touched.
 */
export function selectGhFollowFilterRepairs(triggers: Trigger[]): Array<{ trigger: Trigger; filter: string }> {
  const repairs: Array<{ trigger: Trigger; filter: string }> = [];
  for (const trigger of triggers) {
    const parsed = parseGhFollowTriggerName(trigger.name ?? "");
    if (!parsed) continue;
    const stale =
      !validateFilter(trigger.filter).ok || isSupersededGhFollowFilter(trigger.filter, parsed.repo, parsed.prNumber);
    if (!stale) continue;
    repairs.push({ trigger, filter: ghFollowFilter(parsed.repo, parsed.prNumber) });
  }
  return repairs;
}

/**
 * Follows still carrying the canonical message of an earlier release. Like the
 * filter, a message nobody customised is moved to the current text, so an existing
 * follow learns what a new event (a merge conflict) asks of its owner. A message
 * that matches no known generation is somebody's own and stays.
 */
export function selectGhFollowMessageRepairs(triggers: Trigger[]): Array<{ trigger: Trigger; message: string }> {
  const repairs: Array<{ trigger: Trigger; message: string }> = [];
  for (const trigger of triggers) {
    const parsed = parseGhFollowTriggerName(trigger.name ?? "");
    if (!parsed) continue;
    if (!isSupersededGhFollowMessage(trigger.message, parsed.repo, parsed.prNumber)) continue;
    repairs.push({ trigger, message: ghFollowMessage(parsed.repo, parsed.prNumber) });
  }
  return repairs;
}

const execFileAsync = promisify(execFile);

/**
 * Runs `gh` without blocking the daemon's event loop: the sweep runs every minute inside the daemon, and a
 * synchronous `gh` that hangs on the network would freeze every session for its whole timeout.
 */
async function runGh(args: string[], options: { cwd?: string; timeout: number }): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeout,
  });
  return String(stdout);
}

export async function resolvePendingPrNumber(entry: PendingGhFollow, lookup = runGh): Promise<number | null> {
  const { head, target, repo } = entry;
  // A legacy row could describe a creation. Never promote it from a listing.
  if (!target) return null;
  const matchesHead = (pr: {
    headRefName?: string;
    headRepositoryOwner?: { login?: string };
    headRepository?: { name?: string };
    baseRefName?: string;
  }) =>
    head &&
    pr?.headRefName === head.branch &&
    pr.headRepositoryOwner?.login?.toLowerCase() === head.owner.toLowerCase() &&
    (!head.repository || pr.headRepository?.name?.toLowerCase() === head.repository.toLowerCase()) &&
    (head.base === undefined || pr.baseRefName === head.base);
  try {
    if (target.kind === "create") {
      const { number, base } = target;
      if (!number) return null;
      const pr = JSON.parse(
        await lookup(
          [
            "pr",
            "view",
            String(number),
            "--repo",
            repo,
            "--json",
            "number,url,state,headRefName,headRepositoryOwner,headRepository,baseRefName",
          ],
          { timeout: 8000 },
        ),
      );
      if (
        pr?.number !== number ||
        pr.state !== "OPEN" ||
        pr.url?.toLowerCase() !== ("https://github.com/" + repo + "/pull/" + number).toLowerCase() ||
        (base !== undefined && pr.baseRefName !== base) ||
        (head && !matchesHead(pr))
      )
        return null;
      return number;
    }
    if (!head) return null;
    // A positional gh pr view selector interprets numeric branch names as
    // PR numbers. List open heads instead, then disambiguate forks locally.
    const limit = 100;
    const args = [
      "pr",
      "list",
      "--repo",
      entry.repo,
      "--head",
      head.branch,
      "--state",
      "open",
      "--limit",
      String(limit),
      "--json",
      "number,headRefName,headRepositoryOwner,headRepository,baseRefName",
    ];
    if (head.base) args.push("--base", head.base);
    const rows = JSON.parse(await lookup(args, { timeout: 8000 }));
    if (!Array.isArray(rows) || rows.length >= limit) return null;
    const matches = rows.filter(matchesHead);
    const number = matches.length === 1 ? matches[0].number : null;
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  } catch (error) {
    // The observer runs before creation, so the branch may not have a PR yet.
    log.debug("Pending PR lookup will retry within its TTL", { repo: entry.repo, error });
    return null;
  }
}

/**
 * At most this many followed PRs outside the recent listing are looked up one by one per repo and tick. The
 * sweep runs every minute, so the bound is the cost of one tick; the rotation below makes every followed PR
 * read within a few ticks.
 */
export const GH_FOLLOW_DIRECT_LOOKUP_LIMIT = 8;

/** Where the next tick's direct lookups start, per repo, so the PRs behind the limit are not starved. */
const directLookupCursor = new Map<string, number>();

/**
 * States of every followed PR. The recent listing (`gh pr list --limit 100`) only covers the newest PRs: a
 * follow of an older PR (a long review, a PR reopened weeks later) is outside it, its state stays unknown and
 * the follow was kept forever, even after the merge. Each followed PR the listing missed is read directly,
 * up to `limit` per tick, starting at `offset` in the sorted list of missed PRs and wrapping around; one
 * that cannot be read stays unknown (and is kept).
 */
export async function resolveFollowedPrStates(
  followed: readonly number[],
  listRecent: () => Map<number, string> | null | Promise<Map<number, string> | null>,
  readOne: (prNumber: number) => string | null | Promise<string | null>,
  options: { limit?: number; offset?: number } = {},
): Promise<Map<number, string> | null> {
  const limit = options.limit ?? GH_FOLLOW_DIRECT_LOOKUP_LIMIT;
  const recent = await listRecent();
  const states = new Map(recent ?? []);
  const missed = [...new Set(followed)].filter((prNumber) => !states.has(prNumber)).sort((a, b) => a - b);
  const start = missed.length > 0 ? (options.offset ?? 0) % missed.length : 0;
  const chosen = [...missed.slice(start), ...missed.slice(0, start)].slice(0, limit);
  for (const prNumber of chosen) {
    const state = await readOne(prNumber);
    if (state) states.set(prNumber, state);
  }
  return recent === null && states.size === 0 ? null : states;
}

async function defaultListPrStates(repo: string, followed: number[]): Promise<Map<number, string> | null> {
  const offset = directLookupCursor.get(repo) ?? 0;
  directLookupCursor.set(repo, offset + GH_FOLLOW_DIRECT_LOOKUP_LIMIT);
  return resolveFollowedPrStates(
    followed,
    () => defaultListRecentPrStates(repo),
    (prNumber) => defaultReadPrState(repo, prNumber),
    { offset },
  );
}

async function defaultReadPrState(repo: string, prNumber: number): Promise<string | null> {
  try {
    const raw = await runGh(["pr", "view", String(prNumber), "--repo", repo, "--json", "state"], { timeout: 15_000 });
    const parsed = JSON.parse(raw) as { state?: unknown };
    return typeof parsed.state === "string" ? parsed.state : null;
  } catch {
    // no-cause: An unreadable PR stays unknown and its follow is kept; the next tick reads it again.
    return null;
  }
}

async function defaultListRecentPrStates(repo: string): Promise<Map<number, string> | null> {
  try {
    const raw = await runGh(
      ["pr", "list", "--repo", repo, "--state", "all", "--limit", "100", "--json", "number,state"],
      { timeout: 15_000 },
    );
    const parsed = JSON.parse(raw) as Array<{ number?: number; state?: string }>;
    const states = new Map<number, string>();
    for (const item of parsed) {
      if (typeof item.number === "number" && typeof item.state === "string") states.set(item.number, item.state);
    }
    return states;
  } catch {
    // no-cause: Without the listing every followed PR is read directly or stays unknown (kept).
    return null;
  }
}

export async function runGhFollowMaintenance(deps: GhFollowMaintenanceDeps = {}): Promise<GhFollowMaintenanceResult> {
  const now = deps.now ?? (() => Date.now());
  const readPending = deps.readPending ?? readPendingGhFollows;
  const listTriggers = deps.listTriggers ?? dbListTriggers;
  const deleteTrigger = deps.deleteTrigger ?? dbDeleteTrigger;
  const updateTrigger = deps.updateTrigger ?? dbUpdateTrigger;
  const ensureFollow = deps.ensureFollow ?? ensureGhWatchFollow;
  const resolvePrNumber = deps.resolvePrNumber ?? resolvePendingPrNumber;
  const listPrStates = deps.listPrStates ?? defaultListPrStates;
  const emitRefresh = deps.emitTriggersRefresh ?? (() => nats.emit("ravi.triggers.refresh", {}));

  const result: GhFollowMaintenanceResult = {
    pendingResolved: 0,
    pendingDropped: 0,
    triggersRemoved: 0,
    triggersKept: 0,
    triggersRepaired: 0,
    watchesRemoved: 0,
    watchesEnsured: 0,
    errors: 0,
  };

  // 0. A thread close that handed its PR follows to the parent saved the intent to refresh the runner.
  //    If publishing that event failed, the runner still delivers to the closed child: publish it again.
  //    The intent is read before publishing and only that one is cleared: a close that saved a newer
  //    intent while this publish was in flight keeps its own, to be published on the next tick.
  const pendingRefresh = readTriggersRefreshPending();
  if (pendingRefresh !== null) {
    try {
      await emitRefresh();
      clearTriggersRefreshPending(pendingRefresh);
      result.refreshRepublished = true;
    } catch (error) {
      log.warn("Could not publish the pending triggers refresh; will retry on the next tick", { error });
      result.errors += 1;
    }
  }

  // 1. Pendências: `gh pr create` sem número.
  let queueAvailable = true;
  const unavailable = (error: unknown) => {
    queueAvailable = false;
    result.errors += 1;
    log.warn("Pending follow queue unavailable, suspending automatic retirement for this tick", { error });
  };
  const readQueue = () => {
    try {
      return readPending();
    } catch (error) {
      unavailable(error);
      return null;
    }
  };
  const pending = readQueue() ?? [];
  const timestamp = now();
  const active = dropExpiredPendingGhFollows(pending, timestamp);
  const stillPending = new Set<PendingGhFollow>();
  for (const entry of active) {
    let prNumber: number | null = null;
    try {
      prNumber = await resolvePrNumber(entry);
    } catch (error) {
      log.warn("Could not resolve pending PR number", { repo: entry.repo, error });
      result.errors += 1;
    }
    if (prNumber === null) {
      // Ainda não existe (ou não deu pra ver): tenta no próximo tick.
      stillPending.add(entry);
      continue;
    }
    try {
      await ensureFollow(
        {
          repo: entry.repo,
          prNumber,
          context: {
            agentId: entry.agentId,
            sessionName: entry.sessionName,
            sessionKey: entry.sessionKey,
            source: entry.source,
          },
        },
        // Registration may create a producer. Defer retirement until the queue
        // commit succeeds and all known follows are reconciled below.
        { retireWatch: () => false },
      );
      result.pendingResolved += 1;
    } catch (error) {
      log.warn("Could not create follow trigger for resolved PR", { repo: entry.repo, prNumber, error });
      stillPending.add(entry);
      result.errors += 1;
    }
  }
  // Another observation can replace the same (repo, cwd) while resolution awaits
  // GitHub. Consume only the exact expired or resolved entries from this pass.
  let remaining = pending;
  if (stillPending.size !== pending.length) {
    let lockedSnapshot: PendingGhFollow[] = [];
    try {
      const { remaining: latest, consumed } = consumePendingGhFollows(
        pending.filter((entry) => !stillPending.has(entry)),
        () => {
          lockedSnapshot = readPending();
          return lockedSnapshot;
        },
        deps.writePending,
      );
      remaining = latest;
      // A concurrent replacement can also supersede an expired observation.
      result.pendingDropped = consumed.length - dropExpiredPendingGhFollows(consumed, timestamp).length;
      if (result.pendingDropped)
        log.warn("Pending PR follows expired without registration", { count: result.pendingDropped });
    } catch (error) {
      unavailable(error);
      // A write failure cannot invalidate a successful locked read for positive repairs.
      remaining = dropExpiredPendingGhFollows(lockedSnapshot, timestamp);
    }
  }

  // 2. Triggers de PR morta.
  const triggers = listTriggers().filter((trigger) => parseGhFollowTriggerName(trigger.name ?? "") !== null);
  const removedTriggerIds = new Set<string>();
  if (triggers.length > 0) {
    const repos = new Set(triggers.map((trigger) => parseGhFollowTriggerName(trigger.name ?? "")!.repo));
    const statesByRepo = new Map<string, Map<number, string>>();
    for (const repo of repos) {
      try {
        const followed = triggers
          .map((trigger) => parseGhFollowTriggerName(trigger.name ?? ""))
          .filter((parsed): parsed is { repo: string; prNumber: number } => parsed !== null && parsed.repo === repo)
          .map((parsed) => parsed.prNumber);
        const states = await listPrStates(repo, followed);
        if (states) statesByRepo.set(repo, states);
      } catch (error) {
        log.warn("Could not list PR states", { repo, error });
        result.errors += 1;
      }
    }

    const stale = selectStaleGhFollowTriggers(triggers, statesByRepo);
    result.triggersKept = triggers.length - stale.length;
    for (const trigger of stale) {
      try {
        if (deleteTrigger(trigger.id)) {
          result.triggersRemoved += 1;
          removedTriggerIds.add(trigger.id);
        }
      } catch (error) {
        log.warn("Could not delete stale follow trigger", { triggerId: trigger.id, error });
        result.errors += 1;
      }
    }

    const alive = triggers.filter((trigger) => !removedTriggerIds.has(trigger.id));
    const filterRepairs = new Map(
      selectGhFollowFilterRepairs(alive).map(({ trigger, filter }) => [trigger.id, filter]),
    );
    const messageRepairs = new Map(
      selectGhFollowMessageRepairs(alive).map(({ trigger, message }) => [trigger.id, message]),
    );
    for (const trigger of alive) {
      try {
        const patch = { ...ghFollowDeliveryPatch(trigger), ...ghFollowReplyTargetPatch(trigger) };
        const filter = filterRepairs.get(trigger.id);
        if (filter) patch.filter = filter;
        const message = messageRepairs.get(trigger.id);
        if (message) patch.message = message;
        if (Object.keys(patch).length === 0) continue;
        updateTrigger(trigger.id, patch);
        result.triggersRepaired += 1;
      } catch (error) {
        log.warn("Could not repair follow trigger", { triggerId: trigger.id, error });
        result.errors += 1;
      }
    }
    if (stale.length > 0 || result.triggersRepaired > 0) {
      try {
        await emitRefresh();
      } catch {
        // Durable: o daemon recarrega no próximo refresh/restart.
      }
    }
  }

  // 3. Watches criados pelo follow que não têm mais acompanhamento.
  //
  // Sem isto o poller continua rodando duas chamadas `gh` por minuto para sempre
  // depois que a última PR do repo fecha: o trigger morre, o watch não.
  const inUseRepos = new Set<string>();
  for (const trigger of triggers) {
    if (removedTriggerIds.has(trigger.id)) continue;
    const parsed = parseGhFollowTriggerName(trigger.name ?? "");
    if (parsed) inUseRepos.add(parsed.repo);
  }
  // Pendência é acompanhamento em formação: o watch ainda é necessário.
  for (const entry of remaining) inUseRepos.add(entry.repo);

  // 2.5. O follow garante o próprio produtor de eventos.
  //
  // Sem isto, um trigger vivo cujo watch foi apagado (ou nunca criado, como no
  // caso do CI local) fica mudo para sempre: o follow só garantia watch na hora
  // em que nascia. Reparar aqui também é o que faz uma correção de declaração de
  // eventos chegar em acompanhamentos antigos.
  // One failed read vetoes both paths for the rest of this tick, even
  // if another process restores the queue before the next candidate.
  const retireWatch: typeof retireGhFollowWatch = (selected, eligible) =>
    queueAvailable && (deps.retireWatch ?? retireGhFollowWatch)(selected, eligible, readQueue);
  const ensureWatches = deps.ensureWatches ?? ensureFollowWatchProducer;
  for (const repo of inUseRepos) {
    try {
      const ensured = (await ensureWatches(repo, { retireWatch })) as { ciWatchId?: string | null } | undefined;
      // Criar o watch pode falhar sem lançar (o reconciliador engole o erro e
      // devolve ciWatchId nulo). Contar isso como sucesso esconderia o repo mudo.
      if (ensured && "ciWatchId" in ensured && !ensured.ciWatchId) {
        log.warn("Repo follow still has no local watch", { repo });
        result.errors += 1;
        continue;
      }
      result.watchesEnsured += 1;
    } catch (error) {
      log.warn("Could not ensure watches for followed repo", { repo, error });
      result.errors += 1;
    }
  }

  const orphans = queueAvailable
    ? selectOrphanGhFollowWatches(
        (deps.listWatches ?? (() => listWatchRecords({ status: "active", limit: 500 }).items))(),
        inUseRepos,
      )
    : [];
  for (const watch of orphans) {
    try {
      const retired = retireWatch(
        watch,
        (current, claims) =>
          !listTriggers().some(
            (trigger) => parseGhFollowTriggerName(trigger.name ?? "")?.repo === current.resourceRef,
          ) && !claims.some((entry) => entry.repo === current.resourceRef),
      );
      if (retired) result.watchesRemoved += 1;
    } catch (error) {
      log.warn("Could not remove orphan follow watch", { watchId: watch.id, error });
      result.errors += 1;
    }
  }
  if (result.watchesRemoved > 0) {
    log.info("Removed follow watches with no remaining subscription", { count: result.watchesRemoved });
  }

  if (
    result.pendingResolved ||
    result.triggersRemoved ||
    result.triggersRepaired ||
    result.watchesRemoved ||
    result.watchesEnsured > 0
  ) {
    log.info("gh follow maintenance", result as unknown as Record<string, unknown>);
  }
  return result;
}

export class GhFollowMaintenanceRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private processing = false;
  private readonly intervalMs: number;

  constructor(options: { intervalMs?: number } = {}) {
    this.intervalMs = options.intervalMs ?? resolveGhFollowMaintenanceIntervalMs();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.armTimer(5_000);
    log.info("gh follow maintenance runner started", { intervalMs: this.intervalMs });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    log.info("gh follow maintenance runner stopped");
  }

  async tick(): Promise<GhFollowMaintenanceResult> {
    if (!this.running || this.processing) {
      return {
        pendingResolved: 0,
        pendingDropped: 0,
        triggersRemoved: 0,
        triggersKept: 0,
        triggersRepaired: 0,
        watchesRemoved: 0,
        watchesEnsured: 0,
        errors: 0,
      };
    }
    this.processing = true;
    try {
      return await runGhFollowMaintenance();
    } catch (error) {
      log.error("gh follow maintenance tick failed", { error });
      return {
        pendingResolved: 0,
        pendingDropped: 0,
        triggersRemoved: 0,
        triggersKept: 0,
        triggersRepaired: 0,
        watchesRemoved: 0,
        watchesEnsured: 0,
        errors: 1,
      };
    } finally {
      this.processing = false;
      this.armTimer(this.intervalMs);
    }
  }

  private armTimer(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        void this.tick();
      },
      Math.max(1_000, delayMs),
    );
    this.timer.unref?.();
  }
}

export function resolveGhFollowMaintenanceIntervalMs(value = process.env.RAVI_GH_FOLLOW_MAINTENANCE_MS): number {
  const parsed = Number.parseInt(value?.trim() ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 10_000) return DEFAULT_INTERVAL_MS;
  return parsed;
}

let singleton: GhFollowMaintenanceRunner | null = null;

export function getGhFollowMaintenanceRunner(): GhFollowMaintenanceRunner {
  if (!singleton) singleton = new GhFollowMaintenanceRunner();
  return singleton;
}

export async function startGhFollowMaintenanceRunner(): Promise<void> {
  if (process.env.RAVI_GH_FOLLOW_ENABLED === "0") {
    log.info("gh follow maintenance disabled by RAVI_GH_FOLLOW_ENABLED=0");
    return;
  }
  await getGhFollowMaintenanceRunner().start();
}

export async function stopGhFollowMaintenanceRunner(): Promise<void> {
  if (!singleton) return;
  await singleton.stop();
}

export { addPendingGhFollow };
