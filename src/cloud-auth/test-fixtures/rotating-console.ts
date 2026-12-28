/**
 * A Console that refreshes CLI logins the way the real one does
 * (ravi-console `src/server/cli/auth.ts`): every refresh rotates the refresh
 * token; the previous token sent again within the race grace answers 409
 * AUTH_PENDING; any other reuse revokes the session, and a revoked session
 * answers 401 AUTH_EXPIRED from then on.
 */
import { serve, sleep } from "bun";

export interface RotatingConsole {
  url: string;
  refreshCalls: () => number;
  revoked: () => boolean;
  currentRefreshToken: () => string;
  /** Moves the clock of the race grace (the real grace is two minutes). */
  expireRaceGrace: () => void;
  stop: () => void;
}

export function startRotatingConsole(input: {
  refreshToken: string;
  installationId: string;
  delayMs?: number;
  /** Rotates the token as usual, then answers 200 with a body that is not credentials (26/12: an unreadable answer). */
  unreadableAnswer?: boolean;
}): RotatingConsole {
  let current = input.refreshToken;
  let previous: string | null = null;
  let generation = 0;
  let revoked = false;
  let calls = 0;
  let inGrace = true;
  const server = serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/cli/auth/refresh") return new Response("not found", { status: 404 });
      calls += 1;
      const body = (await request.json()) as { refreshToken?: string };
      if (input.delayMs) await sleep(input.delayMs);
      if (revoked) return Response.json({ error: { code: "AUTH_EXPIRED" } }, { status: 401 });
      if (body.refreshToken === current) {
        previous = current;
        generation += 1;
        current = `refresh-${generation}`;
        inGrace = true;
        if (input.unreadableAnswer) {
          return new Response("<html>upstream</html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return Response.json({
          credentials: {
            accessToken: `access-${generation}`,
            refreshToken: current,
            accessTokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            localInstallation: { id: input.installationId },
          },
        });
      }
      if (body.refreshToken === previous && inGrace) {
        return Response.json(
          {
            error: {
              code: "AUTH_PENDING",
              message:
                "CLI credentials were already refreshed by another local process. Retry with the latest stored credentials.",
            },
          },
          { status: 409 },
        );
      }
      if (body.refreshToken === previous) revoked = true;
      return Response.json({ error: { code: "AUTH_EXPIRED" } }, { status: 401 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    refreshCalls: () => calls,
    revoked: () => revoked,
    currentRefreshToken: () => current,
    expireRaceGrace: () => {
      inGrace = false;
    },
    stop: () => server.stop(true),
  };
}
