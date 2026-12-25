// Console -> Pages Worker "live" notices. A notice is a hint, never a record: it says that a base, a view or a
// person's access changed, and carries no row, no value and no time. A Page that gets it reads again through the
// view it already uses, which decides what the person sees (`console/pages/live-views`).
//
// Best effort, like `chat-rooms/events.ts`: a failed or slow post is logged and dropped, never retried and never
// thrown, so it can not fail the write that caused it. The wait is bounded (`PAGES_LIVE_PUBLISH_TIMEOUT_MS`) because
// the Console has no `after()`: the write path awaits the post. With `RAVI_PAGES_LIVE_EVENTS_ORIGIN` unset nothing is
// posted and Pages keep the poll they have today.

import { getPagesResolveControlToken } from "@/server/console/pages/resolve";

/** The most a write waits for the Worker. Longer is dropped: the Page's own poll catches up. */
export const PAGES_LIVE_PUBLISH_TIMEOUT_MS = 500;

/** Bodies are `{ type, baseId | viewId | userId }` and nothing else (the Worker refuses more than 4 KiB). */
export type PagesLiveEvent =
  | { type: "changed"; baseId: string }
  | { type: "view.changed"; baseId: string; viewId: string }
  | { type: "user.revoked"; userId: string };

export type PagesLiveEventDeps = {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  token?: string | null;
  timeoutMs?: number;
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The Worker origin for live notices, or `null` when the feature is off (unset or not an http(s) URL). */
export function pagesLiveEventsOrigin(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.RAVI_PAGES_LIVE_EVENTS_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    // The control token travels in this request: plain `http:` is for a Worker on this machine only.
    if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function livePathFor(event: PagesLiveEvent): string {
  if (event.type === "user.revoked") return `/_ravi/live/internal/users/${encodeURIComponent(event.userId)}/revoked`;
  return `/_ravi/live/internal/bases/${encodeURIComponent(event.baseId)}/changed`;
}

/** Posts one notice. Resolves when the Worker answered, refused, failed or the wait ran out; it never throws. */
export async function publishPagesLiveEvent(event: PagesLiveEvent, deps: PagesLiveEventDeps = {}): Promise<void> {
  const origin = pagesLiveEventsOrigin(deps.env ?? process.env);
  if (!origin) return;
  const token = deps.token !== undefined ? deps.token : getPagesResolveControlToken();
  if (!token) return;
  const controller = new AbortController();
  const timeoutMs = deps.timeoutMs ?? PAGES_LIVE_PUBLISH_TIMEOUT_MS;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The wait ends at the deadline whether or not the transport reacts to the abort: a fetch that ignores its signal
  // can not hold a write past `timeoutMs`.
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      if (settled) return resolve();
      settled = true;
      controller.abort();
      console.warn("Pages live notice could not be sent", { type: event.type, error: "AbortError" });
      resolve();
    }, timeoutMs);
  });
  const send = (async () => {
    try {
      const response = await (deps.fetch ?? fetch)(`${origin}${livePathFor(event)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(event),
        // The token goes to the configured origin and nowhere else: a redirect is a failure, not a hop.
        redirect: "error",
        signal: controller.signal,
      });
      if (!settled && !response.ok) console.warn("Pages live notice was not accepted", { type: event.type, status: response.status });
    } catch (error) {
      if (!settled) console.warn("Pages live notice could not be sent", { type: event.type, error: error instanceof Error ? error.name : "error" });
    } finally {
      settled = true;
    }
  })();
  await Promise.race([send, deadline]);
  clearTimeout(timer);
}

/** One notice per committed transaction: a batch of 500 rows is one call. Call it after `db.transaction` returned. */
export function publishBaseChanged(baseId: string, deps?: PagesLiveEventDeps): Promise<void> {
  return publishPagesLiveEvent({ type: "changed", baseId }, deps);
}

/** A view was edited or archived: sockets of that view close and the Page opens again against the new view. */
export function publishViewChanged(input: { baseId: string; viewId: string }, deps?: PagesLiveEventDeps): Promise<void> {
  return publishPagesLiveEvent({ type: "view.changed", baseId: input.baseId, viewId: input.viewId }, deps);
}

/** A person lost, or may have lost, what a live socket was opened for: the Worker closes every socket of that person. */
export function publishUserRevoked(userId: string, deps?: PagesLiveEventDeps): Promise<void> {
  return publishPagesLiveEvent({ type: "user.revoked", userId }, deps);
}
