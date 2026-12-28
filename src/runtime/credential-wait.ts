/**
 * Sessions held because their credential pool was empty when they tried to start.
 *
 * Before this, a start that found no usable credential answered the chat with
 * an error and nothing tried again: the held messages stayed in memory until a
 * daemon restart replayed them (01/12: ~36 min with every Claude session down
 * after the weekly limit, back only after a credential was added AND the daemon
 * restarted). The pool itself is read from the database on every start, so the
 * only missing piece was someone asking again.
 *
 * The waiter asks the pool using the same pre-selection refresh as a start
 * (including a shared account check after login, never a turn) on a fixed cadence and resumes the
 * held messages once a credential is usable for the same request.
 *
 * A held message is worth running for RETAINED_REQUEST_TTL_MS (4 h, the same
 * deadline as a start refused for lack of capacity). A weekly usage limit can
 * keep the pool empty for days; a "continua" from Monday must not run by
 * itself on Thursday. Each recheck drops the messages past the deadline and
 * tells the person, through the same expiry notice capacity uses.
 */

import { logger } from "../utils/logger.js";
import type { RuntimeCredentialWaitSelection } from "./credential-unavailable.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";

const log = logger.child("runtime:credential-wait");

export const RUNTIME_CREDENTIAL_WAIT_RECHECK_MS = 60_000;
export interface RuntimeCredentialWaitDeps {
  ownerKey?(sessionName: string): string | undefined;
  /** Move held inputs to the current names of their original sessions before a sweep. */
  reconcileTargets?(name: string): void;
  /** True while the session still holds messages to run. */
  hasHeldMessages(sessionName: string): boolean;
  /** True while a runtime for the session is live or starting: that start owns the held messages. */
  isSessionBusy(sessionName: string): boolean;
  /** A busy dispatcher must confirm transfer or retain its timer. */
  transferToBusySession?(name: string, notifiedChats: Set<string>): void;
  /** Ask the pool for the same request; must not start a turn. */
  isCredentialAvailable(selection: RuntimeCredentialWaitSelection): Promise<boolean>;
  /**
   * Start the session from its held messages through normal admission.
   * "capacity_full" means the runtime pool had no slot: nothing started and the
   * held messages stay, so the wait goes on.
   */
  resume(sessionName: string): Promise<"started" | "capacity_full" | "review_deferred" | "target_changed">;
  /**
   * Drop the held messages queued at or before `cutoff` (a message without a
   * queue time counts from `holdSince`) and tell whoever sent them. Nothing
   * expires while the owner pause holds the session. Prune synchronously.
   * Return a promise only when removed messages need notification.
   */
  expireHeldMessages(
    sessionName: string,
    input: { cutoff: number; holdSince: number },
    notifiedChats: Set<string>,
  ): Promise<void> | undefined;
  /** Default RETAINED_REQUEST_TTL_MS. */
  ttlMs?: number;
  recheckMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

interface CredentialWaitState {
  ownerKey?: string;
  selection: RuntimeCredentialWaitSelection;
  since: number;
  timer?: unknown;
  checking: boolean;
}

export interface RuntimeCredentialWaitSnapshot {
  sessionName: string;
  since: number;
  selection: RuntimeCredentialWaitSelection;
}

export class RuntimeCredentialWaiter {
  private readonly waits = new Map<string, CredentialWaitState>();
  private stopped = false;

  constructor(private readonly deps: RuntimeCredentialWaitDeps) {}

  /** Schedule recovery independently of whether any conversation needs a notice. */
  arm(sessionName: string, selection: RuntimeCredentialWaitSelection, since = this.now()): void {
    if (this.stopped) return;
    // A new owner of the name never inherits the previous owner's wait.
    const ownerKey = this.deps.ownerKey?.(sessionName);
    if (this.waits.get(sessionName)?.ownerKey !== ownerKey) this.cancel(sessionName);

    const existing = this.waits.get(sessionName);
    if (existing) {
      existing.since = Math.min(existing.since, since);
      existing.selection = selection;
      return;
    }
    const state: CredentialWaitState = { ownerKey, selection, since, checking: false };
    this.waits.set(sessionName, state);
    this.schedule(sessionName, state);
    log.info("Session held until a runtime credential is available", {
      sessionName,
      runtimeProvider: selection.runtimeProvider,
      model: selection.model,
    });
  }

  get size(): number {
    return this.waits.size;
  }

  has(sessionName: string): boolean {
    return this.waits.has(sessionName);
  }

  snapshot(): RuntimeCredentialWaitSnapshot[] {
    return [...this.waits].map(([sessionName, state]) => ({
      sessionName,
      since: state.since,
      selection: { ...state.selection },
    }));
  }

  cancel(sessionName: string): void {
    const state = this.waits.get(sessionName);
    if (!state) return;
    if (state.timer !== undefined) this.clearTimer(state.timer);
    this.waits.delete(sessionName);
  }

  stop(): void {
    this.stopped = true;
    for (const sessionName of [...this.waits.keys()]) this.cancel(sessionName);
  }

