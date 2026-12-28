import { afterEach, describe, expect, test } from "bun:test";
import type { ReactNode } from "react";

import { act, click, installTestDom, type, waitFor } from "@/features/widgets/test-dom";
import type {
  CloudAgent,
  CloudCatalogEntry,
  CloudCatalogPack,
  CloudCreditEntry,
  CloudCredits,
  CloudManifest,
  CloudOrgSettings,
  CloudSecret,
  CloudTrigger,
} from "@/server/console/cloud-agents/types";

import { CloudCatalogScreen } from "./catalog-tab";
import { CloudCreditsScreen, fxText } from "./credits-tab";
import { CloudSecretsScreen, missingSecrets } from "./secrets-tab";
import { CloudSettingsScreen } from "./settings-tab";
import { AGENT, baseRoutes, fakeFetch, missingRoute, renderCloud, route, RUN, type Route } from "./test-kit";
import { CloudTriggersScreen } from "./triggers-tab";

installTestDom();

let restore = () => {};
afterEach(() => restore());

async function show(node: ReactNode, routes: Route[]) {
  const fake = fakeFetch(routes);
  restore = fake.restore;
  const view = await renderCloud(node);
  return { ...view, fake };
}

async function done(view: { client: { cancelQueries: () => Promise<void> }; unmount: () => Promise<void> }) {
  await act(() => view.client.cancelQueries());
  await view.unmount();
}

/** Picks an option of a select the way a person does (React's onChange runs). */
async function choose(element: Element | null | undefined, value: string) {
  if (!element) throw new Error("choose: no element");
  const select = element as HTMLSelectElement;
  await act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), "value")?.set?.call(select, value);
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
}

function labelled(text: string) {
  return Array.from(document.querySelectorAll("label")).find((label) => label.textContent?.trim() === text) ?? null;
}

// ---------------------------------------------------------------------------
// Triggers

const TRIGGER: CloudTrigger = {
  id: "t1",
  projectId: "p1",
  agentId: "a1",
  agentName: "reporter",
  actor: { id: "u1", name: "Luis" },
  source: "bases",
  filter: { baseId: "b1" },
  prompt: "Triage:\n\n{{event}}",
  delivery: null,
  enabled: true,
  dailyCap: 20,
  batchWindowSeconds: 60,
  dedupeWindowSeconds: 300,
  budgetUsd: null,
  firedToday: 3,
  lastFiredAt: "2026-10-19T09:00:00Z",
  lastRunId: RUN.id,
  pausedReason: null,
  pendingEvents: 2,
};

function basesRoutes(): Route[] {
  return [
    route("/api/console/projects/p1/bases/b1", { id: "b1", name: "Leads", views: [{ id: "v1", name: "Open leads" }] }),
    (_method, url) => (url.endsWith("/api/console/projects/p1/bases") ? { status: 200, body: { bases: [{ id: "b1", name: "Leads" }] } } : undefined),
  ];
}

