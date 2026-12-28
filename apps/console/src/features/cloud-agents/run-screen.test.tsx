import { afterEach, describe, expect, test } from "bun:test";

import { act, click, installTestDom, type, waitFor } from "@/features/widgets/test-dom";
import type { CloudRun, CloudRunEvent } from "@/server/console/cloud-agents/types";

import { CloudRunScreen, isEchoed } from "./run-screen";
import { AGENT, availability, fakeFetch, renderCloud, RUN, type Route } from "./test-kit";

installTestDom();

const APPROVAL_RUN: CloudRun = {
  ...RUN,
  approvals: [
    {
      id: "ap1",
      tool: "ravi_bases_views_rows_create",
      server: "ravi",
      inputPreview: '{"title":"Weekly report"}',
      status: "pending",
      requestedAt: "2026-10-19T10:00:00Z",
      decidedAt: null,
      decidedBy: null,
    },
  ],
  outputs: [{ id: "out1", name: "report.md", size: 2048 }],
};

let run: CloudRun = APPROVAL_RUN;
let events: CloudRunEvent[] = [];
let restore = () => {};

function routes(options: { viewerId?: string; canManageKey?: boolean } = {}): Route[] {
  return [
    availability({ viewerId: options.viewerId ?? "u1", canManageKey: options.canManageKey ?? false }),
    (_method, url) => (url.endsWith("/credential") ? { status: 200, body: { credential: { status: "active" } } } : undefined),
    (_method, url) => (url.endsWith("/settings") ? { status: 404, body: { error: "not_found", message: "Unknown cloud agents route." } } : undefined),
    (_method, url) => (url.includes("/agents?project=") ? { status: 200, body: { agents: [AGENT] } } : undefined),
    (_method, url) => (url.includes("/events") ? { status: 200, body: { events, cursor: String(events.length) } } : undefined),
    (method, url) => {
      if (method !== "POST" || !url.includes("/approvals/ap1")) return undefined;
      run = {
        ...run,
        status: "running",
        approvals: [{ ...run.approvals[0]!, status: "approved", decidedAt: "2026-10-19T10:01:00Z", decidedBy: { id: "u1", name: "Luis" } }],
      };
      return { status: 200, body: { run } };
    },
    (method, url, body) => {
      if (method !== "POST" || !url.includes("/questions/q1")) return undefined;
      const answer = (body as { answer: string }).answer;
      run = {
        ...run,
        status: "running",
        questions: run.questions.map((question) => ({ ...question, status: "answered", answer, answeredAt: "2026-10-19T10:02:00Z", answeredBy: { id: "u1", name: "Luis" } })),
      };
      return { status: 200, body: { run } };
    },
    (method, url) => (method === "POST" && url.endsWith("/messages") ? { status: 200, body: { run } } : undefined),
    (_method, url) => (url.endsWith(`/runs/${RUN.id}`) ? { status: 200, body: { run } } : undefined),
  ];
}

async function renderRun(options: { viewerId?: string; canManageKey?: boolean } = {}) {
  const fake = fakeFetch(routes(options));
  restore = fake.restore;
  const view = await renderCloud(<CloudRunScreen projectId="p1" runId={RUN.id} />);
  return { ...view, fake };
}

afterEach(() => {
  restore();
  run = APPROVAL_RUN;
  events = [{ seq: 1, at: "2026-10-19T09:59:30Z", type: "message", role: "agent", text: "Drafting the report." }];
});
events = [{ seq: 1, at: "2026-10-19T09:59:30Z", type: "message", role: "agent", text: "Drafting the report." }];

async function done(view: Awaited<ReturnType<typeof renderRun>>) {
  await act(() => view.client.cancelQueries());
  await view.unmount();
}

