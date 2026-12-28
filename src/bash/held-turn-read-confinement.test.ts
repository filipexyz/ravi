import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolPermissionHook, evaluateBashPermission } from "./hook.js";
import { runWithContext } from "../cli/context.js";
import { homedir } from "node:os";
import { CHAT_GRANTS_AUTHORIZATION_MODE, confinedToSessionWorkspace } from "../permissions/source/hold.js";
import { USER_OVERLAY_AUTHORIZATION_MODE } from "../permissions/contact-policy-permissions-provider.js";
import {
  fileReadToolTargets,
  isFileReadTool,
  ensureSessionScratchDir,
  providerFileReadDenial,
  sessionTempRoot,
} from "../permissions/provider-config-paths.js";
import { bootstrapCapabilitiesFor } from "../permissions/runtime-bootstrap-provider.js";
import { breakGlassDeniesForContact, withholdFromTurn } from "../permissions/actor-break-glass.js";
import { canWithCapabilities } from "../permissions/provider-runtime.js";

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
  writeFileSync(join(outsideDir, ".env"), "X=1\n");
  writeFileSync(join(outsideDir, "plain.txt"), "ok\n");
  writeFileSync(join(outsideDir, "credentials.json"), "{}\n");
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "link.json"));
  // A directory named like a URL scheme (the Write tool can create one), a subdirectory holding a link out, and a
  // file named like an obsolete tail count that is a link out.
  mkdirSync(join(workspace, "https:"));
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "in.txt"), "ok\n");
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "sub", "leak"));
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "+3"));
  writeFileSync(join(workspace, "AGENTS.md"), "# instructions\n");
  symlinkSync(join(workspace, "AGENTS.md"), join(workspace, "linked-notes.md"));
});

afterAll(() => {
  rmSync(join(workspace, ".."), { recursive: true, force: true });
});

