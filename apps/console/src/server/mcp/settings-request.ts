// The request checks of the two MCP settings routes a person changes from the Console (`PATCH /api/internal/mcp/bridges/:id`,
// the "Allow changes" switch, and `PATCH /api/internal/mcp/settings`, the skills switch), as the Console's other routes that
// grant authority do (`openConnectorRequest`): the change comes from the Console's own pages (same origin), and a change that
// expands authority (changes allowed on a bridge, skills served to MCP clients) is never made from an impersonated session.
// Turning either off only removes authority and stays open to an impersonating operator.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Capability classes on the Console endpoint; Skills).

import type { NextRequest } from "next/server";

import { isTrustedConsolePost } from "@/server/console/ravi-link-web";

export type McpSettingsRefusal = { status: 403; code: "forbidden" | "impersonation" };

/** Null when the request may go on, else the refusal to answer. */
export function mcpSettingsRequestRefusal(input: {
  request: Request;
  auth: { initialAuth?: { impersonator?: unknown } | null };
  expandsAuthority: boolean;
}): McpSettingsRefusal | null {
  // Reads only headers and the URL, which a plain Request has as well.
  if (!isTrustedConsolePost(input.request as NextRequest)) return { status: 403, code: "forbidden" };
  if (input.expandsAuthority && input.auth.initialAuth?.impersonator) return { status: 403, code: "impersonation" };
  return null;
}

/** Whether a body for the "Allow changes" switch asks for changes (`write`), before it is validated. */
export function bridgeClassesBodyExpands(body: unknown): boolean {
  const classes = body && typeof body === "object" ? (body as { allowedCapabilityClasses?: unknown }).allowedCapabilityClasses : undefined;
  return Array.isArray(classes) && classes.includes("write");
}

/** Whether a body for the organization's MCP settings turns skills on, before it is validated. */
export function orgSettingsBodyExpands(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && (body as { skillsEnabled?: unknown }).skillsEnabled === true);
}