  /** One recheck now (also what the timer runs). Exposed for tests and for an operator nudge. */
  async check(sessionName: string): Promise<"resumed" | "waiting" | "released"> {
    const state = this.waits.get(sessionName);
    if (!state) return "released";
    // First move held inputs to their own sessions' current names (#1503, B11): a renamed session's input follows it
    // to its own wait. Only then does a new owner of this name end the previous owner's wait here (B24).
    if (!state.checking) {
      try {
        this.deps.reconcileTargets?.(sessionName);
      } catch (error) {
        // A failed reconciliation (store busy, unreadable row) must not end the wait: keep it and recheck later.
        log.warn("Reconciling held inputs failed; checking again on the next recheck", { sessionName, error });
        if (this.waits.get(sessionName) !== state) return "released";
        if (state.timer !== undefined) this.clearTimer(state.timer);
        this.schedule(sessionName, state);
        return "waiting";
      }
      if (this.waits.get(sessionName) !== state) return "released";
    }
    const current = () => {
      if (this.waits.get(sessionName) !== state) return false;
      if (this.deps.ownerKey?.(sessionName) === state.ownerKey) return true;
      this.cancel(sessionName);
      return false;
    };
    if (!current()) return "released";
    if (state.checking) return "waiting";
    if (state.timer !== undefined) this.clearTimer(state.timer);
    state.timer = undefined;
    state.checking = true;
    const notifiedChats = new Set<string>();
    const expire = () =>
      this.deps.expireHeldMessages(
        sessionName,
        {
          cutoff: this.now() - (this.deps.ttlMs ?? RETAINED_REQUEST_TTL_MS),
          holdSince: state.since,
        },
        notifiedChats,
      );
    const busyOutcome = () => {
      if (this.deps.hasHeldMessages(sessionName) && this.deps.transferToBusySession) {
        this.deps.transferToBusySession(sessionName, notifiedChats);
        if (this.deps.hasHeldMessages(sessionName)) {
          this.schedule(sessionName, state);
          return "waiting" as const;
        }
      }
      this.cancel(sessionName);
      return "released" as const;
    };
    let available = false;
    try {
      // Expire first, even when another start owns the session: a start that
      // consumes the held messages later must not carry ones past the deadline.
      try {
        await expire();
      } catch (error) {
        log.warn("Expiring held messages failed; checking again on the next recheck", { sessionName, error });
      }
      if (!current()) return "released";
      if (!this.deps.hasHeldMessages(sessionName) || this.deps.isSessionBusy(sessionName)) {
        return busyOutcome();
      }
      const selection = state.selection;
      available = await this.deps.isCredentialAvailable(selection);
      // A sibling may expire while a notice is in flight. The last prune
      // must return synchronously, with no await before releasing the hold.
      while (available && this.waits.get(sessionName) === state && state.selection === selection) {
        this.deps.reconcileTargets?.(sessionName);
        if (this.waits.get(sessionName) !== state) return "released";
        const notice = expire();
        if (!notice) break;
        await notice;
      }
      available = available && state.selection === selection;
    } catch (error) {
      available = false;
      log.warn("Runtime credential recheck failed; waiting for the next one", { sessionName, error });
    } finally {
      state.checking = false;
    }
    if (!current()) return "released";
    if (!available) {
      this.schedule(sessionName, state);
      return "waiting";
    }
    // The pool read awaited: a new message may have started the session since.
    if (!this.deps.hasHeldMessages(sessionName) || this.deps.isSessionBusy(sessionName)) {
      return busyOutcome();
    }
    this.cancel(sessionName);
    log.info("Runtime credential available again; resuming held session", {
      sessionName,
      runtimeProvider: state.selection.runtimeProvider,
      waitedMs: this.now() - state.since,
    });
    let outcome: "started" | "capacity_full" | "review_deferred" | "target_changed";
    try {
      outcome = await this.deps.resume(sessionName);
    } catch (error) {
      log.warn("Resuming a session held for a runtime credential failed", { sessionName, error });
      return "resumed";
    }
    if (
      outcome !== "started" &&
      !this.stopped &&
      !this.waits.has(sessionName) &&
      this.deps.ownerKey?.(sessionName) === state.ownerKey
    ) {
      // No slot or no trustworthy review state: keep holding with the same start time and ask again later.
      this.waits.set(sessionName, state);
      this.schedule(sessionName, state);
      log.info("Credential-held session keeps waiting", { sessionName, outcome });
      return "waiting";
    }
    return "resumed";
  }

  private schedule(sessionName: string, state: CredentialWaitState): void {
    if (this.stopped) return;
    const timer = this.setTimer(() => {
      if (this.waits.get(sessionName) === state && state.timer === timer) void this.check(sessionName);
    }, this.deps.recheckMs ?? RUNTIME_CREDENTIAL_WAIT_RECHECK_MS);
    (timer as { unref?: () => void } | undefined)?.unref?.();
    state.timer = timer;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private setTimer(callback: () => void, ms: number): unknown {
    return this.deps.setTimer ? this.deps.setTimer(callback, ms) : setTimeout(callback, ms);
  }

  private clearTimer(timer: unknown): void {
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
}
