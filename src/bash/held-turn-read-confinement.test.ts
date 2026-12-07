import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateBashPermission } from "./hook.js";
import { CHAT_GRANTS_AUTHORIZATION_MODE } from "../permissions/source/hold.js";
import { USER_OVERLAY_AUTHORIZATION_MODE } from "../permissions/contact-policy-permissions-provider.js";
import { fileReadToolTargets, isFileReadTool, providerFileReadDenial } from "../permissions/provider-config-paths.js";
import { bootstrapCapabilitiesFor } from "../permissions/runtime-bootstrap-provider.js";
import { breakGlassDeniesForContact, withholdFromTurn } from "../permissions/actor-break-glass.js";

// A person's turn in an agent that holds only the bootstrap floor (no break-glass), as
// turn-power builds it: the floor plus the denies for what the person does not hold.
const floor = bootstrapCapabilitiesFor("agent");
const denies = breakGlassDeniesForContact(floor, "c-person", []);

let workspace: string;
let outsideDir: string;

function heldCtx(extra: Record<string, unknown> = {}) {
  return {
    agentId: "probe-agent",
    kind: "agent-runtime",
    sessionKey: "agent:probe-agent:dm:c-person",
    capabilities: withholdFromTurn(floor, denies),
    metadata: { actorBreakGlassWithheld: denies.map((d) => `${d.permission.slice(5)}:${d.objectType}:${d.objectId}`) },
    cwd: workspace,
    ...extra,
  } as never;
}

function agentCtx() {
  return { agentId: "probe-agent", kind: "agent-runtime", capabilities: floor, cwd: workspace } as never;
}

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "held-read-")));
  workspace = join(base, "ws");
  outsideDir = join(base, "operator");
  mkdirSync(workspace);
  mkdirSync(outsideDir);
  writeFileSync(join(workspace, "notes.txt"), "ok\n");
  writeFileSync(join(outsideDir, "secret.json"), "{}\n");
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "link.json"));
});

afterAll(() => {
  rmSync(join(workspace, ".."), { recursive: true, force: true });
});

describe("person turn below the agent: arbitrary-code interpreters", () => {
  test("bun and node are withheld from a person who does not hold them", () => {
    const withheld = denies.map((d) => `${d.permission}:${d.objectType}:${d.objectId}`);
    expect(withheld).toContain("deny_execute:executable:bun");
    expect(withheld).toContain("deny_execute:executable:node");
  });

  test("a person holding bun keeps it", () => {
    const own = breakGlassDeniesForContact(floor, "c-person", [
      { permission: "execute", objectType: "executable", objectId: "bun", source: "test" },
    ]);
    expect(own.map((d) => d.objectId)).not.toContain("bun");
  });

  test("the held turn cannot run a script with bun or node", () => {
    expect(evaluateBashPermission("bun s.ts", heldCtx()).allowed).toBe(false);
    expect(evaluateBashPermission("node s.js", heldCtx()).allowed).toBe(false);
  });

  test("the agent's own turn keeps its interpreters", () => {
    expect(evaluateBashPermission("bun s.ts", agentCtx()).allowed).toBe(true);
  });
});

describe("person turn below the agent: reads stay in the session workspace", () => {
  const refused = [
    "cat OUTSIDE/secret.json",
    "cat ~/.ravi/.env",
    "sed -n 1,5p ~/.ravi/credentials.json",
    "find ~/.ravi -name '*.json'",
    "head -c 100 < ~/.ravi/.env",
    "cat $HOME/.ravi/.env",
    "cat ~/.r*/.env",
    "cd ~ && cat .ravi/.env",
    "cd && cat .ravi/.env",
    "cat ../operator/secret.json",
    "cat link.json",
    "find . -name x | xargs cat",
    "find . -type l -exec cat {} +",
    "find -L . -name secret.json",
    "rg --follow token .",
    "sed '1r /etc/hosts' notes.txt",
    "git --git-dir=/tmp/x log",
    "ls ~",
  ];
  test.each(refused.map((cmd) => [cmd]))("refuses %s", (cmd) => {
    const decision = evaluateBashPermission(cmd.replaceAll("OUTSIDE", outsideDir), heldCtx());
    expect(decision.allowed).toBe(false);
  });

  const allowed = [
    "cat notes.txt",
    "sed -n 's/ok/OK/p' notes.txt",
    "rg ok .",
    "find . -name '*.txt'",
    "ls",
    "wc -l notes.txt",
    "git status",
    "cat notes.txt > /dev/null",
    "ravi apps show sample",
  ];
  test.each(allowed.map((cmd) => [cmd]))("allows %s", (cmd) => {
    const decision = evaluateBashPermission(cmd, heldCtx());
    if (!decision.allowed) console.log(cmd, decision);
    expect(decision.allowed).toBe(true);
  });

  test("a bare name that exists in a working directory inside the operator's state is refused", () => {
    const previous = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = outsideDir;
    try {
      expect(evaluateBashPermission("cat secret.json", heldCtx({ cwd: outsideDir })).allowed).toBe(false);
      // A bare word that names nothing there is a subcommand, not a file.
      expect(evaluateBashPermission("ravi apps show sample", heldCtx({ cwd: outsideDir })).allowed).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = previous;
    }
  });

  test("the agent's own turn is not confined by this rule", () => {
    expect(evaluateBashPermission(`cat ${join(outsideDir, "secret.json")}`, agentCtx()).allowed).toBe(true);
  });
});

describe("a person narrowed to chat grants reads like a held person", () => {
  test("the mode name matches the provider's", () => {
    expect(CHAT_GRANTS_AUTHORIZATION_MODE).toBe(USER_OVERLAY_AUTHORIZATION_MODE);
  });

  test("a chat grant to cat does not reach the operator's files", () => {
    const ctx = {
      agentId: "probe-agent",
      kind: "agent-runtime",
      capabilities: floor,
      metadata: { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE },
      cwd: workspace,
    } as never;
    expect(evaluateBashPermission("cat ~/.ravi/.env", ctx).allowed).toBe(false);
    expect(evaluateBashPermission("cat notes.txt", ctx).allowed).toBe(true);
  });
});

describe("file-reading tools of a held person", () => {
  const can = () => false;
  const deny = (tool: string, input: Record<string, unknown>) =>
    providerFileReadDenial({
      can,
      agentId: "probe-agent",
      targets: fileReadToolTargets(tool, input),
      cwd: workspace,
      restrictToWorkspace: true,
      sessionTempRoot: null,
    });

  test("Read, Grep, Glob and provider aliases are file reads", () => {
    for (const tool of ["Read", "Grep", "Glob", "read_file", "grep", "glob", "view_image"])
      expect(isFileReadTool(tool)).toBe(true);
    expect(isFileReadTool("Bash")).toBe(false);
  });

  test("outside the workspace is refused, inside allowed", () => {
    expect(deny("Read", { file_path: join(outsideDir, "secret.json") })).toBeString();
    expect(deny("Read", { file_path: "~/.ravi/.env" })).toBeString();
    expect(deny("Read", { file_path: join(workspace, "link.json") })).toBeString();
    expect(deny("Grep", { pattern: "token", path: "~" })).toBeString();
    expect(deny("Glob", { pattern: "~/.ravi/**/*.json" })).toBeString();
    expect(deny("Glob", { pattern: "/**/credentials.json" })).toBeString();
    expect(deny("Read", { file_path: join(workspace, "notes.txt") })).toBeUndefined();
    expect(deny("Grep", { pattern: "ok" })).toBeUndefined();
    expect(deny("Glob", { pattern: "**/*.txt" })).toBeUndefined();
  });
});
