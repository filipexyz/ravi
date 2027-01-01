const UNAUTHENTICATED_PATHS = ["/login", "/sign-in", "/sign-up", "/callback", "/logout"] as const;

export function isPublicAuthPath(pathname: string) {
  return (
    UNAUTHENTICATED_PATHS.includes(pathname as (typeof UNAUTHENTICATED_PATHS)[number]) ||
    isCliApiPath(pathname) ||
    isInternalWorkerApiPath(pathname) ||
    isAdminApiPath(pathname) ||
    isProviderWebhookPath(pathname) ||
    // Ravi provider sandboxes call back with their session token, not a browser session.
    pathname.startsWith("/api/cloud-agents/ravi-provider/") ||
    // Vercel Workflow's generated routes, invoked by Vercel's queue, not by browsers.
    pathname.startsWith("/.well-known/workflow/")
  );
}

function isCliApiPath(pathname: string) {
  return pathname === "/api/cli" || pathname.startsWith("/api/cli/");
}

function isInternalWorkerApiPath(pathname: string) {
  return (
    pathname === "/api/pages/auth/optional" ||
    pathname === "/api/public/pages/viewer-assertions/jwks" ||
    // Upload links of MCP ravi.pages.ship previews: the signed link is the credential.
    pathname.startsWith("/api/public/pages/mcp-uploads/") ||
    pathname === "/api/internal/pages/resolve" ||
    pathname === "/api/internal/pages/auth/claim" ||
    pathname === "/api/internal/pages/operator/comments" ||
    pathname === "/api/internal/pages/operator/password" ||
    pathname === "/api/internal/pages/operator/releases" ||
    pathname === "/api/internal/pages/operator/visibility" ||
    pathname === "/api/internal/pages/connectors/catalog" ||
    pathname === "/api/internal/pages/connectors/exec" ||
    // Salas media connect: the Pages Worker calls it with the Pages control token.
    pathname === "/api/internal/salas/connect" ||
    // Salas room re-checks, run reports and startup reconcile: the room host signs each call with its own
    // Ed25519 identity.
    pathname === "/api/internal/salas/rooms/check" ||
    pathname === "/api/internal/salas/rooms/report" ||
    pathname === "/api/internal/salas/rooms/reconcile" ||
    // Live views: the Pages Worker asks before it opens a socket, with the Pages control token.
    pathname === "/api/internal/pages/live/open" ||
    pathname === "/api/internal/pages/password/verify" ||
    pathname === "/api/internal/pages/preview" ||
    pathname === "/api/internal/pages/chat/session" ||
    pathname === "/api/internal/pages/chat/close" ||
    // Text chat rooms: the Pages Worker calls these with the Pages control token.
    pathname.startsWith("/api/internal/pages/chat/rooms/") ||
    // Console mode of mcp.ravi.so: HMAC-signed by the MCP Worker, which has no browser session.
    pathname === "/api/internal/mcp/console/tools/list" ||
    pathname === "/api/internal/mcp/console/tools/call" ||
    pathname === "/api/internal/mcp/console/tasks/get" ||
    pathname === "/api/internal/mcp/console/tasks/update" ||
    pathname === "/api/internal/mcp/console/tasks/cancel" ||
    pathname === "/api/internal/mcp/console/skills/list" ||
    pathname === "/api/internal/mcp/console/skills/get" ||
    pathname === "/api/internal/mcp/console/skills/read" ||
    pathname === "/api/internal/mail/routes/resolve" ||
    pathname === "/api/internal/mail/messages/ingest" ||
    pathname === "/api/internal/runtime" ||
    pathname.startsWith("/api/internal/runtime/") ||
    pathname === "/api/internal/event-plane" ||
    pathname.startsWith("/api/internal/event-plane/") ||
    pathname === "/api/internal/watches/github/webhook" ||
    pathname === "/api/internal/meetings/recall/webhook" ||
    pathname === "/api/internal/billing/asaas/webhook" ||
    // The cloud agents cron tick: GET is authenticated by CRON_SECRET and POST by the admin token, inside the route.
    pathname === "/api/internal/cloud-agents/tick" ||
    pathname === "/api/internal/usage/events"
  );
}

/** Cloud agents provider webhooks: signed by the provider, one path token per organization. */
function isProviderWebhookPath(pathname: string) {
  return /^\/api\/cloud-agents\/webhooks\/[^/]+$/.test(pathname);
}

function isAdminApiPath(pathname: string) {
  return pathname === "/api/internal/admin" || pathname.startsWith("/api/internal/admin/");
}
