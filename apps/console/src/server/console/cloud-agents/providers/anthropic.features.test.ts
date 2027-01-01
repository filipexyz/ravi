import { createHmac, randomBytes } from "node:crypto";

import { describe, expect, test } from "bun:test";

import Anthropic from "@anthropic-ai/sdk";

import { ANTHROPIC_MANAGED_AGENTS_BETA, ANTHROPIC_MULTIAGENT_TYPE, anthropicCloudProvider } from "./anthropic";
import { type ProviderAgentSpec, type ProviderEnvironmentSpec, CloudProviderError } from "./types";

// The F1-F4 parts of the adapter over the real SDK with a scripted fetch:
// agent and environment mapping, session resources, files, egress secrets,
// custom tools, outcomes, memory stores, webhooks and the new events. Never
// reaches the network.
type Recorded = { method: string; path: string; headers: Headers; body: unknown; form: FormData | null };
type Reply = { status?: number; json: unknown };

function scripted(routes: (request: Recorded) => Reply | undefined) {
  const requests: Recorded[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // The SDK probes FormData support with a data: URL before an upload.
    if (href.startsWith("data:")) return new Response("");
    const url = new URL(href);
    const form = init?.body instanceof FormData ? init.body : null;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const request = { method: init?.method ?? "GET", path: url.pathname, headers: new Headers(init?.headers), body, form };
    requests.push(request);
    const reply = routes(request) ?? { status: 404, json: { type: "error", error: { type: "not_found_error", message: "no route" } } };
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const client = new Anthropic({ apiKey: "sk-ant-fake-test", baseURL: "https://anthropic.test.invalid", fetch: fetch as typeof globalThis.fetch, maxRetries: 0 });
  return { provider: anthropicCloudProvider({ apiKey: "sk-ant-fake-test", client }), requests };
}

const agentReply = { json: { id: "agent_1", type: "agent", version: 2 } };

function spec(overrides: Partial<ProviderAgentSpec> = {}): ProviderAgentSpec {
  return {
    name: "Reporter (site)",
    description: "Weekly report",
    system: "You write reports.",
    model: "claude-opus-4-7",
    effort: null,
    webSearch: true,
    webFetch: true,
    web: { allowedDomains: ["*.Example.com", "docs.acme.dev/guides/", "example.com"], blockedDomains: [] },
    mcpServers: [
      { name: "ravi", url: "https://console.test.invalid/mcp/x", permission: "ask", allowTools: ["read_a", "write_b"], askTools: ["write_b"] },
      { name: "crm", url: "https://crm.test.invalid/mcp", permission: "allow", allowTools: [], askTools: ["delete_c"] },
    ],
    skills: [{ skillId: "skill_custom", version: "v3" }],
    officeSkills: ["xlsx", "pdf"],
    customTools: [{ name: "ask_human", description: "Ask the person.", inputSchema: { properties: { question: { type: "string" } }, required: ["question"] } }],
    workflows: true,
    metadata: { ravi_project: "p1" },
    ...overrides,
  };
}

function environment(overrides: Partial<ProviderEnvironmentSpec> = {}): ProviderEnvironmentSpec {
  return {
    name: "ravi-site-reporter",
    type: "cloud",
    networking: "limited",
    allowedHosts: ["api.example.com"],
    packages: { apt: ["jq"], pip: [], npm: [], cargo: ["ripgrep"], gem: ["rake"], go: ["golang.org/x/tools/cmd/goimports@latest"] },
    metadata: { ravi_project: "p1" },
    ...overrides,
  };
}

function signed(body: string, secret: string, overrides: Record<string, string> = {}) {
  const id = "msg_test_1";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { "Webhook-Id": id, "Webhook-Timestamp": timestamp, "Webhook-Signature": `v1,${signature}`, ...overrides };
}

describe("Anthropic adapter: agents and environments", () => {
  test("maps office and custom skills, web filters, MCP policies, ask_human and workflows on create", async () => {
    const { provider, requests } = scripted((request) => (request.method === "POST" && request.path === "/v1/agents" ? agentReply : undefined));
    expect(await provider.upsertAgent(spec(), null)).toEqual({ agentId: "agent_1", version: 2 });
    const body = requests[0]!.body as Record<string, unknown>;
    expect(body.skills).toEqual([
      { type: "anthropic", skill_id: "xlsx" },
      { type: "anthropic", skill_id: "pdf" },
      { type: "custom", skill_id: "skill_custom", version: "v3" },
    ]);
    expect(body.multiagent).toEqual({ type: ANTHROPIC_MULTIAGENT_TYPE, workflows: { type: "enabled" } });
    const tools = body.tools as Record<string, unknown>[];
    expect(tools[0]).toMatchObject({
      type: "agent_toolset_20260401",
      configs: [
        // `*.` dropped (a domain covers its subdomains), lowercase, deduped; search keeps a path.
        { name: "web_search", enabled: true, allowed_domains: ["example.com", "docs.acme.dev/guides"] },
        // fetch takes hosts only.
        { name: "web_fetch", enabled: true, allowed_domains: ["example.com", "docs.acme.dev"] },
      ],
    });
    expect(tools[1]).toEqual({
      type: "mcp_toolset",
      mcp_server_name: "ravi",
      default_config: { enabled: true, permission_policy: { type: "always_ask" } },
      // An always-ask tool never becomes always_allow, even when listed as a read tool.
      configs: [{ name: "read_a", permission_policy: { type: "always_allow" } }],
    });
    expect(tools[2]).toEqual({
      type: "mcp_toolset",
      mcp_server_name: "crm",
      default_config: { enabled: true, permission_policy: { type: "always_allow" } },
      configs: [{ name: "delete_c", permission_policy: { type: "always_ask" } }],
    });
    expect(tools[3]).toEqual({
      type: "custom",
      name: "ask_human",
      description: "Ask the person.",
      input_schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    });
  });

  test("an update sends multiagent null to turn workflows off; a create omits it; blocked domains map too", async () => {
    const { provider, requests } = scripted((request) => (request.method === "POST" && request.path.startsWith("/v1/agents") ? agentReply : undefined));
    const plain = spec({ workflows: false, customTools: [], web: { allowedDomains: [], blockedDomains: ["Ads.example.com/path"] }, webSearch: false });
    await provider.upsertAgent(plain, { agentId: "agent_1", version: 1 });
    await provider.upsertAgent(plain, null);
    const [update, create] = requests.map((request) => request.body as Record<string, unknown>);
    expect(requests[0]!.path).toBe("/v1/agents/agent_1");
    expect(update).toMatchObject({ multiagent: null, version: 1 });
    expect(create && "multiagent" in create).toBe(false);
    const configs = ((create!.tools as Record<string, unknown>[])[0] as { configs: unknown[] }).configs;
    expect(configs).toEqual([
      { name: "web_search", enabled: false },
      { name: "web_fetch", enabled: true, blocked_domains: ["ads.example.com"] },
    ]);
  });

  test("environments: self-hosted is only its type, cloud carries every package manager", async () => {
    const { provider, requests } = scripted((request) =>
      request.method === "POST" && request.path === "/v1/environments" ? { json: { id: `env_${requests.length}`, type: "environment" } } : undefined,
    );
    await provider.ensureEnvironment(environment({ type: "self_hosted" }), null);
    await provider.ensureEnvironment(environment(), null);
    expect(requests[0]!.body).toMatchObject({ name: "ravi-site-reporter", config: { type: "self_hosted" } });
    expect((requests[0]!.body as { config: Record<string, unknown> }).config).toEqual({ type: "self_hosted" });
    expect(requests[1]!.body).toMatchObject({
      config: {
        type: "cloud",
        networking: { type: "limited", allowed_hosts: ["api.example.com"], allow_mcp_servers: true, allow_package_managers: true },
        packages: { apt: ["jq"], pip: [], npm: [], cargo: ["ripgrep"], gem: ["rake"], go: ["golang.org/x/tools/cmd/goimports@latest"] },
      },
    });
  });

  test("an existing environment of the same type is updated; another type or a missing one gets a new environment", async () => {
    const current: Record<string, { type: string; archived: boolean }> = {
      env_cloud: { type: "cloud", archived: false },
      env_hosted: { type: "self_hosted", archived: false },
    };
    const { provider, requests } = scripted((request) => {
      const id = request.path.split("/")[3];
      if (request.method === "GET" && id && current[id]) {
        return { json: { id, type: "environment", archived_at: current[id]!.archived ? "2026-10-01T00:00:00Z" : null, config: { type: current[id]!.type } } };
      }
      if (request.method === "POST" && id && current[id]) return { json: { id, type: "environment" } };
      if (request.method === "POST" && request.path === "/v1/environments") return { json: { id: "env_new", type: "environment" } };
      return undefined;
    });
    expect(await provider.ensureEnvironment(environment(), "env_cloud")).toEqual({ environmentId: "env_cloud" });
    expect(await provider.ensureEnvironment(environment(), "env_hosted")).toEqual({ environmentId: "env_new" });
    expect(await provider.ensureEnvironment(environment(), "env_gone")).toEqual({ environmentId: "env_new" });
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /v1/environments/env_cloud",
      "POST /v1/environments/env_cloud",
      "GET /v1/environments/env_hosted",
      "POST /v1/environments",
      "GET /v1/environments/env_gone",
      "POST /v1/environments",
    ]);
  });
});