describe("event triggers", () => {
  test("the form says what is missing or out of range, then sends a bases trigger", async () => {
    let triggers: CloudTrigger[] = [];
    const view = await show(<CloudTriggersScreen projectId="p1" />, [
      ...baseRoutes(),
      route("/cloud-agents/triggers?project=", () => ({ triggers })),
      ...basesRoutes(),
      route(
        "/cloud-agents/triggers",
        (sent: { body: unknown }) => {
          triggers = [{ ...TRIGGER, ...(sent.body as Partial<CloudTrigger>), firedToday: 0 }];
          return { trigger: triggers[0] };
        },
        { method: "POST" },
      ),
    ]);
    await waitFor(() => view.text().includes("No triggers yet"));
    await click(view.button("Add a trigger"));
    await waitFor(() => view.field("Starts when") !== null);
    expect((view.field("Agent") as HTMLSelectElement).value).toBe("a1");

    await type(view.field("What the agent does"), " ");
    await click(view.dialogButton("Add trigger"));
    expect(view.text()).toContain("Pick what starts a run.");
    expect(view.text()).toContain("Say what the agent should do with each batch of events.");

    await choose(view.field("Starts when"), "bases");
    await waitFor(() => view.container.querySelector('option[value="b1"]') !== null);
    await click(view.dialogButton("Add trigger"));
    expect(view.text()).toContain("Pick the base to watch.");
    await choose(view.field("Base"), "b1");
    await waitFor(() => view.container.querySelector('option[value="v1"]') !== null);
    await choose(view.field("View"), "v1");
    await click(labelled("A row is added")?.querySelector("input"));
    await type(view.field("What the agent does"), "Triage the new leads:\n\n{{event}}");
    await type(view.field("Runs per day"), "500");
    await click(view.dialogButton("Add trigger"));
    expect(view.text()).toContain("A whole number from 1 to 200.");
    expect(view.fake.posts()).toHaveLength(0);

    await type(view.field("Runs per day"), "5");
    await click(view.dialogButton("Add trigger"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.body).toEqual({
      project: "p1",
      agent: "a1",
      source: "bases",
      filter: { baseId: "b1", viewId: "v1", events: ["row.created"] },
      prompt: "Triage the new leads:\n\n{{event}}",
      dailyCap: 5,
      batchWindowSeconds: 60,
      budgetUsd: null,
      enabled: true,
    });
    await waitFor(() => view.text().includes("on Bases"));
    expect(view.text()).toContain("0 of 5 today");
    await done(view);
  });

  test("the list shows paused and off triggers; a test shows the prompt it would send; turning one on sends enabled", async () => {
    const view = await show(<CloudTriggersScreen projectId="p1" />, [
      ...baseRoutes(),
      route("/cloud-agents/triggers?project=", {
        triggers: [
          { ...TRIGGER, pausedReason: "It reached its 20 runs for today." },
          { ...TRIGGER, id: "t2", enabled: false, source: "mail", filter: {}, pendingEvents: 0, lastFiredAt: null },
        ],
      }),
      route("/cloud-agents/triggers/t1/test", { test: { prompt: "Triage:\n\n<events>two rows</events>", events: [{}, {}] } }, { method: "POST" }),
      route("/cloud-agents/triggers/t2", (sent: { body: unknown }) => ({ trigger: { ...TRIGGER, id: "t2", ...(sent.body as object) } }), { method: "POST" }),
    ]);
    await waitFor(() => view.text().includes("on Mail"));
    expect(view.text()).toContain("Paused");
    expect(view.text()).toContain("Off");
    expect(view.text()).toContain("It reached its 20 runs for today.");
    expect(view.text()).toContain("3 of 20 today");
    expect(view.text()).toContain("2 waiting");
    expect(view.container.querySelector(`a[href*="/cloud/runs/${RUN.id}"]`)?.textContent).toContain("Last");

    const menus = view.container.querySelectorAll('button[aria-label="Actions for the reporter trigger"]');
    await click(menus[0]);
    await click(view.menuItem("Test"));
    await waitFor(() => view.text().includes("2 events wait in it."));
    expect(view.container.querySelector('pre[aria-label="The prompt it would send"]')?.textContent).toContain("<events>two rows</events>");
    expect(view.fake.posts()[0]!.url).toEndWith("/triggers/t1/test");
    await click(view.dialogButton("Close"));

    await click(menus[1]);
    await click(view.menuItem("Turn on"));
    await waitFor(() => view.fake.posts().length > 1);
    expect(view.fake.posts()[1]!.url).toEndWith("/cloud-agents/triggers/t2");
    expect(view.fake.posts()[1]!.body).toEqual({ enabled: true });
    await done(view);
  });

  test("a Console without triggers says so instead of failing", async () => {
    const view = await show(<CloudTriggersScreen projectId="p1" />, [
      ...baseRoutes(),
      (_method, url) => (url.includes("/cloud-agents/triggers") ? missingRoute : undefined),
    ]);
    await waitFor(() => view.text().includes("Not available on this Console yet"));
    expect(view.text()).toContain("This Console doesn't offer event triggers yet.");
    await done(view);
  });
});

// ---------------------------------------------------------------------------
// Secrets

const HUBSPOT: CloudSecret = {
  id: "s1",
  projectId: null,
  name: "HUBSPOT_TOKEN",
  valueHint: "9f2a",
  allowedHosts: ["api.hubapi.com"],
  updatedAt: "2026-10-19T09:00:00Z",
  updatedBy: { id: "u1", name: "Luis" },
  lastUsedAt: null,
};

const NEEDS_SECRETS: CloudAgent = { ...AGENT, config: { ...AGENT.config, secrets: ["STRIPE_API_KEY", "HUBSPOT_TOKEN"] } };

describe("secrets", () => {
  test("missing names come from the agents that need them, skipping archived agents", () => {
    const archived: CloudAgent = { ...AGENT, id: "a2", name: "old", status: "archived", config: { ...AGENT.config, secrets: ["OLD_KEY"] } };
    const other: CloudAgent = { ...AGENT, id: "a3", name: "billing", config: { ...AGENT.config, secrets: ["STRIPE_API_KEY"] } };
    expect(missingSecrets([NEEDS_SECRETS, archived, other], [HUBSPOT])).toEqual([{ name: "STRIPE_API_KEY", agents: ["reporter", "billing"] }]);
  });

  test("an admin sets a missing secret: the form checks the value and hosts, and the value is sent once", async () => {
    let secrets: CloudSecret[] = [];
    const view = await show(<CloudSecretsScreen projectId="p1" />, [
      ...baseRoutes({ agents: () => [{ ...AGENT, config: { ...AGENT.config, secrets: ["STRIPE_API_KEY"] } }], canManageKey: true }),
      route("/cloud-agents/secrets?project=", () => ({ secrets })),
      route(
        "/cloud-agents/secrets",
        (sent: { body: unknown }) => {
          const body = sent.body as { name: string; allowedHosts: string[] };
          secrets = [{ ...HUBSPOT, id: "s2", projectId: "p1", name: body.name, allowedHosts: body.allowedHosts, valueHint: "alue" }];
          return { secret: secrets[0] };
        },
        { method: "POST" },
      ),
    ]);
    await waitFor(() => view.text().includes("A secret an agent needs isn't set"));
    expect(view.text()).toContain("needed by reporter");
    expect(view.text()).toContain("No secrets yet");
    await click(view.button("Set it"));
    await waitFor(() => view.field("Value") !== null);
    expect((view.field("Name") as HTMLInputElement).value).toBe("STRIPE_API_KEY");
    expect(view.field("Value")?.getAttribute("type")).toBe("password");
    expect(view.field("Value")?.getAttribute("autocomplete")).toBe("new-password");

    await click(view.dialogButton("Save secret"));
    expect(view.text()).toContain("Paste the value. It's never shown again.");
    expect(view.text()).toContain("Add at least one host");
    await type(view.field("Value"), "not-a-real-value");
    await type(view.field("Sent only to"), "https://api.stripe.com/v1");
    await click(view.dialogButton("Save secret"));
    expect(view.text()).toContain("Write the host only, without https:// or a path: api.stripe.com.");
    expect(view.fake.posts()).toHaveLength(0);

    await type(view.field("Sent only to"), "api.stripe.com");
    await click(view.dialogButton("Save secret"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.body).toEqual({ project: "p1", name: "STRIPE_API_KEY", value: "not-a-real-value", allowedHosts: ["api.stripe.com"] });
    await waitFor(() => !view.text().includes("isn't set"));
    expect(view.text()).toContain("Sent only to api.stripe.com");
    expect(view.text()).not.toContain("not-a-real-value");
    await done(view);
  });

  test("a stored secret shows its hosts and use but never its value; a developer can't change it", async () => {
    const view = await show(<CloudSecretsScreen projectId="p1" />, [
      ...baseRoutes({ agents: () => [NEEDS_SECRETS] }),
      route("/cloud-agents/secrets?project=", { secrets: [HUBSPOT] }),
    ]);
    await waitFor(() => view.text().includes("HUBSPOT_TOKEN"));
    expect(view.text()).toContain("…9f2a");
    expect(view.text()).toContain("Organization");
    expect(view.text()).toContain("Sent only to api.hubapi.com · used by reporter");
    expect(view.text()).toContain("Never used");
    expect(view.text()).toContain("by Luis");
    expect(view.text()).toContain("STRIPE_API_KEY");
    expect(view.text()).toContain("Ask an owner or admin to set them.");
    expect(view.button("Set it")).toBeNull();
    expect(view.container.querySelector('button[aria-label="Actions for HUBSPOT_TOKEN"]')).toBeNull();
    expect(view.text()).toContain("Only owners and admins add, replace and remove secrets.");
    await done(view);
  });

  test("replacing an organization secret keeps its name and hosts and sends no project", async () => {
    const view = await show(<CloudSecretsScreen projectId="p1" />, [
      ...baseRoutes({ agents: () => [], canManageKey: true }),
      route("/cloud-agents/secrets?project=", { secrets: [HUBSPOT] }),
      route("/cloud-agents/secrets", { secret: HUBSPOT }, { method: "POST" }),
    ]);
    await waitFor(() => view.text().includes("HUBSPOT_TOKEN"));
    await click(view.container.querySelector('button[aria-label="Actions for HUBSPOT_TOKEN"]'));
    await click(view.menuItem("Replace value"));
    await waitFor(() => view.text().includes("Replace HUBSPOT_TOKEN"));
    expect((view.field("Name") as HTMLInputElement).disabled).toBe(true);
    await type(view.field("Value"), "another-fake-value");
    await click(view.dialogButton("Replace value"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.body).toEqual({ name: "HUBSPOT_TOKEN", value: "another-fake-value", allowedHosts: ["api.hubapi.com"] });
    await done(view);
  });
});

// ---------------------------------------------------------------------------
// Settings

const SETTINGS: CloudOrgSettings = {
  billingMode: "byok",
  monthlyCapUsd: 100,
  monthSpentUsd: 12.5,
  pausedAt: null,
  pausedReason: null,
  dailyEventRunsCap: 200,
  webhook: { url: "https://console.ravi.bot/api/webhooks/cloud-agents/org_test", configured: false, lastEventAt: null },
  gatewayAvailable: true,
};

function settingsRoutes(settings: CloudOrgSettings, options: { canManageKey?: boolean } = {}): Route[] {
  return [
    ...baseRoutes({ settings, canManageKey: options.canManageKey ?? true }),
    route("/cloud-agents/settings", (sent: { body: unknown }) => ({ settings: { ...settings, ...(sent.body as object) } }), { method: "POST" }),
    route("/cloud-agents/credential/webhook", { webhook: { configured: true } }, { method: "POST" }),
  ];
}

describe("organization settings", () => {
  test("billing: an admin switches runs to Ravi credits", async () => {
    const view = await show(<CloudSettingsScreen projectId="p1" />, settingsRoutes(SETTINGS));
    await waitFor(() => view.text().includes("How runs are paid"));
    expect(view.text()).toContain("These settings apply to cloud agents in every project of Acme.");
    const save = view.button("Save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await click(view.container.querySelector('input[type="radio"][value="credits"]'));
    expect(save.disabled).toBe(false);
    expect(view.text()).toContain("See the balance and top up in Credits");
    await click(save);
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]).toMatchObject({ url: expect.stringMatching(/\/cloud-agents\/settings$/), body: { billingMode: "credits" } });
    await done(view);
  });

  test("billing: credits can't be picked where the Console has no gateway", async () => {
    const view = await show(<CloudSettingsScreen projectId="p1" />, settingsRoutes({ ...SETTINGS, gatewayAvailable: false }));
    await waitFor(() => view.text().includes("Not offered on this Console yet."));
    const credits = view.container.querySelector<HTMLInputElement>('input[type="radio"][value="credits"]');
    expect(credits?.disabled).toBe(true);
    await done(view);
  });

  test("limits: the org cap and the daily event runs are checked, then saved together", async () => {
    const view = await show(<CloudSettingsScreen projectId="p1" />, settingsRoutes(SETTINGS));
    await waitFor(() => view.text().includes("US$ 12.50 spent this month of US$ 100.00"));
    await type(view.field("Monthly cap (US$)"), "0");
    await type(view.field("Event runs per day"), "20000");
    await click(view.button("Save limits"));
    expect(view.text()).toContain("An amount in US$ above 0, or empty for no cap.");
    expect(view.text()).toContain("A whole number from 1 to 1000.");
    expect(view.fake.posts()).toHaveLength(0);
    await type(view.field("Monthly cap (US$)"), "250");
    await type(view.field("Event runs per day"), "500");
    await click(view.button("Save limits"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.body).toEqual({ monthlyCapUsd: 250, dailyEventRunsCap: 500 });
    await done(view);
  });

  test("webhook: the address to register, and a signing secret checked before it's sent", async () => {
    const view = await show(<CloudSettingsScreen projectId="p1" />, settingsRoutes(SETTINGS));
    await waitFor(() => view.text().includes("Provider webhook"));
    expect(view.text()).toContain("Off");
    expect(view.text()).toContain(SETTINGS.webhook.url!);
    expect(view.text()).toContain("Runs still update without it, within about a minute.");
    await click(view.button("Add signing secret"));
    await waitFor(() => view.field("Signing secret") !== null);
    expect(view.field("Signing secret")?.getAttribute("type")).toBe("password");
    await type(view.field("Signing secret"), "abc");
    await click(view.dialogButton("Save secret"));
    expect(view.text()).toContain("whsec_");
    expect(view.fake.posts()).toHaveLength(0);
    await type(view.field("Signing secret"), "whsec_notarealsecret0000");
    await click(view.dialogButton("Save secret"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]).toMatchObject({ url: expect.stringMatching(/\/credential\/webhook$/), body: { secret: "whsec_notarealsecret0000" } });
    await done(view);
  });

  test("a paused organization says why; a developer reads the settings but can't change them", async () => {
    const view = await show(
      <CloudSettingsScreen projectId="p1" />,
      settingsRoutes({ ...SETTINGS, pausedAt: "2026-10-20T00:00:00Z", webhook: { ...SETTINGS.webhook, configured: true } }, { canManageKey: false }),
    );
    await waitFor(() => view.text().includes("Cloud agents are paused for the rest of the month"));
    expect(view.text()).toContain("The organization reached its monthly cap.");
    expect(view.text()).toContain("or until an owner or admin raises the cap.");
    expect(view.text()).toContain("No event has arrived yet.");
    expect(view.button("Save")).toBeNull();
    expect(view.button("Save limits")).toBeNull();
    expect(view.button("Replace secret")).toBeNull();
    expect((view.field("Monthly cap (US$)") as HTMLInputElement).disabled).toBe(true);
    expect(view.text()).toContain("Only owners and admins change these settings.");
    await done(view);
  });

  test("a Console without the settings route still shows the API key", async () => {
    const view = await show(<CloudSettingsScreen projectId="p1" />, baseRoutes({ canManageKey: true }));
    await waitFor(() => view.text().includes("Not available on this Console yet"));
    expect(view.text()).toContain("Anthropic API key");
    await done(view);
  });
});

// ---------------------------------------------------------------------------
// Credits

const PENDING_TOPUP: CloudCreditEntry = {
  id: "c1",
  kind: "topup",
  amountBrl: 100,
  usd: null,
  fxRate: null,
  runId: null,
  status: "pending",
  paymentUrl: "https://pay.example.test/c1",
  pixCopyPaste: "00020126-test-pix-code-c1",
  createdAt: "2026-10-19T09:00:00Z",
  postedAt: null,
};

const CREDITS: CloudCredits = {
  mode: "credits",
  balanceBrl: 1234.5,
  fxRate: "5.43",
  monthSpentBrl: 42.1,
  entries: [
    PENDING_TOPUP,
    { ...PENDING_TOPUP, id: "c2", kind: "run", amountBrl: -2.29, usd: 0.42, fxRate: "5.43", runId: RUN.id, status: "posted", paymentUrl: null, pixCopyPaste: null, postedAt: "2026-10-19T10:00:00Z" },
  ],
};

describe("credits", () => {
  test("the rate reads as people say it", () => {
    expect(fxText("5.43")).toBe("US$ 1 = R$ 5,43");
    expect(fxText(null)).toBeNull();
    expect(fxText("0")).toBeNull();
  });

  test("the balance in R$, a top-up waiting for Pix, and the history with each run", async () => {
    const view = await show(<CloudCreditsScreen projectId="p1" />, [...baseRoutes({ canManageKey: true }), route("/cloud-agents/credits", { credits: CREDITS })]);
    await waitFor(() => view.text().includes("R$ 1.234,50"));
    expect(view.text()).toContain("R$ 42,10 spent this month · US$ 1 = R$ 5,43");
    expect(view.text()).toContain("A top-up waits for payment");
    expect(view.container.querySelector('a[href="https://pay.example.test/c1"]')?.textContent).toContain("Open the payment page");
    expect(view.text()).toContain("00020126-test-pix-code-c1");
    expect(view.text()).toContain("+R$ 100,00");
    expect(view.text()).toContain("Waiting for payment");
    expect(view.text()).toContain("−R$ 2,29");
    expect(view.text()).toContain("US$ 0.42 at US$ 1 = R$ 5,43");
    expect(view.container.querySelector(`a[href*="/cloud/runs/${RUN.id}"]`)?.textContent).toBe("Open the run");
    expect(view.text()).not.toContain("Runs don't use credits right now");
    await done(view);
  });

  test("a top-up is checked in R$, then shows the payment link and the Pix code", async () => {
    const charge: CloudCreditEntry = { ...PENDING_TOPUP, id: "c9", amountBrl: 150, paymentUrl: "https://pay.example.test/c9", pixCopyPaste: "00020126-test-pix-code-c9" };
    const view = await show(<CloudCreditsScreen projectId="p1" />, [
      ...baseRoutes({ canManageKey: true }),
      route("/cloud-agents/credits/topup", { entry: charge }, { method: "POST" }),
      route("/cloud-agents/credits", { credits: { ...CREDITS, entries: [] } }),
    ]);
    await waitFor(() => view.button("Add credits") !== null);
    expect(view.text()).toContain("No credits yet");
    await click(view.button("Add credits"));
    await waitFor(() => view.field("Amount (R$)") !== null);
    await type(view.field("Amount (R$)"), "10");
    await click(view.dialogButton("Create Pix charge"));
    expect(view.text()).toContain("From R$ 20,00 to R$ 5.000,00.");
    expect(view.fake.posts()).toHaveLength(0);
    await type(view.field("Amount (R$)"), "150,00");
    await click(view.dialogButton("Create Pix charge"));
    await waitFor(() => view.text().includes("Pay with Pix"));
    expect(view.fake.posts()[0]!.body).toEqual({ amountBrl: 150 });
    expect(view.text()).toContain("R$ 150,00 with Pix");
    expect(view.text()).toContain("00020126-test-pix-code-c9");
    expect(view.dialogButton("Done")).not.toBeNull();
    await done(view);
  });

  test("on the organization's own key, credits aren't spent; a developer can't add them", async () => {
    const view = await show(<CloudCreditsScreen projectId="p1" />, [...baseRoutes(), route("/cloud-agents/credits", { credits: { ...CREDITS, mode: "byok" } })]);
    await waitFor(() => view.text().includes("Runs don't use credits right now"));
    expect(view.button("Add credits")).toBeNull();
    expect(view.text()).toContain("Only owners and admins add credits.");
    await done(view);
  });
});

// ---------------------------------------------------------------------------
// Catalog

const MANIFEST: CloudManifest = {
  model: "claude-sonnet-4-6",
  provider: "anthropic",
  placement: "cloud",
  writes: "ask",
  networking: "limited",
  allowedHosts: [],
  mcpServers: [],
  raviOps: ["bases"],
  secrets: [],
  repositories: [],
  memory: null,
  office: [],
  web: { search: false, fetch: false, allowedDomains: [], blockedDomains: [] },
  askHuman: false,
  workflows: false,
};

const ENTRY: CloudCatalogEntry = {
  id: "e1",
  slug: "sdr",
  name: "SDR assistant",
  summary: "Qualifies inbound leads.",
  sector: "Sales",
  publisher: { id: "pub1", name: "Ravi" },
  manifest: MANIFEST,
  manifestHash: "h1",
  status: "listed",
  installed: false,
};

const PACK: CloudCatalogPack = {
  id: "k1",
  slug: "sales",
  name: "Sales pack",
  summary: "",
  sector: "Sales",
  publisher: { id: "pub1", name: "Ravi" },
  entries: [
    { id: "e1", slug: "sdr", name: "SDR assistant" },
    { id: "e3", slug: "books", name: "Bookkeeper" },
  ],
  revenueShareBps: 0,
  status: "listed",
};

function catalogRoutes(options: { canManageKey?: boolean; canWrite?: boolean } = {}): Route[] {
  return [
    ...baseRoutes(options),
    route("/cloud-agents/catalog/packs/k1/install", { agents: [] }, { method: "POST" }),
    route("/cloud-agents/catalog/e1/install", { agent: { ...AGENT, status: "awaiting_approval" } }, { method: "POST" }),
    route("/cloud-agents/catalog", {
      entries: [ENTRY, { ...ENTRY, id: "e2", name: "Hidden draft", status: "unlisted" }, { ...ENTRY, id: "e3", name: "Bookkeeper", installed: true }],
      packs: [PACK],
    }),
  ];
}

describe("catalog", () => {
  test("listed agents and packs; an agent's details say what it can do; installing it opens the agents tab", async () => {
    const view = await show(<CloudCatalogScreen projectId="p1" />, catalogRoutes({ canManageKey: true }));
    await waitFor(() => view.text().includes("SDR assistant"));
    expect(view.text()).toContain("Sales pack");
    expect(view.text()).toContain("SDR assistant, Bookkeeper");
    expect(view.text()).toContain("Installed");
    expect(view.text()).not.toContain("Hidden draft");

    await click(Array.from(view.container.querySelectorAll("li > button")).find((button) => button.textContent?.includes("SDR assistant")));
    await waitFor(() => view.text().includes("Asks a person before it changes anything through Ravi's tools."));
    await click(view.dialogButton("Install"));
    await waitFor(() => view.text().includes("Install SDR assistant?"));
    expect(view.text()).toContain("Review and approve what it can do on the Agents tab before it runs.");
    await click(view.dialogButton("Install"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]).toMatchObject({ url: expect.stringMatching(/\/catalog\/e1\/install$/), body: { project: "p1" } });
    await waitFor(() => view.pushed.length > 0);
    expect(view.pushed[0]).toMatch(/\/p\/p1\/cloud$/);
    await done(view);
  });

  test("a pack installs all its agents; a developer is told an admin approves them", async () => {
    const view = await show(<CloudCatalogScreen projectId="p1" />, catalogRoutes());
    await waitFor(() => view.button("Install pack") !== null);
    await click(view.button("Install pack"));
    await waitFor(() => view.text().includes("Install Sales pack?"));
    expect(view.text()).toContain("Ravi copies its 2 agents and their skills");
    expect(view.text()).toContain("It waits for an owner or admin to approve what it can do before its first run.");
    await click(view.dialogButton("Install"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.url).toEndWith("/catalog/packs/k1/install");
    await done(view);
  });

  test("a viewer browses without install buttons", async () => {
    const view = await show(<CloudCatalogScreen projectId="p1" />, catalogRoutes({ canWrite: false }));
    await waitFor(() => view.text().includes("SDR assistant"));
    expect(view.button("Install")).toBeNull();
    expect(view.button("Install pack")).toBeNull();
    expect(view.text()).toContain("Owners, admins and developers install agents.");
    await done(view);
  });
});
