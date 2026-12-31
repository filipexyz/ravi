import { expect, test } from "bun:test";
import { CONSOLE_CONTROL_ALLOWLIST, CONSOLE_CONTROL_READS } from "./eligibility.js";
import { consoleReadForPath, projectReadAnswer, readErrorBody, refuseReadInput } from "./reads.js";

const SENTINEL = "https://chat.whatsapp.com/sentinel-invite-41b9";
const read = (name: string) => CONSOLE_CONTROL_READS[name]!;

test("a session name can echo a group's title: sessions come back without it", () => {
  expect(read("sessions.list").fields).not.toContain("name");
  const out = projectReadAnswer(
    read("sessions.list"),
    200,
    JSON.stringify({ total: 1, items: [{ sessionKey: "agent:main:g", name: "consulta-paciente-joana" }] }),
  );
  expect(out.body.includes("consulta-paciente-joana")).toBe(false);
});

test("the list is exactly agents, chats, routes and sessions: no read reaches the task schema", () => {
  expect([...CONSOLE_CONTROL_ALLOWLIST].sort()).toEqual(["agents.list", "chats.list", "routes.list", "sessions.list"]);
});

test("the list is the contract's keys, and every read names a path, its input and its fields", () => {
  expect([...CONSOLE_CONTROL_ALLOWLIST].sort()).toEqual(Object.keys(CONSOLE_CONTROL_READS).sort());
  for (const [name, contract] of Object.entries(CONSOLE_CONTROL_READS)) {
    expect(contract.path).toBe(`/api/v1/${name.replace(".", "/")}`);
    expect(consoleReadForPath(contract.path)).toBe(contract);
    expect(contract.fields.length).toBeGreaterThan(0);
  }
  expect(consoleReadForPath("/api/v1/sessions/list?query=x")).toBeNull();
});

test("no read takes a free-text search, raw provider data, field selection or live state", () => {
  for (const contract of Object.values(CONSOLE_CONTROL_READS))
    for (const forbidden of ["query", "text", "includeRaw", "fields", "live", "cwd", "mine"])
      expect([contract.path, contract.input.includes(forbidden)]).toEqual([contract.path, false]);
});

test("a body with any key off the read's input, a nested value or a long string is refused; the read's filters pass", () => {
  const chats = read("chats.list");
  for (const body of [
    JSON.stringify({ query: "senha: 4%" }),
    JSON.stringify({ includeRaw: true }),
    JSON.stringify({ cwd: "/etc" }),
    JSON.stringify({ agent: { id: "main" } }),
    JSON.stringify({ agent: "x".repeat(201) }),
    JSON.stringify(["limit"]),
    "not json",
  ])
    expect([body, refuseReadInput(chats, body)]).toEqual([body, expect.any(String)]);
  expect(refuseReadInput(chats, JSON.stringify({ agent: "main", limit: 10, type: "dm" }))).toBeNull();
  expect(refuseReadInput(chats, undefined)).toBeNull();
  expect(refuseReadInput(read("sessions.list"), JSON.stringify({ live: true }))).toEqual(expect.any(String));
});

test("an answer keeps only the named scalar fields: message text, titles, questions and configuration never leave", () => {
  const answers: Array<[string, unknown]> = [
    [
      "chats.list",
      {
        total: 1,
        pagination: { nextCommand: `ravi chats list --query ${SENTINEL}` },
        items: [
          {
            chat: {
              id: "c1",
              chatType: "group",
              title: SENTINEL,
              metadata: { subject: SENTINEL },
              rawProvenance: SENTINEL,
            },
            messageCount: 3,
            lastMessage: { id: "m1", messageType: "text", content: { text: SENTINEL }, mediaUrl: SENTINEL },
          },
        ],
        chats: [{ title: SENTINEL }],
      },
    ],
    [
      "agents.list",
      { total: 1, items: [{ id: "main", cwd: SENTINEL, defaults: { prompt: SENTINEL }, isDefault: true }] },
    ],
    [
      "sessions.list",
      { total: 1, items: [{ sessionKey: "s", subject: SENTINEL, displayName: SENTINEL, lastTo: SENTINEL }] },
    ],
    ["routes.list", { total: 1, items: [{ id: 1, pattern: "*", policy: SENTINEL }] }],
  ];
  for (const [name, answer] of answers) {
    const out = projectReadAnswer(read(name), 200, JSON.stringify(answer));
    expect([name, out.status, out.body.includes(SENTINEL)]).toEqual([name, 200, false]);
    const parsed = JSON.parse(out.body) as { total: unknown; items: unknown[] };
    expect([name, Object.keys(parsed).sort()]).toEqual([name, ["items", "total"]]);
    expect(parsed.total).toBe(1);
    expect(parsed.items).toHaveLength(1);
  }
  // The named fields that are scalars do come back, nested where the read names them.
  const chats = JSON.parse(projectReadAnswer(read("chats.list"), 200, JSON.stringify(answers[0]![1])).body);
  expect(chats.items[0]).toEqual({
    chat: { id: "c1", chatType: "group" },
    messageCount: 3,
    lastMessage: { id: "m1", messageType: "text" },
  });
  // A named field holding an object is not a scalar: it does not come back.
  const nested = projectReadAnswer(
    read("sessions.list"),
    200,
    JSON.stringify({ total: 1, items: [{ name: { text: SENTINEL } }] }),
  );
  expect(nested.body.includes(SENTINEL)).toBe(false);
});

test("an error answer keeps its code only, and an answer that is not the expected JSON becomes an error", () => {
  const sessions = read("sessions.list");
  const failed = projectReadAnswer(
    sessions,
    404,
    JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: SENTINEL, details: { input: SENTINEL } } }),
  );
  expect(failed).toEqual({ status: 404, body: readErrorBody("NOT_FOUND") });
  expect(projectReadAnswer(sessions, 500, JSON.stringify({ error: { code: `lower ${SENTINEL}` } })).body).toBe(
    readErrorBody("GATEWAY_ERROR"),
  );
  expect(projectReadAnswer(sessions, 200, SENTINEL)).toEqual({
    status: 502,
    body: readErrorBody("ANSWER_NOT_RELAYED"),
  });
  expect(projectReadAnswer(sessions, 200, JSON.stringify({ total: 1, sessions: SENTINEL }))).toEqual({
    status: 502,
    body: readErrorBody("ANSWER_NOT_RELAYED"),
  });
});
