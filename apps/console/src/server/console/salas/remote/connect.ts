// Media connect, Console side. The Pages worker forwards the Page's POST with the site host, origin and cookie.
// Everything that needs the database or the cookie happens here; the room host only receives the verified caller
// and the strict `{requestId, runId, admissionId}` body, and answers with the signaling ticket.
import { pagesPrivateAuthRepositoryForDb, verifyPagesSessionForSite, findPagesSessionByToken, isOwnMemberPagesSession }
  from "@/server/console/pages/auth";
import { getPagesConnectorCatalog } from "@/server/console/pages/connectors/host";
import { effectiveVisibility, resolvePagesRoute } from "@/server/console/pages/resolve";
import { originMatchesRequestHost } from "@/server/console/pages/viewer-assertions/audience";
import { salasCallerForPagesViewer } from "@/server/console/salas/context";
import { roomPickup } from "@/shared/salas/contract";
import type { remoteSalasRoomsFor } from "./client";

/** Media connects per minute: one viewer session on one site, and one site. */
export const SALAS_CONNECT_LIMITS = { session: 30, site: 300, windowMs: 60_000 } as const;

type Envelope = { host: string; origin: string; pagesSession: string; requestId: string };
const ENTER = "ravi.salas.rooms.enter";

export async function connectSalasMedia(rooms: NonNullable<ReturnType<typeof remoteSalasRoomsFor>>,
  { host, origin, pagesSession, requestId }: Envelope, body: unknown): Promise<{ status: 200 | 403 | 503; ticket?: unknown }> {
  const input = roomPickup.safeParse(body);
  if (!input.success || !pagesSession || !requestId || origin !== "https://" + host ||
      !originMatchesRequestHost(origin, host)) return { status: 403 };
  try {
    const route = await resolvePagesRoute({ input: {
      host, path: "/salas/" + input.data.requestId, method: "GET", pagesSession, requestId,
    } });
    if (route.status !== "ok" || route.route.path !== "/salas" || route.route.matchType !== "spa" ||
        effectiveVisibility(route.site.visibility, route.route.visibility) !== "private" ||
        route.object.path !== route.artifact.entrypoint) return { status: 403 };
    const repository = pagesPrivateAuthRepositoryForDb();
    const site = await repository.findSiteByHost(host);
    if (!site || site.status !== "active" || site.id !== route.site.id ||
        site.projectId !== route.site.projectId || site.organizationId !== route.site.organizationId) return { status: 403 };
    const active = await getPagesConnectorCatalog({ host, pagesSession, requestId, query: { ids: ENTER } },
      { salasRooms: rooms });
    if (active.siteId !== site.id || active.projectId !== site.projectId || active.releaseId !== route.release.id ||
        !active.actions.some((a) => a.id === ENTER && a.revision === 1 && a.executable)) return { status: 403 };
    const auth = { host, site, repository, requestId, sessionToken: pagesSession };
    const workspace = await verifyPagesSessionForSite(auth);
    const session = await findPagesSessionByToken(auth);
    if (!workspace || !session || !session.projectId || !session.organizationId || !isOwnMemberPagesSession(session) ||
        session.userId !== workspace.user.id || session.siteId !== site.id ||
        session.projectId !== site.projectId || session.organizationId !== site.organizationId ||
        session.issuedForHost !== host) return { status: 403 };
    const viewer = salasCallerForPagesViewer({
      organizationId: session.organizationId, projectId: session.projectId, siteId: session.siteId,
      userId: session.userId, pagesSessionId: session.id, requestId,
    });
    const ticket = mediaTicket(await rooms.seat(viewer, input.data), input.data.runId, rooms.mediaUrl);
    return ticket ? { status: 200, ticket } : { status: 503 };
  } catch {
    // Admission details and private host frames never reach the Page.
    return { status: 503 };
  }
}

/** The signaling ticket the Page may receive: this run, the configured WSS origin only, every field present. */
export function mediaTicket(value: unknown, runId: string, mediaUrl: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const t = value as Record<string, unknown>;
  const text = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 4096;
  if (t.runId !== runId || t.url !== mediaUrl || !text(t.participantId) || !text(t.connectionId) ||
      !text(t.token) || !text(t.mix) || t.mix === t.connectionId || (t.mode !== "livre" && t.mode !== "dirigido")) return null;
  const { participantId, connectionId, url, token, mix, mode } = t;
  return { runId, participantId, connectionId, url, token, mix, mode };
}
