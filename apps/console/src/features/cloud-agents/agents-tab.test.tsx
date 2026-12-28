import { afterEach, describe, expect, test } from "bun:test";

import { act, click, installTestDom, type, waitFor } from "@/features/widgets/test-dom";
import type { CloudAgent, CloudManifest } from "@/server/console/cloud-agents/types";

import { CloudAgentsScreen, runBlocker } from "./agents-tab";
import { RunDialog } from "./run-dialog";
import { AGENT, baseRoutes, fakeFetch, missingRoute, renderCloud, route, RUN, type Route } from "./test-kit";

installTestDom();

const MB = 1024 * 1024;

const MANIFEST: CloudManifest = {
  model: "claude-sonnet-4-6",
  provider: "anthropic",
  placement: "cloud",
  writes: "ask",
  networking: "limited",
  allowedHosts: [],
  mcpServers: [],
  raviOps: ["bases"],
  secrets: ["STRIPE_API_KEY", "HUBSPOT_TOKEN"],
  repositories: [],
  memory: null,
  office: [],
  web: { search: false, fetch: false, allowedDomains: [], blockedDomains: [] },
  askHuman: true,
  workflows: false,
};

const PENDING: CloudAgent = {
  ...AGENT,
  status: "awaiting_approval",
  catalogEntryId: "e1",
  config: { ...AGENT.config, secrets: ["STRIPE_API_KEY", "HUBSPOT_TOKEN"] },
  manifest: { hash: "h2", approved: false, approvedAt: null, approvedBy: null, value: MANIFEST },
};

const HUBSPOT = {
  id: "s1",
  projectId: "p1",
  name: "HUBSPOT_TOKEN",
  valueHint: "9f2a",
  allowedHosts: ["api.hubapi.com"],
  updatedAt: "2026-10-19T09:00:00Z",
  updatedBy: { id: "u1", name: "Luis" },
  lastUsedAt: null,
};

let restore = () => {};
afterEach(() => restore());

async function renderAgents(routes: Route[]) {
  const fake = fakeFetch(routes);
  restore = fake.restore;
  const view = await renderCloud(<CloudAgentsScreen projectId="p1" />);
  return { ...view, fake };
}

async function done(view: { client: { cancelQueries: () => Promise<void> }; unmount: () => Promise<void> }) {
  await act(() => view.client.cancelQueries());
  await view.unmount();
}

/** The row's own button, which opens the agent's details. */
function openRow(container: HTMLElement) {
  return click(container.querySelector("li > button"));
}

