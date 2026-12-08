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
  writeFileSync(join(outsideDir, ".env"), "X=1\n");
  writeFileSync(join(outsideDir, "credentials.json"), "{}\n");
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "link.json"));
  // A directory named like a URL scheme (the Write tool can create one), a subdirectory holding a link out, and a
  // file named like an obsolete tail count that is a link out.
  mkdirSync(join(workspace, "https:"));
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "in.txt"), "ok\n");
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "sub", "leak"));
  symlinkSync(join(outsideDir, "secret.json"), join(workspace, "+3"));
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
  test.each(allowed.map((cmd) => [cmd]))("allows %s", (cmd) => {
    const decision = evaluateBashPermission(cmd, heldCtx());
    if (!decision.allowed) console.log(cmd, decision);
    expect(decision.allowed).toBe(true);
  });

  test("a working directory inside the operator's state reads nothing", () => {
    const previous = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = outsideDir;
    try {
      expect(evaluateBashPermission("cat secret.json", heldCtx({ cwd: outsideDir })).allowed).toBe(false);
      // A ravi word with no path form is a command word or an id, not a file.
      expect(evaluateBashPermission("ravi apps show sample", heldCtx({ cwd: outsideDir })).allowed).toBe(true);
      expect(
        evaluateBashPermission("ravi bases rows add --body-file ./secret.json", heldCtx({ cwd: outsideDir })).allowed,
      ).toBe(false);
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
    expect(evaluateBashPermission(`cat ${join(outsideDir, ".env")}`, ctx).allowed).toBe(false);
    expect(evaluateBashPermission("cat notes.txt", ctx).allowed).toBe(true);
  });

  test("after a granted cd, relative words are read from every directory the command may be in", () => {
    const ctx = {
      agentId: "probe-agent",
      kind: "agent-runtime",
      capabilities: [...floor, { permission: "execute", objectType: "executable", objectId: "cd" }],
      metadata: { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE },
      cwd: workspace,
    } as never;
    for (const cmd of [
      "cd sub && cat leak",
      "cd sub; head -n 1 leak",
      "cd sub && cat < leak",
      "cd sub && cd .. && cat link.json",
    ]) {
      expect(evaluateBashPermission(cmd, ctx).allowed, cmd).toBe(false);
    }
    expect(evaluateBashPermission("cd sub && cat in.txt", ctx).allowed).toBe(true);
    expect(evaluateBashPermission("cd sub && cat notes.txt", ctx).allowed).toBe(true);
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

describe("program runners the agent holds by name are withheld from a person", () => {
  test("python granted to the agent is withheld; a contact holding it keeps it", () => {
    const agent = [...floor, { permission: "execute", objectType: "executable", objectId: "python3", source: "test" }];
    expect(breakGlassDeniesForContact(agent, "c-person", []).map((d) => d.objectId)).toContain("python3");
    const own = breakGlassDeniesForContact(agent, "c-person", [
      { permission: "execute", objectType: "executable", objectId: "python3", source: "test" },
    ]);
    expect(own.map((d) => d.objectId)).not.toContain("python3");
  });

  test("git and xargs are withheld from the floor", () => {
    const withheld = denies.map((d) => d.objectId);
    expect(withheld).toContain("git");
    expect(withheld).toContain("xargs");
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

describe("a held person runs only the tools on the list", () => {
  test("an executable the agent holds by name but that is not on the list is refused", () => {
    const ctx = heldCtx({
      capabilities: withholdFromTurn(
        [...floor, { permission: "execute", objectType: "executable", objectId: "curl", source: "test" }],
        denies,
      ),
    });
    expect(evaluateBashPermission("curl https://example.com", ctx).allowed).toBe(false);
    // The agent's own turn keeps it.
    expect(
      evaluateBashPermission("curl https://example.com", {
        agentId: "probe-agent",
        kind: "agent-runtime",
        capabilities: [...floor, { permission: "execute", objectType: "executable", objectId: "curl", source: "test" }],
        cwd: workspace,
      } as never).allowed,
    ).toBe(true);
  });
});

describe("cd, when the owner grants it, stays in the workspace", () => {
  test("refused outside, allowed inside", () => {
    const ctx = heldCtx({
      capabilities: withholdFromTurn(
        [...floor, { permission: "execute", objectType: "executable", objectId: "cd", source: "test" }],
        denies,
      ),
    });
    expect(evaluateBashPermission(`cd ${outsideDir} && cat secret.json`, ctx).allowed).toBe(false);
    expect(evaluateBashPermission("cd . && cat notes.txt", ctx).allowed).toBe(true);
  });
});