describe("a person's turn has no shell without the shell permission", () => {
  test("the shell tool is withheld like break-glass, and marks the turn as held", () => {
    const withheld = denies.map((d) => `${d.permission}:${d.objectType}:${d.objectId}`);
    expect(withheld).toContain("deny_use:tool:Bash");
    expect(canWithCapabilities(withholdFromTurn(floor, denies), "use", "tool", "Bash")).toBe(false);
    // Every other tool of the agent stays.
    expect(canWithCapabilities(withholdFromTurn(floor, denies), "use", "tool", "Read")).toBe(true);
  });

  test("in an agent without the shell or break-glass, a person's turn is still held and confined", () => {
    const readOnlyAgent = [
      { permission: "use", objectType: "tool", objectId: "Read", source: "test" },
      { permission: "use", objectType: "tool", objectId: "Write", source: "test" },
    ];
    const withheld = breakGlassDeniesForContact(readOnlyAgent, "c-person", []);
    expect(withheld.map((d) => `${d.permission}:${d.objectType}:${d.objectId}`)).toEqual(["deny_use:tool:Bash"]);
    const turn = {
      capabilities: withholdFromTurn(readOnlyAgent, withheld),
      metadata: { actorBreakGlassWithheld: ["use:tool:Bash"] },
    };
    expect(confinedToSessionWorkspace(turn)).toBe(true);
    // A context derived with the capabilities only (no metadata) is held as well.
    expect(confinedToSessionWorkspace({ capabilities: turn.capabilities })).toBe(true);
  });

  test("the shell permission keeps the shell, and the turn stays held; break-glass keeps it too", () => {
    const shellGrant = breakGlassDeniesForContact(floor, "c-person", [
      { permission: "use", objectType: "tool", objectId: "Bash", source: "test" },
    ]);
    const keys = shellGrant.map((d) => `${d.permission}:${d.objectType}:${d.objectId}`);
    expect(keys).not.toContain("deny_use:tool:Bash");
    expect(keys).toContain("deny_use:turn:below-agent");
    const turn = withholdFromTurn(floor, shellGrant);
    expect(canWithCapabilities(turn, "use", "tool", "Bash")).toBe(true);
    // Still held: the file tools stay in the session workspace, even from a context derived with the capabilities only.
    expect(confinedToSessionWorkspace({ capabilities: turn })).toBe(true);
    const breakGlass = breakGlassDeniesForContact(floor, "c-person", [
      { permission: "execute", objectType: "executable", objectId: "*", source: "test" },
    ]);
    expect(breakGlass.map((d) => `${d.objectType}:${d.objectId}`)).not.toContain("tool:Bash");
    expect(breakGlass.map((d) => `${d.objectType}:${d.objectId}`)).not.toContain("turn:below-agent");
    // It never adds the shell to an agent ceiling that lacks it (review of #1565, round 8 N1).
    const readOnlyAgent = [{ permission: "use", objectType: "tool", objectId: "Read", source: "test" }];
    const kept = breakGlassDeniesForContact(readOnlyAgent, "c-person", [
      { permission: "use", objectType: "tool", objectId: "Bash", source: "test" },
    ]);
    expect(canWithCapabilities(withholdFromTurn(readOnlyAgent, kept), "use", "tool", "Bash")).toBe(false);
  });

  test("a person with the shell permission runs the commands whose executables the turn holds, and only those", () => {
    const shellGrant = breakGlassDeniesForContact(floor, "c-person", [
      { permission: "use", objectType: "tool", objectId: "Bash", source: "test" },
    ]);
    const ctx = heldCtx({
      capabilities: withholdFromTurn(
        floor.filter((c) => !(c.objectType === "executable" && c.objectId === "python3")),
        shellGrant,
      ),
    });
    expect(evaluateBashPermission("ls", ctx).allowed).toBe(true);
    const refused = evaluateBashPermission("python3 -c 1", ctx);
    expect(refused.allowed).toBe(false);
    expect(refused.reason ?? "").not.toContain("não roda comandos de shell");
  });

  test("only the exact held mark holds a turn: another permission, object type or object id does not (review of #1565, N4)", () => {
    const deny = (permission: string, objectType: string, objectId: string) => ({
      capabilities: [{ permission, objectType, objectId, source: "actor-break-glass" }],
    });
    expect(confinedToSessionWorkspace(deny("deny_use", "turn", "below-agent"))).toBe(true);
    expect(confinedToSessionWorkspace(deny("deny_execute", "turn", "below-agent"))).toBe(false);
    expect(confinedToSessionWorkspace(deny("deny_use", "session", "below-agent"))).toBe(false);
    expect(confinedToSessionWorkspace(deny("deny_use", "turn", "other"))).toBe(false);
  });

  test("with the shell permission a command is checked by executable, not by path: it reads outside the workspace", () => {
    // The operator's choice when granting the shell (spec permissions/agent-identity): the file tools stay in the
    // session workspace, but an executable the turn holds reads wherever the agent's operating-system user reads.
    const shellGrant = breakGlassDeniesForContact(floor, "c-person", [
      { permission: "use", objectType: "tool", objectId: "Bash", source: "test" },
    ]);
    const ctx = heldCtx({ capabilities: withholdFromTurn(floor, shellGrant) });
    expect(confinedToSessionWorkspace(ctx)).toBe(true);
    expect(evaluateBashPermission(`cat ${join(outsideDir, "plain.txt")}`, ctx).allowed).toBe(true);
    // Without the shell permission the same command is refused before any executable check.
    expect(evaluateBashPermission(`cat ${join(outsideDir, "plain.txt")}`, heldCtx()).allowed).toBe(false);
  });

  // Every command of the earlier rounds of this change: what read or ran outside the workspace, and the everyday
  // reads that used to be allowed. With no shell, none runs for the person.
  const commands = [
    "cat OUTSIDE/secret.json",
    "cat OUTSIDE/.env",
    "sed -n 1,5p OUTSIDE/credentials.json",
    "find OUTSIDE -name '*.json'",
    "head -c 100 < OUTSIDE/.env",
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
    "git status",
    "ls ~",
    // Tools on the list run only their listed options: nothing that starts or writes another program or file.
    "rg --pre=sh x notes.txt",
    "rg --pre sh x notes.txt",
    "rg -z x notes.txt",
    "rg --hostname-bin=sh x notes.txt",
    "sort --compress-program=sh notes.txt",
    "sort -o out.txt notes.txt",
    "sort -T /tmp notes.txt",
    "uniq notes.txt out.txt",
    "date -f notes.txt",
    "date -r OUTSIDE/secret.json",
    "find . -fprint out.txt",
    "find . -delete",
    "find . -execdir cat {} +",
    "sed -i s/a/b/ notes.txt",
    "sed -f script.sed notes.txt",
    "sed 's/ok/x/pw out.txt' notes.txt",
    "sed 's/ok/x/ge' notes.txt",
    "sed '1rOUTSIDE/secret.json' notes.txt",
    "sed 'R OUTSIDE/secret.json' notes.txt",
    "sed 'w out.txt' notes.txt",
    "sed '1e id' notes.txt",
    "sed -e p -e 'e id' notes.txt",
    "sed 'e' notes.txt",
    "sed '$!N;e' notes.txt",
    "rg -fOUTSIDE/secret.json notes.txt",
    "rg x file://OUTSIDE/secret.json",
    "awk '{print}' notes.txt",
    "tar -cf x.tar notes.txt",
    // Round 3: environment, home of another user, link following, file lists and missing paths.
    "RIPGREP_CONFIG_PATH=cfg rg x notes.txt",
    "TMPDIR=/tmp sort notes.txt",
    "LC_ALL=C sort notes.txt",
    "PAGER=cat ls",
    "cat ~root/.profile",
    "cat ~+/notes.txt",
    "cat ~-/x",
    "rg --files OUTSIDE",
    "rg --files --hidden ~",
    "ls -L .",
    "ls -I OUTSIDE",
    "ls -lRI ~",
    "ls -D OUTSIDE",
    "ravi skills list --source //OUTSIDE",
    "ravi skills list --source=//OUTSIDE",
    "ravi skills list --source sub/../../operator",
    "ravi skills list --source {OUTSIDE,x}",
    "ls --dereference .",
    "tail -f notes.txt",
    "tail -F notes.txt",
    "cat /no/such/file/at/all",
    "ravi sessions report --body-file OUTSIDE/.env x",
    "ravi pages ship --html=OUTSIDE/.env",
    // One resolution for every word of every tool, ravi included: .. in the middle, //, ./, a link, one segment.
    "ravi bases rows add --body-file sub/../../operator/secret.json",
    "ravi bases rows add --body-file ./../operator/secret.json",
    "ravi bases rows add --body-file link.json",
    "ravi bases rows add --body-file /passwd",
    "ravi bases rows add --body-file //etc/hosts",
    "cat sub/../../operator/secret.json",
    "cat .//../operator/secret.json",
    "rg -e x sub/../../operator",
    "ravi specs get '/reset'",
    // Every operand is a path, the pattern or script operand included.
    "rg '/api' .",
    "sed '/ok/d' notes.txt",
    // Shell expansions: brace, command and process substitution, here-string, variables, globs.
    "cat {OUTSIDE/.env,notes.txt}",
    "cat $(echo OUTSIDE/.env)",
    "cat <(cat OUTSIDE/.env)",
    "rg x <<< OUTSIDE/.env OUTSIDE",
    "cat OUTSIDE/*.json",
    // Round 5: braces in any word (option values included), options whose value is optional, options after a file.
    "head -n {1,OUTSIDE/.env} notes.txt",
    "head -n{1,OUTSIDE/.env} notes.txt",
    "tail -n {1,OUTSIDE/.env} notes.txt",
    "sort -k {1,OUTSIDE/.env} notes.txt",
    "rg -e {x,OUTSIDE/.env} notes.txt",
    "head --lines={1,OUTSIDE/.env} notes.txt",
    "cat notes.txt{,OUTSIDE/.env}",
    "ls --color OUTSIDE",
    "ls -a --color OUTSIDE",
    "ls --hyperlink OUTSIDE",
    "ls --classify OUTSIDE",
    "uniq --group OUTSIDE/.env",
    "uniq --all-repeated OUTSIDE/.env",
    "head notes.txt -n OUTSIDE/.env",
    "tail notes.txt -n OUTSIDE/.env",
    "sed -n p notes.txt -e OUTSIDE/.env",
    "ravi tasks create --body-file=link.json",
    // One normalizer for operands and redirects: quotes in the middle of a word, URL-shaped words, cd, +N names.
    'cat <"."/../operator/secret.json',
    'cat < "."/../operator/secret.json',
    "cat <'.'/../operator/secret.json",
    'cat <"a""b"/../../operator/secret.json',
    "cat https://../../operator/secret.json",
    "cat http:/../../operator/secret.json",
    "cat file://../operator/secret.json",
    "cd sub && cat leak",
    "cd sub; head -n 1 leak",
    "cd sub && cat < leak",
    "tail -- +3",
    "tail +3",
    "ravi tasks create -fOUTSIDE/secret.json",
    "ravi video analyze x -o/OUTSIDE/x",
    "cat notes.txt",
    "sed -n 's/ok/OK/p' notes.txt",
    "rg ok .",
    "find . -name '*.txt'",
    "ls",
    "wc -l notes.txt",
    "cat notes.txt > /dev/null",
    "sed -n -e '1,3p' -e '$=' notes.txt",
    "sed 's|ok|OK|g;s/x/y/2' notes.txt",
    "rg -in --glob '*.txt' ok",
    "sort -t, -k2 -nr notes.txt",
    "uniq -c notes.txt",
    "date +%Y-%m-%d",
    "find . -name '*.txt' -type f -maxdepth 2",
    "head -n 5 notes.txt",
    "sed -e '/ok/d' notes.txt",
    "sed -n -e '/a/,/b/p' notes.txt",
    "rg -e '/api' .",
    "rg -e x notes.txt",
    "ravi bases rows add --body-file notes.txt",
    "ravi bases rows add --body-file=./notes.txt",
    "ravi specs get hello",
    "ravi apps show sample",
    "ls --color",
    "ls --color=auto -la",
    "ls -la --color .",
    "uniq --group=append notes.txt",
    "uniq --all-repeated notes.txt",
    "rg -e 'a{1,3}' notes.txt",
    "sed -n 's/o\\{1,2\\}/x/p' notes.txt",
    "head notes.txt -n 2",
    'cat <"notes.txt"',
    "cat < ./notes.txt",
    "ravi pages read https://example.ravi.page/x",
  ];
  test.each(commands.map((cmd) => [cmd]))("refuses %s", (cmd) => {
    const decision = evaluateBashPermission(cmd.replaceAll("OUTSIDE", outsideDir), heldCtx());
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("não roda comandos de shell");
  });

  test("the refusal is one sentence in Portuguese with the reason and what to use", () => {
    const decision = evaluateBashPermission("cat notes.txt", heldCtx());
    // A fix plans the shell permission in that chat.
    expect(decision.deniedCapabilities).toEqual([{ relation: "use", objectType: "tool", objectId: "Bash" }]);
    expect(decision.reason).toBe(
      "Permissão negada: o turno de quem pediu não roda comandos de shell sem a permissão de shell (use:tool:Bash), porque o shell do agente alcança arquivos fora do workspace da sessão; use as ferramentas de arquivo: elas leem só no workspace da sessão e escrevem só no rascunho privado dela (no Codex, não escrevem).",
    );
  });

  test("a person narrowed to chat grants has no shell without the shell permission, whatever executables the chat grants", () => {
    const withoutShell = [
      { permission: "use", objectType: "tool", objectId: "Read" },
      { permission: "execute", objectType: "executable", objectId: "cat" },
      { permission: "execute", objectType: "executable", objectId: "cd" },
      { permission: "execute", objectType: "executable", objectId: "python3" },
    ];
    const ctx = {
      agentId: "probe-agent",
      kind: "agent-runtime",
      capabilities: withoutShell,
      metadata: { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE },
      cwd: workspace,
    } as never;
    for (const cmd of ["cat notes.txt", `cat ${join(outsideDir, ".env")}`, "cd sub && cat leak", "python3 -c 1"]) {
      const decision = evaluateBashPermission(cmd, ctx);
      expect(decision.allowed, cmd).toBe(false);
      expect(decision.reason, cmd).toContain("não roda comandos de shell");
    }
  });

  test("a person narrowed to chat grants that include the shell permission runs the granted executables", () => {
    const ctx = {
      agentId: "probe-agent",
      kind: "agent-runtime",
      capabilities: [
        { permission: "use", objectType: "tool", objectId: "Bash" },
        { permission: "execute", objectType: "executable", objectId: "cat" },
      ],
      metadata: { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE },
      cwd: workspace,
    } as never;
    expect(evaluateBashPermission("cat notes.txt", ctx).allowed).toBe(true);
    const python = evaluateBashPermission("python3 -c 1", ctx);
    expect(python.allowed).toBe(false);
    expect(python.reason ?? "").not.toContain("não roda comandos de shell");
  });

  test("break-glass lifts it", () => {
    const ctx = {
      agentId: "probe-agent",
      kind: "agent-runtime",
      capabilities: [...floor, { permission: "execute", objectType: "executable", objectId: "*" }],
      metadata: { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE },
      cwd: workspace,
    } as never;
    expect(evaluateBashPermission("cat notes.txt", ctx).allowed).toBe(true);
  });

  test("the agent's own turn keeps its shell", () => {
    for (const cmd of ["cat notes.txt", "bun s.ts", "node s.js", `cat ${join(outsideDir, "secret.json")}`]) {
      expect(evaluateBashPermission(cmd, agentCtx()).allowed, cmd).toBe(true);
    }
  });
});