describe("cloud agents list and details", () => {
  test("an agent awaiting approval can't run; an admin reads what it can do, sees the missing secret and approves", async () => {
    let agent = PENDING;
    const view = await renderAgents([
      ...baseRoutes({ agents: () => [agent], canManageKey: true }),
      route("/cloud-agents/secrets?project=", { secrets: [HUBSPOT] }),
      route(
        "/cloud-agents/agents/a1/approve",
        () => {
          agent = { ...PENDING, status: "ready", manifest: { ...PENDING.manifest, approved: true, approvedBy: { id: "u1", name: "Luis" } } };
          return { agent };
        },
        { method: "POST" },
      ),
    ]);
    await waitFor(() => view.text().includes("Awaiting approval"));
    expect(view.button("Run")).toBeNull();
    await click(view.button("Review"));
    await waitFor(() => view.text().includes("Approve what it can do"));
    expect(view.text()).toContain("It came from the catalog.");
    expect(view.text()).toContain("Asks a person before it changes anything through Ravi's tools.");
    expect(view.text()).toContain("Uses the secrets STRIPE_API_KEY");
    await waitFor(() => view.text().includes("Missing"));
    const needed = view.container.querySelector('[aria-label="Secrets reporter needs"]')?.textContent ?? "";
    expect(needed).toContain("STRIPE_API_KEYMissing");
    expect(needed).toContain("HUBSPOT_TOKENSet");
    expect(view.text()).toContain("A run can't start until this secret is set.");

    await click(view.button("Approve what it can do"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.url).toEndWith("/api/console/cloud-agents/agents/a1/approve");
    await waitFor(() => view.dialogButton("Run") !== null);
    expect(view.text()).toContain("Approved by Luis");
    await done(view);
  });

  test("someone who isn't an admin is told who approves, and gets no approve button", async () => {
    const view = await renderAgents([...baseRoutes({ agents: () => [PENDING] }), route("/cloud-agents/secrets?project=", { secrets: [] })]);
    await waitFor(() => view.text().includes("Awaiting approval"));
    expect(view.button("Review")).toBeNull();
    expect(view.button("Run")).toBeNull();
    await openRow(view.container);
    await waitFor(() => view.text().includes("an owner or admin approves exactly this"));
    expect(view.button("Approve what it can do")).toBeNull();
    expect(view.field("Cap in US$ per month")).toBeNull();
    expect(view.button("Reset memory")).toBeNull();
    await done(view);
  });

  test("a paused agent can't run; the cap is checked before it's saved", async () => {
    const paused: CloudAgent = { ...AGENT, cap: { monthlyCapUsd: 10, monthSpentUsd: 10.2, pausedAt: "2026-10-20T00:00:00Z", pausedReason: null } };
    expect(runBlocker(paused)).toBe("It reached its monthly cap.");
    expect(runBlocker(AGENT)).toBeNull();
    const view = await renderAgents([
      ...baseRoutes({ agents: () => [paused], canManageKey: true }),
      route("/cloud-agents/agents/a1/cap", (sent: { body: unknown }) => ({ agent: { ...paused, cap: { ...paused.cap, ...(sent.body as object), pausedAt: null } } }), {
        method: "POST",
      }),
    ]);
    await waitFor(() => view.text().includes("Paused"));
    expect(view.text()).toContain("US$ 10.20 of US$ 10.00 this month");
    expect(view.button("Run")).toBeNull();
    await openRow(view.container);
    await waitFor(() => view.text().includes("Paused for the rest of the month"));
    expect(view.text()).toContain("or until you raise its cap below.");

    await type(view.field("Cap in US$ per month"), "abc");
    await click(view.button("Save cap"));
    expect(view.text()).toContain("An amount in US$ above 0, or empty for no cap.");
    expect(view.fake.posts()).toHaveLength(0);
    await type(view.field("Cap in US$ per month"), "50");
    await click(view.button("Save cap"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]).toMatchObject({ url: expect.stringContaining("/agents/a1/cap"), body: { monthlyCapUsd: 50 } });
    await done(view);
  });

  test("an agent on a machine shows its worker, and resetting its memory asks first", async () => {
    const onMachine: CloudAgent = {
      ...AGENT,
      placementInstallationId: "inst_12345678abcdef",
      config: { ...AGENT.config, placement: "installation", memory: "person" },
    };
    const view = await renderAgents([
      ...baseRoutes({ agents: () => [onMachine], canManageKey: true }),
      route("/cloud-agents/workers?project=", {
        workers: [
          {
            id: "w1",
            agentId: "a1",
            agentName: "reporter",
            projectId: "p1",
            installationId: "inst_12345678abcdef",
            providerEnvironmentId: "env_1",
            status: "offline",
            lastSeenAt: "2026-10-19T09:00:00Z",
            lastError: "The machine stopped answering.",
          },
        ],
      }),
      route("/cloud-agents/agents/a1/memory/reset", { reset: true }, { method: "POST" }),
    ]);
    await waitFor(() => view.text().includes("reporter"));
    await openRow(view.container);
    await waitFor(() => view.text().includes("Offline"));
    expect(view.text()).toContain("inst_123");
    expect(view.text()).toContain("Runs can't start until Ravi runs on that machine again.");
    expect(view.text()).toContain("The machine stopped answering.");
    expect(view.text()).toContain("It keeps a separate memory for each person it acts for");

    await click(view.button("Reset memory"));
    await waitFor(() => view.text().includes("Reset reporter's memory?"));
    expect(view.fake.posts()).toHaveLength(0);
    // The confirmation is a dialog inside the drawer: take the innermost one.
    const confirm = Array.from(view.container.querySelectorAll("dialog"))
      .filter((dialog) => dialog.textContent?.includes("Reset reporter's memory?"))
      .at(-1)
      ?.querySelectorAll("button");
    await click(Array.from(confirm ?? []).find((button) => button.textContent?.trim() === "Reset memory"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.url).toEndWith("/agents/a1/memory/reset");
    await done(view);
  });

  test("a Console without the workers route says how to start the worker", async () => {
    const onMachine: CloudAgent = { ...AGENT, config: { ...AGENT.config, placement: "installation" } };
    const view = await renderAgents([
      ...baseRoutes({ agents: () => [onMachine] }),
      (_method, url) => (url.includes("/cloud-agents/workers") ? missingRoute : undefined),
    ]);
    await waitFor(() => view.text().includes("reporter"));
    await openRow(view.container);
    await waitFor(() => view.text().includes("Its worker hasn't reported here yet."));
    expect(view.text()).toContain("ravi cloud worker enable --execute");
    await done(view);
  });
});

describe("starting a run with files", () => {
  test("files over 3 MB are refused before anything is sent; files that fit go as base64 and the run opens", async () => {
    const fake = fakeFetch([route("/cloud-agents/runs", { run: { ...RUN, id: "r2", status: "starting" } }, { method: "POST" })]);
    restore = fake.restore;
    const view = await renderCloud(<RunDialog agent={AGENT} onClose={() => undefined} projectId="p1" />);
    const picker = view.container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(picker).not.toBeNull();
    expect(view.text()).toContain("Up to 10 files, 3 MB together.");
    const pick = async (files: File[]) => {
      Object.defineProperty(picker, "files", { configurable: true, value: files });
      await act(() => picker!.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event));
    };
    await pick([new File([new Uint8Array(2 * MB)], "leads.csv", { type: "text/csv" }), new File([new Uint8Array(1.5 * MB)], "big.pdf")]);
    expect(view.text()).toContain("The files add up to 3.5 MB; a run takes at most 3 MB.");

    await type(view.field("What should it do?"), "Score these leads.");
    await click(view.button("Start run"));
    expect(fake.posts()).toHaveLength(0);

    await click(view.container.querySelector('button[aria-label="Remove big.pdf"]'));
    expect(view.text()).toContain("1 of 10 files, 2.0 MB of 3 MB.");
    await click(view.button("Start run"));
    await waitFor(() => fake.posts().length > 0);
    const body = fake.posts()[0]!.body as { agent: string; prompt: string; files: Array<{ name: string; contentBase64: string; mimeType?: string }> };
    expect(body.agent).toBe("a1");
    expect(body.prompt).toBe("Score these leads.");
    expect(body.files).toHaveLength(1);
    expect(body.files[0]).toMatchObject({ name: "leads.csv", mimeType: "text/csv" });
    expect(atob(body.files[0]!.contentBase64).length).toBe(2 * MB);
    await waitFor(() => view.pushed.length > 0);
    expect(view.pushed[0]).toContain("/p/p1/cloud/runs/r2");
    await done(view);
  });
});
