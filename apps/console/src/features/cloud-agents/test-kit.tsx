// Shared set-up for the cloud agents screen tests: a workspace, a query
// client, an app router that records pushes, and a fetch that answers the
// Console routes a test lists. Unlisted routes fail like a dropped network.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { ReactNode } from "react";

import { WorkspaceProvider, type Workspace } from "@/features/shell/workspace";
import { render } from "@/features/widgets/test-dom";
import type { CloudAgent, CloudRun } from "@/server/console/cloud-agents/types";

export const PROJECT = { id: "p1", orgId: "org_test", slug: "acme-site", name: "Site", description: "", artifactCount: 0, members: 1, lastActive: 0 };

export function workspace(role: "owner" | "admin" | "developer" | "viewer" = "developer") {
  return {
    organization: { id: "org_test", name: "Acme", slug: "acme", plan: "team", role, mark: "A", color: "blue" },
    projects: [PROJECT],
    features: { byKey: { "console.cloud_agents": { enabled: true, visible: true } } },
  } as unknown as Workspace;
}

export type Answer = { status: number; body: unknown };
export type Route = (method: string, url: string, body: unknown) => Answer | undefined;
export type Sent = { method: string; url: string; body: unknown };

/** The availability every screen reads first. */
export function availability(options: { canWrite?: boolean; canManageKey?: boolean; viewerId?: string } = {}): Route {
  return (_method, url) =>
    url.endsWith("/cloud-agents/availability")
      ? {
          status: 200,
          body: {
            availability: { state: "available", canWrite: options.canWrite ?? true, canManageKey: options.canManageKey ?? false },
            viewerId: options.viewerId ?? "u1",
          },
        }
      : undefined;
}

export const missingRoute: Answer = { status: 404, body: { error: "not_found", message: "Unknown cloud agents route." } };

/**
 * Answers requests whose URL contains `part` (and whose method is `method`, when given)
 * with `reply`: a body, or a function of what was sent that returns one.
 */
export function route(part: string, reply: unknown, options: { method?: string; status?: number } = {}): Route {
  return (method, url, body) => {
    if (options.method && method !== options.method) return undefined;
    if (!url.includes(part)) return undefined;
    const value = typeof reply === "function" ? (reply as (sent: Sent) => unknown)({ method, url, body }) : reply;
    return { status: options.status ?? 200, body: value };
  };
}

/** The routes every cloud agents screen reads: availability, the key, the org settings and the project's agents. */
export function baseRoutes(options: {
  agents?: () => CloudAgent[];
  canManageKey?: boolean;
  canWrite?: boolean;
  settings?: unknown;
  viewerId?: string;
} = {}): Route[] {
  return [
    availability(options),
    route("/cloud-agents/credential", { credential: { provider: "anthropic", configured: true, keyHint: "AbCd", status: "active", verifiedAt: null, monthlyAlertUsd: null, monthCostUsd: 0 } }, { method: "GET" }),
    options.settings === undefined
      ? (_method, url) => (url.endsWith("/cloud-agents/settings") ? missingRoute : undefined)
      : route("/cloud-agents/settings", { settings: options.settings }, { method: "GET" }),
    route("/cloud-agents/agents?project=", () => ({ agents: options.agents?.() ?? [AGENT] })),
    route("/cloud-agents/library-agents?project=", { agents: [] }),
  ];
}

/** Replaces fetch with `routes`, tried in order; returns what was sent and a restore function. */
export function fakeFetch(routes: Route[]) {
  const sent: Sent[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, url, body });
    for (const route of routes) {
      const reply = route(method, url, body);
      if (reply) return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
    }
    throw new TypeError("network down");
  }) as typeof fetch;
  return { sent, restore: () => (globalThis.fetch = real), posts: () => sent.filter((request) => request.method === "POST") };
}

export async function renderCloud(node: ReactNode, role: Parameters<typeof workspace>[0] = "developer") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pushed: string[] = [];
  const router = {
    back: () => undefined,
    forward: () => undefined,
    prefetch: () => undefined,
    push: (href: string) => void pushed.push(href),
    refresh: () => undefined,
    replace: (href: string) => void pushed.push(href),
  } as unknown as AppRouterInstance;
  const view = await render(
    <AppRouterContext.Provider value={router}>
      <QueryClientProvider client={client}>
        <WorkspaceProvider value={workspace(role)}>{node}</WorkspaceProvider>
      </QueryClientProvider>
    </AppRouterContext.Provider>,
  );
  const text = () => view.container.textContent ?? "";
  const all = (selector: string) => Array.from(document.querySelectorAll(selector));
  // Dialogs render in the page, so look everywhere in the document.
  const button = (label: string) => all("button").find((element) => element.textContent?.trim() === label) ?? null;
  const field = (label: string) => {
    const element = all("label").find((item) => item.textContent?.trim().startsWith(label));
    const id = element?.getAttribute("for");
    return id ? document.getElementById(id) : null;
  };
  const pageText = () => document.body.textContent ?? "";
  /** A button inside an open dialog or drawer, where a page button may carry the same label. */
  const dialogButton = (label: string) => all("dialog button").find((element) => element.textContent?.trim() === label) ?? null;
  /** A menu item, whose text also holds its description. */
  const menuItem = (label: string) => all("[role=menuitem]").find((element) => element.textContent?.trim().startsWith(label)) ?? null;
  return { ...view, client, pushed, text, pageText, button, dialogButton, field, menuItem };
}

export const AGENT: CloudAgent = {
  id: "a1",
  projectId: "p1",
  name: "reporter",
  library: { itemId: "li1", slug: "reporter", scope: "org", version: 3 },
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  status: "ready",
  deployedAt: "2026-10-19T09:00:00Z",
  deployedBy: { id: "u1", name: "Luis" },
  lastError: null,
  config: {
    budgetUsd: 5,
    networking: "limited",
    webSearch: false,
    writes: "ask",
    raviMcp: true,
    mcpServers: [],
    repositories: [],
    schedule: null,
    office: [],
    web: { search: false, fetch: false, allowedDomains: [], blockedDomains: [] },
    askHuman: true,
    workflows: false,
    secrets: [],
    memory: null,
    outcome: null,
    placement: "cloud",
    provider: "anthropic",
  },
  manifest: { hash: "h1", approved: true, approvedAt: "2026-10-19T09:00:00Z", approvedBy: { id: "u1", name: "Luis" }, value: null },
  cap: { monthlyCapUsd: null, monthSpentUsd: 1.5, pausedAt: null, pausedReason: null },
  placementInstallationId: null,
  catalogEntryId: null,
};

export const RUN: CloudRun = {
  id: "11111111-1111-4111-8111-111111111111",
  agentId: "a1",
  agentName: "reporter",
  projectId: "p1",
  status: "waiting_approval",
  trigger: "manual",
  actor: { id: "u1", name: "Luis" },
  prompt: "Write the weekly report.",
  result: null,
  budgetUsd: 5,
  costUsd: 0.42,
  runningSeconds: 75,
  tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0 },
  approvals: [],
  outputs: [],
  questions: [],
  delivery: null,
  deliveredAt: null,
  files: [],
  outcome: null,
  threadKey: null,
  triggerId: null,
  billingMode: "byok",
  chargedBrl: null,
  costBrl: null,
  startedAt: "2026-10-19T09:59:00Z",
  endedAt: null,
  hardEndAt: "2026-10-20T09:59:00Z",
  error: null,
  origin: null,
  url: "https://console.ravi.bot/acme/p/p1/cloud/runs/11111111-1111-4111-8111-111111111111",
};