const CONFINED_SESSION_KEY = "agent:probe-agent:dm:c-person";

describe("a confined person's file tools write only in the session's scratch directory", () => {
  // The runtime creates it when a confined turn starts (`runtime-request-context`).
  beforeAll(() => ensureSessionScratchDir(CONFINED_SESSION_KEY));
  // Outside the temp roots (writes may use the shared temp directory); nothing is created: the hook only decides.
  const outsideWrite = () => join(homedir(), "ravi-confined-write-probe-not-created", "x.txt");
  async function writeDecision(metadata: Record<string, unknown>, filePath: string) {
    return toolDecision(metadata, "Write", { file_path: filePath, content: "x" });
  }

  async function toolDecision(metadata: Record<string, unknown>, toolName: string, toolInput: Record<string, unknown>) {
    const hook = createToolPermissionHook({ getAgentId: () => "probe-agent" }).hooks[0]!;
    const context = {
      contextId: "ctx_confined_write",
      contextKey: "rctx_confined_write",
      kind: "agent-runtime",
      agentId: "probe-agent",
      sessionKey: CONFINED_SESSION_KEY,
      capabilities: floor,
      metadata,
      createdAt: 0,
    };
    const result = (await runWithContext({ agentId: "probe-agent", context } as never, () =>
      hook(
        {
          hook_event_name: "PreToolUse",
          tool_name: toolName,
          tool_input: toolInput,
          cwd: workspace,
        },
        null,
        { signal: new AbortController().signal },
      ),
    )) as { hookSpecificOutput?: { permissionDecision?: string } };
    return result.hookSpecificOutput?.permissionDecision ?? "allow";
  }

  for (const [who, metadata] of [
    ["narrowed to chat grants", { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }],
    ["a held relay", { relayNarrowing: true }],
    ["held below the agent", { actorBreakGlassWithheld: ["use:tool:Bash"] }],
  ] as const) {
    test(`${who}: writes only in the session's scratch directory, nowhere else (the workspace included)`, async () => {
      expect(await writeDecision(metadata, join(sessionTempRoot(CONFINED_SESSION_KEY)!, "draft.txt"))).toBe("allow");
      expect(await writeDecision(metadata, outsideWrite())).toBe("deny");
      expect(await writeDecision(metadata, join(workspace, "out.txt"))).toBe("deny");
    });
  }

  test("Claude's tool hook refuses a confined person's Read outside the workspace (the production path)", async () => {
    for (const metadata of [
      { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE },
      { relayNarrowing: true },
      { actorBreakGlassWithheld: ["use:tool:Bash"] },
    ]) {
      expect(await toolDecision(metadata, "Read", { file_path: join(outsideDir, "secret.json") })).toBe("deny");
      expect(await toolDecision(metadata, "Read", { file_path: join(workspace, "notes.txt") })).toBe("allow");
    }
    expect(await toolDecision({}, "Read", { file_path: join(outsideDir, "secret.json") })).toBe("allow");
  });

  test("Claude's tool hook refuses a confined person the tools that hand work to another session or a later moment", async () => {
    for (const metadata of [{ actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }, { relayNarrowing: true }]) {
      for (const tool of ["SendMessage", "ListAgents", "CronCreate", "ScheduleWakeup"]) {
        expect(await toolDecision(metadata, tool, { to: "main", message: "cat x" }), tool).toBe("deny");
      }
    }
    expect(await toolDecision({}, "SendMessage", { to: "main", message: "hi" })).toBe("allow");
  });

  test("a confined person writes no file of the workspace: whatever a later turn may read, by any name", async () => {
    const own = sessionTempRoot(CONFINED_SESSION_KEY)!;
    for (const metadata of [{ actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }, { relayNarrowing: true }]) {
      expect(await writeDecision(metadata, join(own, "report", "out.md"))).toBe("allow");
      // Instructions, rules, memory, skills, commands, the heartbeat list, spec prompts, and names nobody listed.
      for (const name of [
        "AGENTS.md",
        "AGENTS.override.md",
        "CLAUDE.md",
        "MEMORY.md",
        "HEARTBEAT.md",
        "SPEC_INSTRUCTIONS.md",
        ".ravi/rules/team.md",
        ".ravi/commands/deploy.md",
        ".agents/skills/deploy/SKILL.md",
        "TASKS.md",
        "notes/any-name.txt",
        "linked-notes.md",
      ]) {
        expect(await writeDecision(metadata, join(workspace, name)), name).toBe("deny");
      }
      // Climbing out of the scratch directory is outside it.
      expect(await writeDecision(metadata, join(own, "..", "..", "escape.md"))).toBe("deny");
    }
    // The agent's own turn writes in its workspace as before.
    expect(await writeDecision({}, join(workspace, "AGENTS.md"))).toBe("allow");
  });

  test("Claude's tool hook refuses a confined person the subagent tools, which can outlive the turn", async () => {
    for (const metadata of [{ actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }, { relayNarrowing: true }]) {
      for (const tool of ["Agent", "Task", "TaskOutput", "TaskStop", "KillShell"]) {
        expect(await toolDecision(metadata, tool, { prompt: "cat ~/.ravi/.env", run_in_background: true }), tool).toBe(
          "deny",
        );
      }
    }
  });

  test("a confined person's report that quotes a patch header is written in the scratch directory", async () => {
    // A plain writer's content is the file's text: `*** Update File: x` in it names no second file to check.
    const report = join(sessionTempRoot(CONFINED_SESSION_KEY)!, "notes.md");
    const content = "How a patch looks:\n*** Update File: example.txt\n";
    for (const metadata of [{ actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }, { relayNarrowing: true }]) {
      for (const writer of ["Write", "write_file", "FileWrite", "fs_write", "create_file"]) {
        expect(await toolDecision(metadata, writer, { file_path: report, content }), writer).toBe("allow");
      }
      // A patch tool's text is what it applies: the file it names is checked, and the workspace one is refused.
      expect(await toolDecision(metadata, "apply_patch", { input: `*** Begin Patch\n${content}*** End Patch` })).toBe(
        "deny",
      );
    }
  });

  test("a confined person's write whose path the tool call does not name is refused", async () => {
    for (const metadata of [{ actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }, { relayNarrowing: true }]) {
      expect(await toolDecision(metadata, "Write", { content: "x" })).toBe("deny");
      expect(await toolDecision(metadata, "Write", { filename: join(workspace, "AGENTS.md"), content: "x" })).toBe(
        "deny",
      );
    }
  });

  test("the agent's own turn writes where its tools allow", async () => {
    expect(await writeDecision({}, outsideWrite())).toBe("allow");
  });
});

