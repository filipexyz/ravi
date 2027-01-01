import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { isPublicAuthPath } from "./public-paths";

/** Every `route.ts` under a folder of `src/app`, as the URL path Next serves it at. */
function routePaths(appFolder: string): string[] {
  // Resolved from this file, so the test reads the same routes whatever the working directory is.
  const root = join(import.meta.dir, "..", "..", "app");
  const found: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === "route.ts") found.push(`/${relative(root, folder).split(sep).join("/")}`);
    }
  };
  walk(join(root, appFolder));
  return found.sort();
}

describe("public auth paths", () => {
  test("keeps the cloud agents cron tick outside browser auth redirects, and only that exact path", () => {
    expect(isPublicAuthPath("/api/internal/cloud-agents/tick")).toBe(true);
    expect(isPublicAuthPath("/api/internal/cloud-agents/tick/")).toBe(false);
    expect(isPublicAuthPath("/api/internal/cloud-agents/tick/extra")).toBe(false);
    expect(isPublicAuthPath("/api/internal/cloud-agents")).toBe(false);
    expect(isPublicAuthPath("/api/internal/cloud-agents/other")).toBe(false);
    expect(routePaths("api/internal/cloud-agents")).toEqual(["/api/internal/cloud-agents/tick"]);
  });

  test("keeps browser auth routes public", () => {
    expect(isPublicAuthPath("/login")).toBe(true);
    expect(isPublicAuthPath("/callback")).toBe(true);
  });

  test("keeps CLI API routes outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/cli/auth/config")).toBe(true);
    expect(isPublicAuthPath("/api/cli/me")).toBe(true);
    expect(isPublicAuthPath("/api/cli/link")).toBe(true);
    expect(isPublicAuthPath("/api/cli/link/unlink")).toBe(true);
  });

  test("keeps the Pages Worker endpoints outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/pages/auth/optional")).toBe(true);
    expect(isPublicAuthPath("/api/public/pages/viewer-assertions/jwks")).toBe(true);
    expect(isPublicAuthPath("/api/public/pages/mcp-uploads/rpu1.a.b")).toBe(true);
    expect(isPublicAuthPath("/api/public/pages/other")).toBe(false);
    expect(isPublicAuthPath("/api/internal/pages/resolve")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/auth/claim")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/operator/comments")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/operator/password")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/operator/releases")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/operator/visibility")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/connectors/catalog")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/connectors/exec")).toBe(true);
    expect(isPublicAuthPath("/api/internal/salas/connect")).toBe(true);
    expect(isPublicAuthPath("/api/internal/salas/rooms/check")).toBe(true);
    expect(isPublicAuthPath("/api/internal/salas/rooms/report")).toBe(true);
    expect(isPublicAuthPath("/api/internal/salas/rooms/reconcile")).toBe(true);
    expect(isPublicAuthPath("/api/internal/salas/x")).toBe(false);
    expect(isPublicAuthPath("/api/internal/salas/rooms")).toBe(false);
    expect(isPublicAuthPath("/api/internal/salas/rooms/check/x")).toBe(false);
    expect(isPublicAuthPath("/api/internal/salas/connect/x")).toBe(false);
    expect(isPublicAuthPath("/api/internal/pages/live/open")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/live")).toBe(false);
    expect(isPublicAuthPath("/api/internal/pages/live/other")).toBe(false);
    expect(isPublicAuthPath("/api/internal/pages/password/verify")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/preview")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/chat/session")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/chat/close")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/chat/rooms/open")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/chat/rooms/messages/send")).toBe(true);
    expect(isPublicAuthPath("/api/internal/pages/chat/rooms")).toBe(false);
    expect(isPublicAuthPath("/api/internal/mcp/console/tools/list")).toBe(true);
    expect(isPublicAuthPath("/api/internal/mcp/console/tools/call")).toBe(true);
    for (const path of ["tasks/get", "tasks/update", "tasks/cancel", "skills/list", "skills/get", "skills/read"]) {
      expect(isPublicAuthPath(`/api/internal/mcp/console/${path}`)).toBe(true);
    }
    expect(isPublicAuthPath("/api/internal/mcp/console/tasks")).toBe(false);
    expect(isPublicAuthPath("/api/internal/mcp/bridges/list")).toBe(false);
    expect(isPublicAuthPath("/.well-known/workflow/v1/flow")).toBe(true);
    expect(isPublicAuthPath("/api/internal/usage/events")).toBe(true);
  });

  test("keeps the Ravi provider sandbox callbacks outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/cloud-agents/ravi-provider/sessions/0f8fad5b-d9cb-469f-a165-70867728950e/events")).toBe(true);
    expect(isPublicAuthPath("/api/cloud-agents/ravi-provider/sessions/0f8fad5b-d9cb-469f-a165-70867728950e/inbox")).toBe(true);
    expect(isPublicAuthPath("/api/cloud-agents/agents")).toBe(false);
  });

  test("keeps the Mail Worker endpoints outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/internal/mail/routes/resolve")).toBe(true);
    expect(isPublicAuthPath("/api/internal/mail/messages/ingest")).toBe(true);
  });

  test("keeps the Event Plane control endpoint outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/internal/event-plane")).toBe(true);
    expect(isPublicAuthPath("/api/internal/event-plane/desired-state")).toBe(true);
    expect(isPublicAuthPath("/api/internal/event-plane/cells/register")).toBe(true);
  });

  test("keeps runtime-control endpoints outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/internal/runtime")).toBe(true);
    expect(isPublicAuthPath("/api/internal/runtime/operations/claim")).toBe(true);
    expect(isPublicAuthPath("/api/internal/runtime/operations/report")).toBe(true);
    expect(isPublicAuthPath("/api/internal/runtime/bootstrap/issue")).toBe(true);
  });

  test("keeps the GitHub watch webhook outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/internal/watches/github/webhook")).toBe(true);
  });

  test("keeps the payment webhook outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/internal/billing/asaas/webhook")).toBe(true);
    expect(isPublicAuthPath("/api/console/billing")).toBe(false);
  });

  test("keeps the cloud agents provider webhook outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/cloud-agents/webhooks/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde")).toBe(true);
    expect(isPublicAuthPath("/api/cloud-agents/webhooks")).toBe(false);
    expect(isPublicAuthPath("/api/cloud-agents/webhooks/token/extra")).toBe(false);
    expect(isPublicAuthPath("/api/cloud-agents/other")).toBe(false);
    expect(isPublicAuthPath("/api/console/cloud-agents/runs")).toBe(false);
  });

  test("keeps the admin namespace outside browser auth redirects", () => {
    expect(isPublicAuthPath("/api/internal/admin")).toBe(true);
    expect(isPublicAuthPath("/api/internal/admin/diagnose")).toBe(true);
    expect(isPublicAuthPath("/api/internal/admin/memberships/link")).toBe(true);
  });

  test("does not expose console APIs through the auth proxy", () => {
    expect(isPublicAuthPath("/api/console/projects")).toBe(false);
    expect(isPublicAuthPath("/api/pages/auth/start")).toBe(false);
    expect(isPublicAuthPath("/api/internal/pages/other")).toBe(false);
    expect(isPublicAuthPath("/api/internal/mail/other")).toBe(false);
    expect(isPublicAuthPath("/api/internal/runtime-other")).toBe(false);
    expect(isPublicAuthPath("/api/internal/events")).toBe(false);
    expect(isPublicAuthPath("/api/internal/watches/github/other")).toBe(false);
    expect(isPublicAuthPath("/api/internal/usage/other")).toBe(false);
    expect(isPublicAuthPath("/projects")).toBe(false);
  });

  test("keeps every route the MCP Worker calls (all of api/internal/mcp/console) outside browser auth redirects", () => {
    // The Worker signs its calls with HMAC and never has a session: a route missing here answers it with a sign-in redirect.
    const paths = routePaths("api/internal/mcp/console");
    expect(paths.length).toBeGreaterThanOrEqual(8);
    for (const path of paths) expect([path, isPublicAuthPath(path)]).toEqual([path, true]);
  });
});
