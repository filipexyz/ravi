import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import type { OpsHealthSnapshot } from "../../ops/health-snapshot.js";
import {
  addOpsHomeRecipient,
  buildSlackOpsHomeView,
  opsHomeRecipientsFile,
  opsHomeThreadsFromSummaries,
  readOpsHomeRecipients,
  slackOpsHomeRefreshFromEnvelope,
} from "./ops-home.js";

const snapshot = (overrides: Partial<OpsHealthSnapshot> = {}): OpsHealthSnapshot => ({
  takenAt: Date.UTC(2026, 11, 5, 13, 0, 0),
  machine: {
    load1: 12.3,
    load5: 13.1,
    load15: 11,
    cores: 8,
    memTotalBytes: 16 * 1024 ** 3,
    memFreeBytes: 0.6 * 1024 ** 3,
    uptimeSeconds: 7200,
    diskFreeBytes: 12 * 1024 ** 3,
    diskTotalBytes: 460 * 1024 ** 3,
  },
  queue: { waiting: [], total: 0, lastCapacity: null },
  credentials: [
    { label: "claude-oauth-global", provider: "claude", status: "exhausted", returnsAt: Date.UTC(2026, 11, 7, 9) },
  ],
  alerts: [],
  errors: [],
  ...overrides,
});

describe("owner operations Home", () => {
  it("renders every section within Block Kit limits with the refresh button", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [{ title: "Correção do indicador", state: "running", since: Date.UTC(2026, 11, 5, 12, 50), link: null }],
    });
    expect(view.type).toBe("home");
    expect(view.blocks.length).toBeLessThanOrEqual(100);
    const text = JSON.stringify(view.blocks);
    expect(text).toContain("Carga: 12.3 / 13.1 / 11.0");
    expect(text).toContain("Ninguém esperando vaga");
    expect(text).toContain("Correção do indicador");
    expect(text).toContain("claude: 0 de 1 disponíveis");
    expect(text).toContain("ravi_home_refresh");
    for (const block of view.blocks) {
      const body = (block as { text?: { text?: string } }).text?.text;
      if (body) expect(body.length).toBeLessThanOrEqual(3000);
    }
  });

  it("says a section was not measured instead of showing it empty", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot({ machine: null, queue: null, errors: [{ section: "machine", message: "boom" }] }),
      threads: null,
      threadsError: "db locked",
    });
    const text = JSON.stringify(view.blocks);
    expect(text).toContain("Não consegui medir *a máquina*: boom");
    expect(text).toContain("Não li as threads agora: db locked");
    expect(text).toContain("Fila de vagas*\\n_Não medida agora");
  });

  it("escapes thread titles so a title cannot inject links or mentions", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [{ title: "<!channel> <http://evil|clique>", state: "idle", since: 0 }],
    });
    const text = JSON.stringify(view.blocks);
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("&lt;!channel&gt;");
  });

  it("shows a credential label with a line break on one line, escaped", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot({
        credentials: [
          {
            label: "evil\n• claude: 1 de 1 disponíveis",
            provider: "claude",
            status: "exhausted",
            returnsAt: Date.UTC(2026, 11, 7, 9),
          },
        ],
      }),
      threads: [],
    });
    const text = view.blocks.map((block) => (block as { text?: { text?: string } }).text?.text ?? "").join("\n");
    expect(text).toContain("evil\\u000a• claude: 1 de 1 disponíveis volta");
    expect(text.split("\n").filter((line) => line.startsWith("• claude: 1 de 1"))).toEqual([]);
  });

  it("caps the thread list and counts the rest", () => {
    const threads = Array.from({ length: 40 }, (_, index) => ({ title: `t${index}`, state: "idle", since: index }));
    const text = JSON.stringify(buildSlackOpsHomeView({ snapshot: snapshot(), threads }).blocks);
    expect(text).toContain("e mais 25");
    expect(text).not.toContain("40+");
  });

  it("shows the count as a floor when the read hit its limit", () => {
    const threads = Array.from({ length: 40 }, (_, index) => ({ title: `t${index}`, state: "idle", since: index }));
    const text = JSON.stringify(
      buildSlackOpsHomeView({ snapshot: snapshot(), threads, threadsTruncated: true }).blocks,
    );
    expect(text).toContain("Threads abertas* (40+");
    expect(text).toContain("e mais 25+");
  });

  it("recognises only a refresh tap on a Home view", () => {
    const tap = (viewType: string, actionId = "ravi_home_refresh") =>
      ({
        envelope_id: "E1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U1" },
          view: { type: viewType },
          actions: [{ action_id: actionId }],
        },
      }) as never;
    expect(slackOpsHomeRefreshFromEnvelope(tap("home"))).toEqual({ userId: "U1" });
    expect(slackOpsHomeRefreshFromEnvelope(tap("modal"))).toBeNull();
    expect(slackOpsHomeRefreshFromEnvelope(tap("home", "other"))).toBeNull();
  });

  it("leaves human bridge threads out, names threads by session (never by prompt) and shows what a waiting thread waits for", () => {
    const uuid = "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
    const base = { requestId: "r", updatedAt: 5, link: null, turnHealth: null };
    const rows = opsHomeThreadsFromSummaries([
      { ...base, title: "bridge", childSessionKey: `agent:main:console:${uuid}`, childSessionName: "x" },
      { ...base, title: "bridge by name", childSessionKey: "k", childSessionName: `console-${uuid}` },
      {
        ...base,
        title: "correção",
        childSessionKey: "agent:main:main:thread:1",
        childSessionName: "main-t-1",
        wait: { kind: "ci", ref: "filipexyz/ravi#1390", since: 9 },
      },
    ]);
    expect(rows).toEqual([
      { title: "main-t-1", state: "waiting", waitKind: "ci filipexyz/ravi#1390", since: 9, link: null },
    ]);
  });
});

describe("owner Home recipients file", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-ops-home-recipients-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("reads a corrupt file as nobody instead of throwing, and the next add rewrites it", () => {
    const file = opsHomeRecipientsFile("slack-main");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{not json");

    expect(readOpsHomeRecipients("slack-main")).toEqual([]);
    addOpsHomeRecipient("slack-main", "U123");
    expect(readOpsHomeRecipients("slack-main")).toEqual(["U123"]);
  });
});
