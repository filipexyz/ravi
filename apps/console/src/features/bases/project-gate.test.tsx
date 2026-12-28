import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";

import { WorkspaceProvider, type Workspace } from "@/features/shell/workspace";
import { installTestDom, render, waitFor } from "@/features/widgets/test-dom";

import { BasesProjectGate } from "./project-gate";

installTestDom();

// The gate decides which project a Bases screen opens on. A member named by a view of a base reads no project,
// so the workspace's project list leaves it out; the gate must ask the Bases list instead of turning them away.

const LISTED = { id: "p-listed", orgId: "org_test", slug: "listed", name: "Listed", description: "", artifactCount: 0, members: 1, lastActive: 0 };
const MISSING = "Este projeto não existe ou você não tem acesso";

function workspace(options: { listed: boolean; bases?: boolean }) {
  return {
    organization: { id: "org_test", name: "Acme", slug: "acme", plan: "team", role: "viewer", mark: "A", color: "blue" },
    projects: options.listed ? [LISTED] : [],
    features: { byKey: { "console.bases": { enabled: options.bases ?? true, visible: true } } },
  } as unknown as Workspace;
}

type Answer = { status: number; body: unknown };
let answer: (url: string) => Answer | undefined = () => undefined;
const requests: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  requests.length = 0;
  answer = () => undefined;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const reply = answer(url);
    if (!reply) throw new TypeError("network down");
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function renderGate(options: { listed: boolean; bases?: boolean }, projectRef: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = {
    back: () => undefined,
    forward: () => undefined,
    prefetch: () => undefined,
    push: () => undefined,
    refresh: () => undefined,
    replace: () => undefined,
  } as unknown as AppRouterInstance;
  const view = await render(
    <AppRouterContext.Provider value={router}>
      <QueryClientProvider client={client}>
        <WorkspaceProvider value={workspace(options)}>
          <BasesProjectGate projectRef={projectRef}>{(project) => <p>opened {project.id} as {project.slug}</p>}</BasesProjectGate>
        </WorkspaceProvider>
      </QueryClientProvider>
    </AppRouterContext.Provider>,
  );
  return { ...view, text: () => view.container.textContent ?? "" };
}

describe("BasesProjectGate", () => {
  test("a member named by a view opens the project the workspace list leaves out", async () => {
    answer = (url) =>
      url === "/api/console/projects/p-named/bases" ? { status: 200, body: { bases: [], project: { id: "p-named", slug: "named" } } } : undefined;
    const view = await renderGate({ listed: false }, "p-named");

    await waitFor(() => view.text().includes("opened p-named as named"));
    // One read, of the Bases list: the gate asks for nothing else of a project this member cannot read.
    expect(requests).toEqual(["/api/console/projects/p-named/bases"]);
    expect(view.text()).not.toContain(MISSING);
    await view.unmount();
  });

  test("a project in the workspace list opens without asking the server", async () => {
    const view = await renderGate({ listed: true }, "listed");

    expect(view.text()).toContain("opened p-listed as listed");
    expect(requests).toEqual([]);
    await view.unmount();
  });

  test("a project no view admits this member to still reads as missing", async () => {
    answer = () => ({ status: 404, body: { error: "not_found" } });
    const view = await renderGate({ listed: false }, "p-secret");

    await waitFor(() => view.text().includes(MISSING));
    expect(view.text()).not.toContain("opened");
    await view.unmount();
  });

  test("a failed read is an error to retry, not a missing project", async () => {
    answer = () => ({ status: 500, body: { error: "server_error" } });
    const view = await renderGate({ listed: false }, "p-named");

    await waitFor(() => view.text().includes("O projeto não carregou"));
    expect(view.text()).not.toContain(MISSING);
    expect(view.text()).not.toContain("opened");
    await view.unmount();
  });

  test("with Bases off an unlisted project reads as missing without asking, and a listed one says Bases is off", async () => {
    const hidden = await renderGate({ bases: false, listed: false }, "p-named");
    expect(hidden.text()).toContain(MISSING);
    expect(requests).toEqual([]);
    await hidden.unmount();

    const off = await renderGate({ bases: false, listed: true }, "listed");
    expect(off.text()).toContain("Bases não está disponível aqui");
    expect(off.text()).not.toContain("opened");
    expect(requests).toEqual([]);
    await off.unmount();
  });
});