describe("Anthropic adapter: run resources", () => {
  test("a session mounts files read-only and memory stores with their instructions", async () => {
    const { provider, requests } = scripted((request) => (request.path === "/v1/sessions" ? { json: { id: "sesn_1", type: "session" } } : undefined));
    await provider.createSession({
      agentId: "agent_1",
      agentVersion: 2,
      environmentId: "env_1",
      vaultIds: ["vlt_1"],
      budgetCents: 100,
      resources: [],
      files: [{ fileId: "file_1", mountPath: "/mnt/session/inputs/data.csv" }],
      memoryStores: [{ storeId: "memstore_1", access: "read_write", instructions: "x".repeat(5000) }],
      title: "t",
      metadata: {},
    });
    const resources = (requests[0]!.body as { resources: Record<string, unknown>[] }).resources;
    expect(resources[0]).toEqual({ type: "file", file_id: "file_1", mount_path: "/mnt/session/inputs/data.csv" });
    expect(resources[1]).toMatchObject({ type: "memory_store", memory_store_id: "memstore_1", access: "read_write" });
    expect((resources[1]!.instructions as string).length).toBe(4096);
  });

  test("files upload as multipart through the GA Files API and a deleted file stays deleted", async () => {
    const { provider, requests } = scripted((request) => {
      if (request.method === "POST" && request.path === "/v1/files") return { json: { id: "file_9", type: "file", filename: "data.csv", size_bytes: 3 } };
      if (request.method === "DELETE" && request.path === "/v1/files/file_9") return { json: { id: "file_9", type: "file_deleted" } };
      return undefined;
    });
    const uploaded = await provider.uploadFile({ name: "data.csv", bytes: new TextEncoder().encode("a,b"), mimeType: "text/csv" });
    expect(uploaded).toEqual({ fileId: "file_9" });
    const file = requests[0]!.form?.get("file");
    expect(file).toBeInstanceOf(File);
    expect((file as File).name).toBe("data.csv");
    expect(await (file as File).text()).toBe("a,b");
    expect(requests[0]!.headers.get("anthropic-beta") ?? "").not.toContain(ANTHROPIC_MANAGED_AGENTS_BETA);
    await provider.deleteFile("file_9");
    await provider.deleteFile("file_gone");
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/files", "DELETE /v1/files/file_9", "DELETE /v1/files/file_gone"]);
  });

  test("an egress secret is a vault environment variable limited to its hosts", async () => {
    const { provider, requests } = scripted((request) =>
      request.path === "/v1/vaults/vlt_1/credentials" ? { json: { id: "vcrd_1", type: "vault_credential" } } : undefined,
    );
    const secretValue = randomBytes(12).toString("hex");
    expect(await provider.addEgressSecret("vlt_1", { name: "ACME_TOKEN", value: secretValue, hosts: ["api.acme.test", "*.acme.test"] })).toEqual({
      credentialId: "vcrd_1",
    });
    expect(requests[0]!.body).toEqual({
      display_name: "Ravi secret ACME_TOKEN",
      auth: {
        type: "environment_variable",
        secret_name: "ACME_TOKEN",
        secret_value: secretValue,
        networking: { type: "limited", allowed_hosts: ["api.acme.test", "*.acme.test"] },
      },
    });
    const refused = await provider.addEgressSecret("vlt_1", { name: "ACME_TOKEN", value: secretValue, hosts: [] }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ kind: "invalid_request" });
    expect((refused as Error).message).not.toContain(secretValue);
    expect(requests).toHaveLength(1);
  });

  test("answers a custom tool and defines an outcome as session events", async () => {
    const { provider, requests } = scripted((request) => (request.path === "/v1/sessions/sesn_1/events" ? { json: { data: [] } } : undefined));
    await provider.answerCustomTool("sesn_1", "sevt_tool", { text: "Ship it on Friday." });
    await provider.answerCustomTool("sesn_1", "sevt_tool2", { text: "No answer in time.", isError: true });
    await provider.defineOutcome("sesn_1", { description: "The report.", rubric: "Has a table of totals.", maxIterations: 2 });
    expect(requests.map((request) => (request.body as { events: unknown[] }).events[0])).toEqual([
      { type: "user.custom_tool_result", custom_tool_use_id: "sevt_tool", content: [{ type: "text", text: "Ship it on Friday." }] },
      { type: "user.custom_tool_result", custom_tool_use_id: "sevt_tool2", content: [{ type: "text", text: "No answer in time." }], is_error: true },
      { type: "user.define_outcome", description: "The report.", rubric: { type: "text", content: "Has a table of totals." }, max_iterations: 2 },
    ]);
  });

  test("memory stores use their own beta header only, and archiving a missing store is not an error", async () => {
    const { provider, requests } = scripted((request) => {
      if (request.method === "POST" && request.path === "/v1/memory_stores") return { json: { id: "memstore_1", type: "memory_store", name: "m" } };
      if (request.path === "/v1/memory_stores/memstore_1/archive") return { json: { id: "memstore_1", type: "memory_store" } };
      return undefined;
    });
    expect(await provider.createMemoryStore({ name: "Reporter memory", description: "d", metadata: { ravi_agent: "a1" } })).toEqual({ storeId: "memstore_1" });
    await provider.archiveMemoryStore("memstore_1");
    await provider.archiveMemoryStore("memstore_gone");
    expect(requests[0]!.body).toEqual({ name: "Reporter memory", description: "d", metadata: { ravi_agent: "a1" } });
    for (const request of requests) {
      const header = request.headers.get("anthropic-beta") ?? "";
      expect(header).toContain("agent-memory-2026-07-22");
      expect(header).not.toContain(ANTHROPIC_MANAGED_AGENTS_BETA);
    }
  });
});