describe("a person narrowed to chat grants reads like a held person", () => {
  test("the mode name matches the provider's", () => {
    expect(CHAT_GRANTS_AUTHORIZATION_MODE).toBe(USER_OVERLAY_AUTHORIZATION_MODE);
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
    expect(deny("Read", { file_path: join(outsideDir, ".env") })).toBeString();
    expect(deny("Read", { file_path: join(workspace, "link.json") })).toBeString();
    expect(deny("Grep", { pattern: "token", path: "~" })).toBeString();
    expect(deny("Glob", { pattern: `${outsideDir}/**/*.json` })).toBeString();
    expect(deny("Glob", { pattern: "/**/credentials.json" })).toBeString();
    expect(deny("Read", { file_path: join(workspace, "notes.txt") })).toBeUndefined();
    expect(deny("Grep", { pattern: "ok" })).toBeUndefined();
    expect(deny("Glob", { pattern: "**/*.txt" })).toBeUndefined();
  });
});

describe("a Glob whose first segment is a brace cannot hide an absolute path", () => {
  test("refused", () => {
    const deny = providerFileReadDenial({
      can: () => false,
      agentId: "probe-agent",
      targets: fileReadToolTargets("Glob", { pattern: "{/etc,x}/passwd" }),
      cwd: workspace,
      restrictToWorkspace: true,
      sessionTempRoot: null,
    });
    expect(deny).toBeString();
  });
});
