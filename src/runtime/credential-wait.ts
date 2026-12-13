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
 * The waiter asks the pool locally (database reads and the same pre-selection
 * refresh a start does; no provider call) on a fixed cadence and resumes the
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
/** A resumed start that fails again does not tell the chat again within this window. */
export const RUNTIME_CREDENTIAL_WAIT_NOTICE_WINDOW_MS = 30 * 60_000;

export interface RuntimeCredentialWaitDeps {
  ownerKey?(sessionName: string): string | undefined;
  /** True while the session still holds messages to run. */
  hasHeldMessages(sessionName: string): boolean;
  /** True while a runtime for the session is live or starting: that start owns the held messages. */
  isSessionBusy(sessionName: string): boolean;
  /** Ask the pool for the same request; must not call the provider. */
  isCredentialAvailable(selection: RuntimeCredentialWaitSelection): Promise<boolean>;
  /**
   * Start the session from its held messages through normal admission.
   * "capacity_full" means the runtime pool had no slot: nothing started and the
   * held messages stay, so the wait goes on.
   */
  resume(sessionName: string): Promise<"started" | "capacity_full">;
  /**
   * Drop the held messages queued before `cutoff` (a message without a queue
   * time counts from `holdSince`) and tell whoever sent them.
   */
  expireHeldMessages(sessionName: string, input: { cutoff: number; holdSince: number }): Promise<void>;
  /** Default RETAINED_REQUEST_TTL_MS. */
  ttlMs?: number;
  recheckMs?: number;
  noticeWindowMs?: number;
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
  private readonly lastNoticeAt = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: RuntimeCredentialWaitDeps) {}

  /**
   * Hold the session until a credential is usable. Returns whether the chat
   * should be told: always for a new message from someone (`userPrompt`), and
   * for a resumed start only when the chat was not told recently.
   */
  arm(sessionName: string, selection: RuntimeCredentialWaitSelection, input: { userPrompt: boolean }): boolean {
    const now = this.now();
    const ownerKey = this.deps.ownerKey?.(sessionName);
    const noticeKey = JSON.stringify([sessionName, ownerKey]);
    if (this.waits.get(sessionName)?.ownerKey !== ownerKey) this.cancel(sessionName);
    const notify =
      input.userPrompt ||
      this.lastNoticeAt.get(noticeKey) === undefined ||
      now - this.lastNoticeAt.get(noticeKey)! >= this.noticeWindowMs();
    if (notify) this.lastNoticeAt.set(noticeKey, now);
    if (this.stopped) return notify;

    const existing = this.waits.get(sessionName);
    if (existing) {
      existing.selection = selection;
      return notify;
    }
    const state: CredentialWaitState = { ownerKey, selection, since: now, checking: false };
    this.waits.set(sessionName, state);
    this.schedule(sessionName, state);
    log.info("Session held until a runtime credential is available", {
      sessionName,
      runtimeProvider: selection.runtimeProvider,
      model: selection.model,
    });
    return notify;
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
    const current = () => {
      if (this.waits.get(sessionName) !== state) return false;
      if (this.deps.ownerKey?.(sessionName) === state.ownerKey) return true;
      this.cancel(sessionName);
      return false;
    };
    if (!current()) return "released";
    if (state.checking) return "waiting";
    state.timer = undefined;
    state.checking = true;
    let available = false;
    try {
      // Expire first, even when another start owns the session: a start that
      // consumes the held messages later must not carry ones past the deadline.
      try {
        await this.deps.expireHeldMessages(sessionName, {
          cutoff: this.now() - (this.deps.ttlMs ?? RETAINED_REQUEST_TTL_MS),
          holdSince: state.since,
        });
      } catch (error) {
        log.warn("Expiring held messages failed; checking again on the next recheck", { sessionName, error });
      }
      if (!current()) return "released";
      if (!this.deps.hasHeldMessages(sessionName) || this.deps.isSessionBusy(sessionName)) {
        // Nothing left to run, or another start owns the held messages; that
        // start holds again if it also finds the pool empty.
        this.cancel(sessionName);
        return "released";
      }
      available = await this.deps.isCredentialAvailable(state.selection);
    } catch (error) {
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
    if (this.deps.isSessionBusy(sessionName)) {
      this.cancel(sessionName);
      return "released";
    }
    this.cancel(sessionName);
    log.info("Runtime credential available again; resuming held session", {
      sessionName,
      runtimeProvider: state.selection.runtimeProvider,
      waitedMs: this.now() - state.since,
    });
    let outcome: "started" | "capacity_full";
    try {
      outcome = await this.deps.resume(sessionName);
    } catch (error) {
      log.warn("Resuming a session held for a runtime credential failed", { sessionName, error });
      return "resumed";
    }
    if (
      outcome === "capacity_full" &&
      !this.stopped &&
      !this.waits.has(sessionName) &&
      this.deps.ownerKey?.(sessionName) === state.ownerKey
    ) {
      // No runtime slot: keep holding with the same start time and ask again later.
      this.waits.set(sessionName, state);
      this.schedule(sessionName, state);
      log.info("Runtime pool full; credential-held session keeps waiting", { sessionName });
      return "waiting";
    }
    return "resumed";
  }

  private schedule(sessionName: string, state: CredentialWaitState): void {
    if (this.stopped) return;
    const timer = this.setTimer(() => {
      void this.check(sessionName);
    }, this.deps.recheckMs ?? RUNTIME_CREDENTIAL_WAIT_RECHECK_MS);
    (timer as { unref?: () => void } | undefined)?.unref?.();
    state.timer = timer;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private noticeWindowMs(): number {
    return this.deps.noticeWindowMs ?? RUNTIME_CREDENTIAL_WAIT_NOTICE_WINDOW_MS;
  }

  private setTimer(callback: () => void, ms: number): unknown {
    return this.deps.setTimer ? this.deps.setTimer(callback, ms) : setTimeout(callback, ms);
  }

  private clearTimer(timer: unknown): void {
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
}