describe("Anthropic adapter: webhooks and events", () => {
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const body = JSON.stringify({ id: "wevt_1", type: "event", created_at: "2026-10-23T12:00:00Z", data: { id: "sesn_1", type: "session.status_idled" } });

  test("verifies a signed delivery with headers in any case", async () => {
    const { provider } = scripted(() => undefined);
    expect(await provider.verifyWebhook({ rawBody: body, headers: signed(body, secret), secret })).toEqual({
      id: "wevt_1",
      type: "session.status_idled",
      resourceId: "sesn_1",
    });
  });

  test("a bad signature, another secret, a stale timestamp or no headers is auth; a foreign payload is invalid_request", async () => {
    const { provider } = scripted(() => undefined);
    const other = `whsec_${randomBytes(24).toString("base64")}`;
    const attempts = [
      { rawBody: `${body} `, headers: signed(body, secret), secret },
      { rawBody: body, headers: signed(body, other), secret },
      { rawBody: body, headers: signed(body, secret, { "Webhook-Timestamp": String(Math.floor(Date.now() / 1000) - 3600) }), secret },
      { rawBody: body, headers: {}, secret },
    ];
    for (const attempt of attempts) {
      const error = await provider.verifyWebhook(attempt).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CloudProviderError);
      expect(error).toMatchObject({ kind: "auth", status: 401 });
    }
    const foreign = JSON.stringify({ hello: "world" });
    const error = await provider.verifyWebhook({ rawBody: foreign, headers: signed(foreign, secret), secret }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "invalid_request", status: 400 });
  });

  test("normalizes custom tool calls, outcome evaluations and workflow runs", async () => {
    const at = "2026-10-23T12:00:00Z";
    const data = [
      { id: "e1", type: "agent.custom_tool_use", processed_at: at, name: "ask_human", input: { question: "Which week?" } },
      { id: "e2", type: "span.outcome_evaluation_end", processed_at: at, result: "needs_revision", iteration: 0, explanation: "Missing totals." },
      { id: "e3", type: "span.outcome_evaluation_end", processed_at: at, result: "satisfied", iteration: 1, explanation: "" },
      { id: "e4", type: "workflow_run.created", processed_at: at, workflow_run_id: "wfr_1", name: "Research" },
      { id: "e5", type: "workflow_run.phase_started", processed_at: at, workflow_run_id: "wfr_1", workflow_run_phase_id: "ph_1" },
      { id: "e6", type: "workflow_run.status_idle", processed_at: at, workflow_run_id: "wfr_1" },
      { id: "e7", type: "workflow_run.status_ended", processed_at: at, workflow_run_id: "wfr_1", result: { type: "completed" } },
      { id: "e8", type: "workflow_run.error", processed_at: at, workflow_run_id: null, error: { type: "invalid_workflow", message: "No phases." } },
      { id: "e9", type: "workflow_run.error", processed_at: at, workflow_run_id: "wfr_2", error: { type: "phase_failed", message: "Boom." } },
    ];
    const { provider } = scripted((request) => (request.path === "/v1/sessions/sesn_1/events" ? { json: { data, next_page: null } } : undefined));
    const page = await provider.listEvents("sesn_1", null, 100);
    expect(page.events.map(({ at: _at, ...rest }) => rest)).toEqual([
      { id: "e1", kind: "custom_tool_use", tool: "ask_human", input: { question: "Which week?" } },
      { id: "e2", kind: "outcome", result: "needs_revision", iteration: 0, feedback: "Missing totals." },
      { id: "e3", kind: "outcome", result: "satisfied", iteration: 1, feedback: null },
      { id: "e4", kind: "workflow", runId: "wfr_1", status: "created", open: true, detail: "Research" },
      { id: "e5", kind: "workflow", runId: "wfr_1", status: "running", open: true, detail: "Phase ph_1 started" },
      { id: "e6", kind: "workflow", runId: "wfr_1", status: "idle", open: true, detail: null },
      { id: "e7", kind: "workflow", runId: "wfr_1", status: "ended", open: false, detail: "completed" },
      { id: "e8", kind: "workflow", runId: "", status: "error", open: false, detail: "invalid_workflow: No phases." },
      { id: "e9", kind: "workflow", runId: "wfr_2", status: "error", open: true, detail: "phase_failed: Boom." },
    ]);
  });
});