describe("cloud run detail", () => {
  test("shows the pending approval, the activity, cost and files, and approves", async () => {
    const view = await renderRun();
    await waitFor(() => view.text().includes("Drafting the report."));
    expect(view.text()).toContain("Needs approval");
    expect(view.text()).toContain("ravi_bases_views_rows_create");
    expect(view.text()).toContain('{"title":"Weekly report"}');
    expect(view.text()).toContain("Follow up");
    expect(view.text()).not.toContain("Sending makes you");
    expect(view.text()).toContain("US$ 0.42");
    expect(view.text()).toContain("Stays in the Console");
    expect(view.text()).toContain("expires");
    const download = view.container.querySelector('a[aria-label="Download report.md"]');
    expect(download?.getAttribute("href")).toContain(`/api/console/cloud-agents/runs/${RUN.id}/outputs/out1`);

    await click(view.button("Approve"));
    await waitFor(() => view.fake.posts().length > 0);
    const post = view.fake.posts()[0]!;
    expect(post.url).toContain(`/api/console/cloud-agents/runs/${RUN.id}/approvals/ap1`);
    expect(post.body).toEqual({ decision: "approve" });
    await waitFor(() => view.text().includes("Approved"));
    expect(view.button("Approve")).toBeNull();
    expect(view.text()).toContain("Busy");
    await done(view);
  });

  test("someone else's run shows who decides instead of the buttons", async () => {
    const view = await renderRun({ viewerId: "u2" });
    await waitFor(() => view.text().includes("ravi_bases_views_rows_create"));
    expect(view.button("Approve")).toBeNull();
    expect(view.text()).toContain("waits for Luis, or an owner or admin, to decide");
    expect(view.text()).not.toContain("Follow up");
    expect(view.container.querySelector("textarea")).toBeNull();
    await done(view);
  });

  test("an owner or admin who is not the actor may follow up and is told it makes them the actor", async () => {
    const view = await renderRun({ viewerId: "u2", canManageKey: true });
    await waitFor(() => view.text().includes("Follow up"));
    expect(view.container.querySelector("textarea")).not.toBeNull();
    expect(view.text()).toContain("Sending makes you the person this run acts for, instead of Luis");
    expect(view.button("Approve")).not.toBeNull();
    await done(view);
  });

  test("a question with options: one click answers it", async () => {
    run = {
      ...RUN,
      status: "waiting_input",
      questions: [
        { id: "q1", question: "Which month?", options: ["September", "October"], status: "pending", answer: null, askedAt: "2026-10-19T10:00:00Z", answeredAt: null, answeredBy: null },
      ],
    };
    const view = await renderRun();
    await waitFor(() => view.text().includes("Which month?"));
    expect(view.text()).toContain("Needs an answer");
    expect(view.text()).toContain("Waiting for an answer");
    expect(view.container.querySelector('[role="group"][aria-label="Answers the agent offers"]')).not.toBeNull();
    // No follow-up box while it waits for an answer: the answer is the way on.
    expect(view.text()).not.toContain("Message to the agent");

    await click(view.button("October"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]).toMatchObject({ url: expect.stringContaining(`/runs/${RUN.id}/questions/q1`), body: { answer: "October" } });
    await waitFor(() => view.text().includes("Decisions and answers"));
    expect(view.text()).toContain("Luis answered");
    await done(view);
  });

  test("a question without options takes free text, and an empty answer is refused", async () => {
    run = {
      ...RUN,
      status: "waiting_input",
      questions: [{ id: "q1", question: "Who should sign it?", options: [], status: "pending", answer: null, askedAt: "2026-10-19T10:00:00Z", answeredAt: null, answeredBy: null }],
    };
    const view = await renderRun();
    await waitFor(() => view.text().includes("Who should sign it?"));
    await click(view.button("Send answer"));
    expect(view.text()).toContain("Write the answer first.");
    expect(view.fake.posts()).toHaveLength(0);
    await type(view.field("Your answer"), "Ana, from finance");
    await click(view.button("Send answer"));
    await waitFor(() => view.fake.posts().length > 0);
    expect(view.fake.posts()[0]!.body).toEqual({ answer: "Ana, from finance" });
    await done(view);
  });

  test("someone else's question says who answers", async () => {
    run = {
      ...RUN,
      status: "waiting_input",
      questions: [{ id: "q1", question: "Which month?", options: ["October"], status: "pending", answer: null, askedAt: "2026-10-19T10:00:00Z", answeredAt: null, answeredBy: null }],
    };
    const view = await renderRun({ viewerId: "u2" });
    await waitFor(() => view.text().includes("Which month?"));
    expect(view.text()).toContain("It waits for Luis, or an owner or admin, to answer.");
    expect(view.button("October")).toBeNull();
    expect(view.text()).toContain("It offers: October");
    await done(view);
  });

  test("where it reports, the cost in US$ and R$ with the credits charge, inputs and the rubric", async () => {
    run = {
      ...RUN,
      status: "completed",
      startedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      hardEndAt: new Date(Date.now() + 23 * 60 * 60_000).toISOString(),
      endedAt: new Date().toISOString(),
      result: "Done.",
      delivery: { kind: "session", sessionName: "main-dm", chat: { channel: "whatsapp", chatId: "x" } },
      deliveredAt: new Date().toISOString(),
      billingMode: "credits",
      costBrl: 2.28,
      chargedBrl: 2.29,
      files: [{ fileId: "f1", name: "leads.csv", size: 1024 }],
      outcome: { rubric: "Every lead has an owner.", maxIterations: 3, iterations: 2, lastResult: "satisfied", feedback: "All 14 leads have owners." },
    };
    events = [
      { seq: 1, at: "2026-10-19T10:00:00Z", type: "question", status: "pending", text: "Which month?" },
      { seq: 2, at: "2026-10-19T10:01:00Z", type: "outcome", status: "needs_revision", text: "Two leads lack owners." },
      { seq: 3, at: "2026-10-19T10:02:00Z", type: "workflow", status: "started", text: "3 parallel agents" },
    ];
    const view = await renderRun();
    await waitFor(() => view.text().includes("Started a workflow"));
    expect(view.text()).toContain("WhatsApp chat");
    expect(view.text()).toContain("the session main-dm on WhatsApp");
    expect(view.text()).toContain("Delivered");
    expect(view.text()).toContain("about R$ 2,28");
    expect(view.text()).toContain("Charged");
    expect(view.text()).toContain("R$ 2,29");
    expect(view.text()).toContain("leads.csv");
    expect(view.text()).toContain("Meets the rubric");
    expect(view.text()).toContain("2 of 3 checks");
    expect(view.text()).toContain("Asked a question");
    expect(view.text()).toContain("Rubric check: revising");
    expect(view.text()).toContain("Can continue");
    expect(view.text()).toContain("send a follow-up until");
    expect(view.button("Run again")).not.toBeNull();
    await done(view);
  });

  test("a follow-up leaves the box at once and shows as queued until the activity has it", async () => {
    run = { ...RUN, status: "running", approvals: [] };
    const view = await renderRun();
    await waitFor(() => view.text().includes("Message to the agent"));
    expect(view.text()).toContain("A message you send now waits until it finishes its current step.");
    await type(view.field("Message to the agent"), "Also add September.");
    await click(view.button("Send"));
    await waitFor(() => view.text().includes("Queued"));
    expect((view.field("Message to the agent") as HTMLTextAreaElement).value).toBe("");
    expect(view.fake.posts()[0]!.body).toEqual({ text: "Also add September." });
    expect(view.text()).toContain("Also add September.");
    await done(view);
  });

  test("a queued message counts as delivered once a person's message with its text shows up", () => {
    const sentAt = Date.parse("2026-10-19T10:00:00Z");
    const echo: CloudRunEvent = { seq: 5, at: "2026-10-19T10:00:05Z", type: "message", role: "user", text: "Also add September." };
    expect(isEchoed({ text: "Also add September.", sentAt }, [echo])).toBe(true);
    expect(isEchoed({ text: "Also add September.", sentAt }, [{ ...echo, role: "agent" }])).toBe(false);
    expect(isEchoed({ text: "Something else", sentAt }, [echo])).toBe(false);
  });
});
