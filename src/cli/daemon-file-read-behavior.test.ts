/**
 * Behavior tests for the commands the caller-file-read ratchet cannot prove by itself (the scan follows a value inside
 * one function only). Each runs the command in the person's runtime context, a contact held below a full-access
 * agent with no Read tool, and checks the command refuses an operator file BEFORE it reads or uploads it, and
 * before any plan reveals whether the file exists. A mutant that removes the check from a command fails its test.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifact, getArtifact } from "../artifacts/store.js";
import { getOrCreateSession } from "../router/index.js";
import { dbCreateAgent } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { AgendaCommands } from "./commands/agenda.js";
import { ArtifactReleaseCommands, ArtifactsCommands } from "./commands/artifacts.js";
import { DevinSessionCommands } from "./commands/devin.js";
import { SlackCommands } from "./commands/slack.js";
import { execFileSync } from "node:child_process";
import { readCallerFileOnce } from "./caller-cwd.js";
import { runWithContext, type ToolContext } from "./context.js";

const SESSION = "agent:support:behavior";

function heldContext(cwd: string): ToolContext {
  return {
    agentId: "support",
    cwd,
    context: {
      contextId: "ctx_support_behavior",
      contextKey: "rctx_support_behavior",
      kind: "turn-runtime",
      agentId: "support",
      sessionKey: SESSION,
      capabilities: ["mutate:media:send", "use:tool:Bash", "deny_execute:executable:*"].map((value) => {
        const [permission, objectType, objectId] = value.split(":");
        return { permission: permission!, objectType: objectType!, objectId: objectId! };
      }),
      createdAt: 0,
    },
  };
}

async function failure(run: () => unknown): Promise<{ code?: string; message: string }> {
  try {
    await run();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("expected the command to fail");
}

describe("commands that read a caller-named file refuse before they read it (turn without Read)", () => {
  let stateDir: string;
  // Temp directories, not the home folder: the test never writes outside its own temp roots.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ravi-read-behavior-")));
  const workspace = join(root, "workspace");
  const outside = join(root, "operator");
  const operatorFile = join(outside, "contrato.md");
  const missing = join(outside, "does-not-exist.md");
  const silent = console.log;
  const held = () => ({ ...heldContext(workspace), transport: "gateway" as const });

  beforeAll(async () => {
    stateDir = await createIsolatedRaviState("read-behavior-");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(operatorFile, "# operator contract\n");
    dbCreateAgent({ id: "support", cwd: workspace });
    getOrCreateSession(SESSION, "support", workspace, { name: "behavior" });
    console.log = () => {};
  });

  afterAll(async () => {
    console.log = silent;
    rmSync(root, { recursive: true, force: true });
    await cleanupIsolatedRaviState(stateDir);
  });

  it("artifacts publish <path> refuses an operator file, in the dry-run and with --execute, and never says if it exists", async () => {
    const publish = (target: string, execute: boolean) =>
      runWithContext(held(), () =>
        new ArtifactsCommands().publish(
          target,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          execute,
        ),
      );
    const dry = await failure(() => publish(operatorFile, false));
    expect(`${dry.code ?? ""} ${dry.message}`).toMatch(/PERMISSION_DENIED|use:tool:Read/);
    const executed = await failure(() => publish(operatorFile, true));
    expect(`${executed.code ?? ""} ${executed.message}`).toMatch(/PERMISSION_DENIED|use:tool:Read/);
    // A path that does not exist is refused the same way: the answer never reveals whether the file is there.
    const gone = await failure(() => publish(missing, false));
    expect(`${gone.code ?? ""} ${gone.message}`).toMatch(/PERMISSION_DENIED|use:tool:Read/);
    expect(gone.message).not.toMatch(/not found|no such file|ENOENT/i);
  });

  it("slack canvas-artifact-publish <file> refuses an operator file before it reads it", async () => {
    const error = await failure(() =>
      runWithContext(held(), () =>
        new SlackCommands().canvasArtifactPublish(
          operatorFile,
          undefined,
          "C0TESTCANVAS",
          undefined,
          undefined,
          undefined,
          true,
          true,
        ),
      ),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED|use:tool:Read/);
  });

  it("agenda briefing --file is refused to a held turn before the briefing is read (the turn check refuses first: it does not pin resolveCallerPath)", async () => {
    const error = await failure(() =>
      runWithContext(held(), () => new AgendaCommands().briefing("evt_1", undefined, operatorFile, undefined, true)),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED|use:tool:Read|not available|operator/i);
  });

  it("devin sessions create --prompt-file refuses an operator file before it reads the prompt", async () => {
    const error = await failure(() =>
      runWithContext(held(), () => new DevinSessionCommands().create(undefined, operatorFile)),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED|use:tool:Read/);
  });

  it("slack canvas-artifact-publish <artifact id> of the turn's own artifact refuses a file link swapped to an operator file (the refresh re-reads the path)", async () => {
    const link = join(workspace, "swapped.md");
    symlinkSync(operatorFile, link);
    const artifact = createArtifact({
      kind: "markdown",
      title: "swapped",
      filePath: link,
      sessionKey: SESSION,
    } as never);
    const reader = (): ToolContext => {
      const base = heldContext(workspace);
      return {
        ...base,
        transport: "gateway",
        context: {
          ...(base.context as NonNullable<ToolContext["context"]>),
          capabilities: [
            { permission: "mutate", objectType: "media", objectId: "send" },
            { permission: "use", objectType: "tool", objectId: "Read" },
            { permission: "deny_execute", objectType: "executable", objectId: "*" },
          ],
        },
      };
    };
    const error = await failure(() =>
      runWithContext(reader(), () =>
        new SlackCommands().canvasArtifactPublish(
          artifact.id,
          undefined,
          "C0TESTCANVAS",
          undefined,
          undefined,
          undefined,
          true,
          true,
        ),
      ),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED|workspace|Read/i);
  });

  it("artifacts publish art_<id> of ANOTHER session is refused to a held turn that CAN read the file (only the session check refuses)", async () => {
    // The file sits in the held turn's own workspace and the turn has Read: nothing but the session check refuses.
    const mine = join(workspace, "foreign.md");
    writeFileSync(mine, "# foreign\n");
    const foreign = createArtifact({
      kind: "markdown",
      title: "someone else's",
      filePath: mine,
      sessionKey: "agent:support:someone-else",
    } as never);
    const base = heldContext(workspace);
    const reader: ToolContext = {
      ...base,
      transport: "gateway",
      context: {
        ...(base.context as NonNullable<ToolContext["context"]>),
        capabilities: [
          { permission: "mutate", objectType: "media", objectId: "send" },
          { permission: "use", objectType: "tool", objectId: "Read" },
          { permission: "deny_execute", objectType: "executable", objectId: "*" },
        ],
      },
    };
    const publish = (execute: boolean) =>
      runWithContext(reader, () =>
        new ArtifactsCommands().publish(
          foreign.id,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          execute,
        ),
      );
    // another session's artifact answers exactly as an unknown id: the turn does not learn that it exists
    const dry = await failure(() => publish(false));
    expect(`${dry.code ?? ""} ${dry.message}`).toMatch(/ARTIFACT_NOT_FOUND|not found/i);
    const executed = await failure(() => publish(true));
    expect(`${executed.code ?? ""} ${executed.message}`).toMatch(/ARTIFACT_NOT_FOUND|not found/i);
  });

  it("artifacts publish art_<id> of the turn's OWN artifact refuses a file link swapped to an operator file", async () => {
    const link = join(workspace, "swapped-publish.md");
    symlinkSync(operatorFile, link);
    const own = createArtifact({
      kind: "markdown",
      title: "own swapped",
      filePath: link,
      sessionKey: SESSION,
    } as never);
    const base = heldContext(workspace);
    const reader: ToolContext = {
      ...base,
      transport: "gateway",
      context: {
        ...(base.context as NonNullable<ToolContext["context"]>),
        capabilities: [
          { permission: "mutate", objectType: "media", objectId: "send" },
          { permission: "use", objectType: "tool", objectId: "Read" },
          { permission: "deny_execute", objectType: "executable", objectId: "*" },
        ],
      },
    };
    const error = await failure(() =>
      runWithContext(reader, () =>
        new ArtifactsCommands().publish(
          own.id,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          false,
        ),
      ),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED|workspace|Read/i);
  });

  // A held turn that HAS Read: the file authority covers its workspace and its session's temp, and nothing else.
  const reader = (): ToolContext => {
    const base = held();
    return {
      ...base,
      context: {
        ...(base.context as NonNullable<ToolContext["context"]>),
        capabilities: [
          { permission: "mutate", objectType: "media", objectId: "send" },
          { permission: "use", objectType: "tool", objectId: "Read" },
          { permission: "deny_execute", objectType: "executable", objectId: "*" },
        ],
      },
    };
  };

  it("readCallerFileOnce reads the bytes of the file it checked, from the descriptor it opened", () => {
    const file = join(workspace, "once.md");
    writeFileSync(file, "# mine\n");
    const text = runWithContext(reader(), () => readCallerFileOnce(file).toString("utf8"));
    expect(text).toBe("# mine\n");
  });

  it("readCallerFileOnce refuses a path swapped to another file between the open and the read", async () => {
    const file = join(workspace, "raced.md");
    writeFileSync(file, "# mine\n");
    const error = await failure(() =>
      runWithContext(reader(), () =>
        readCallerFileOnce(file, {
          afterOpen: () => {
            // The race: a link (or another file) takes the checked path after the check and before the read.
            const evil = join(workspace, "raced-evil.md");
            symlinkSync(operatorFile, evil);
            renameSync(evil, file);
          },
        }),
      ),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED.*changed while/);
  });

  it("readCallerFileOnce refuses a path that is a link to an operator file, a directory and a hard-linked file", async () => {
    const link = join(workspace, "once-link.md");
    symlinkSync(operatorFile, link);
    const viaLink = await failure(() => runWithContext(reader(), () => readCallerFileOnce(link)));
    expect(`${viaLink.code ?? ""} ${viaLink.message}`).toMatch(/PERMISSION_DENIED|workspace|Read/i);

    const dir = join(workspace, "once-dir");
    mkdirSync(dir, { recursive: true });
    const viaDir = await failure(() => runWithContext(reader(), () => readCallerFileOnce(dir)));
    expect(`${viaDir.code ?? ""} ${viaDir.message}`).toMatch(/PERMISSION_DENIED/);

    const original = join(workspace, "once-hard.md");
    writeFileSync(original, "# hard\n");
    linkSync(original, join(workspace, "once-hard-2.md"));
    const viaHard = await failure(() => runWithContext(reader(), () => readCallerFileOnce(original)));
    expect(`${viaHard.code ?? ""} ${viaHard.message}`).toMatch(/PERMISSION_DENIED/);
  });

  it("readCallerFileOnce refuses a FIFO at the path, and one swapped in after the check, without blocking", async () => {
    const fifo = join(workspace, "present.fifo");
    execFileSync("mkfifo", [fifo]);
    const present = await failure(() => runWithContext(reader(), () => readCallerFileOnce(fifo)));
    expect(`${present.code ?? ""} ${present.message}`).toMatch(/PERMISSION_DENIED.*not a regular file/);

    // The race: a regular file passes the check and a FIFO takes its place before the open. Without O_NONBLOCK that
    // open waits for a writer forever (this test would hang, not fail).
    const raced = join(workspace, "raced-to-fifo.md");
    writeFileSync(raced, "# mine\n");
    const swapped = await failure(() =>
      runWithContext(reader(), () =>
        readCallerFileOnce(raced, {
          beforeOpen: () => {
            rmSync(raced);
            execFileSync("mkfifo", [raced]);
          },
        }),
      ),
    );
    expect(`${swapped.code ?? ""} ${swapped.message}`).toMatch(/PERMISSION_DENIED.*not a regular file/);
  }, 5000);

  it("readCallerFileOnce refuses a file that gets a second hard link between the check and the read", async () => {
    const file = join(workspace, "linked-late.md");
    writeFileSync(file, "# mine\n");
    const error = await failure(() =>
      runWithContext(reader(), () =>
        readCallerFileOnce(file, { afterOpen: () => linkSync(file, join(workspace, "linked-late-2.md")) }),
      ),
    );
    expect(`${error.code ?? ""} ${error.message}`).toMatch(/PERMISSION_DENIED.*hard link/);
  });

  it("canvas-artifact-publish refuses a held turn's refresh when the source file changed, instead of sending the stale stored version", async () => {
    const file = join(workspace, "canvas-source.md");
    writeFileSync(file, "# first\n");
    const artifact = createArtifact({
      kind: "markdown",
      title: "canvas source",
      filePath: file,
      sessionKey: SESSION,
    } as never);
    writeFileSync(file, "# second, written after the artifact was made\n");
    const publish = (skipRefresh: boolean | undefined) =>
      runWithContext(reader(), () =>
        new SlackCommands().canvasArtifactPublish(
          artifact.id,
          undefined,
          "C0TESTCANVAS",
          undefined,
          undefined,
          skipRefresh,
          true,
          true,
        ),
      );
    // refreshSource is the default (not --skip-refresh): the refresh cannot run by path, so the publish is refused
    const refused = await failure(() => publish(undefined));
    expect(`${refused.code ?? ""} ${refused.message}`).toMatch(
      /PERMISSION_DENIED.*cannot refresh an artifact from a path/,
    );
  });

  describe("a turn held below the agent reads and lists only its own session's artifacts", () => {
    const OTHER = "agent:support:someone-else";
    const operator = (): ToolContext => ({ agentId: "support", cwd: workspace, transport: "gateway" as const });
    let own: { id: string };
    let foreign: { id: string };

    beforeAll(() => {
      const base = { kind: "markdown", title: "report" } as const;
      own = createArtifact({ ...base, title: "mine", sessionKey: SESSION } as never);
      foreign = createArtifact({ ...base, title: "theirs", sessionKey: OTHER } as never);
    });

    // A held turn that HAS Read (and the artifacts capabilities), as a contact with a conversation grant has.
    const reader = (): ToolContext => {
      const base = heldContext(workspace);
      return {
        ...base,
        transport: "gateway",
        sessionKey: SESSION,
        context: {
          ...(base.context as NonNullable<ToolContext["context"]>),
          capabilities: [
            { permission: "mutate", objectType: "media", objectId: "send" },
            { permission: "use", objectType: "tool", objectId: "Read" },
            { permission: "deny_execute", objectType: "executable", objectId: "*" },
          ],
        },
      };
    };
    const asHeld = <T>(run: () => T): T => runWithContext(reader(), run);
    const notFound = (error: { code?: string; message: string }, label = "") =>
      expect(`${label} ${error.code ?? ""} ${error.message}`).toMatch(/ARTIFACT_NOT_FOUND|not found/i);

    it("show, versions, version and events answer another session's artifact as not found, never with its data", async () => {
      const commands = new ArtifactsCommands();
      notFound(await failure(() => asHeld(() => commands.show(foreign.id, true))));
      notFound(await failure(() => asHeld(() => commands.versions(foreign.id, true))));
      notFound(await failure(() => asHeld(() => commands.version(foreign.id, undefined, true))));
      notFound(await failure(() => asHeld(() => commands.events(foreign.id, true))));
      // the same turn still reads its own artifact
      expect(asHeld(() => commands.show(own.id, true)).artifact.id).toBe(own.id);
    });

    it("the not-found for another session's artifact is the one of an unknown id: no suggestions of other sessions' ids", async () => {
      const commands = new ArtifactsCommands();
      const foreignError = await failure(() => asHeld(() => commands.show(foreign.id, true)));
      const unknownError = await failure(() => asHeld(() => commands.show("art_does_not_exist", true)));
      expect(JSON.stringify(foreignError)).not.toContain(own.id);
      expect(String(foreignError.message).replace(foreign.id, "ID")).toBe(
        String(unknownError.message).replace("art_does_not_exist", "ID"),
      );
    });

    it("list shows a held turn only its own session's artifacts, whatever --session asks for; the operator sees all", () => {
      const commands = new ArtifactsCommands();
      const listed = (run: () => { artifacts: Array<{ id: string }> }) => run().artifacts.map((entry) => entry.id);
      const call = (session?: string) => () =>
        commands.list(undefined, session, undefined, undefined, "500", undefined, undefined, undefined, true) as never;
      const heldIds = listed(() => asHeld(call()));
      expect(heldIds).toContain(own.id);
      expect(heldIds).not.toContain(foreign.id);
      // asking for the other session by key does not widen it
      expect(listed(() => asHeld(call(OTHER)))).not.toContain(foreign.id);
      const operatorIds = listed(() => runWithContext(operator(), call()));
      expect(operatorIds).toContain(own.id);
      expect(operatorIds).toContain(foreign.id);
    });

    it("blob answers another session's artifact exactly as an unknown id", async () => {
      const commands = new ArtifactsCommands();
      const foreignBlob = await asHeld(() => commands.blob(foreign.id));
      const unknownBlob = await asHeld(() => commands.blob("art_does_not_exist"));
      expect(foreignBlob.status).toBe(404);
      const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;
      expect(await codeOf(foreignBlob)).toBe(await codeOf(unknownBlob));
    });

    it("release activate answers another session's artifact as not found for a held turn, even before it asks for a version", async () => {
      const error = await failure(() =>
        asHeld(() =>
          new ArtifactReleaseCommands().activate(foreign.id, undefined, "rel_1", "demo", undefined, true, false),
        ),
      );
      expect(`${error.code ?? ""} ${error.message}`).toMatch(/ARTIFACT_NOT_FOUND|not found/i);
      // a version that does not exist on a foreign artifact does not reveal the artifact either
      const withVersion = await failure(() =>
        asHeld(() =>
          new ArtifactReleaseCommands().activate(foreign.id, "99", undefined, undefined, undefined, true, false),
        ),
      );
      expect(`${withVersion.code ?? ""} ${withVersion.message}`).toMatch(/ARTIFACT_NOT_FOUND|not found/i);
      expect(`${withVersion.code ?? ""} ${withVersion.message}`).not.toMatch(/version/i);
    });

    it("update, snapshot, restore, attach, archive and event on another session's artifact answer not found and change nothing", async () => {
      const commands = new ArtifactsCommands();
      const call = (name: string, ...args: unknown[]) =>
        asHeld(() => (commands as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args));
      const before = getArtifact(foreign.id);
      // every command is tried; the ones that did NOT answer not found are listed, so removing one guard names it
      const unguarded: string[] = [];
      for (const [name, args] of [
        ["update", [foreign.id, "hacked title"]],
        ["snapshot", [foreign.id]],
        ["restore", [foreign.id, "1"]],
        ["attach", [foreign.id, "task", "t-1"]],
        ["archive", [foreign.id]],
        ["event", [foreign.id, "started", "running"]],
      ] as const) {
        const outcome = await failure(() => call(name, ...args)).catch(() => null);
        if (!outcome || outcome.code !== "ARTIFACT_NOT_FOUND") {
          unguarded.push(name);
        }
      }
      expect(unguarded).toEqual([]);
      const after = getArtifact(foreign.id);
      expect(after?.title).toBe(before?.title);
      expect(after?.status).toBe(before?.status);
      expect(after?.deletedAt).toBeUndefined();
    });

    it("the same commands still work on the turn's own artifact, and for the operator on any artifact", () => {
      const commands = new ArtifactsCommands();
      asHeld(() => commands.update(own.id, "renamed by its own session", undefined, undefined, undefined));
      expect(getArtifact(own.id)?.title).toBe("renamed by its own session");
      runWithContext(operator(), () => commands.update(foreign.id, "renamed by the operator"));
      expect(getArtifact(foreign.id)?.title).toBe("renamed by the operator");
    });

    it("show of the turn's own artifact does not name another session's artifact in its lineage, links or events", () => {
      const commands = new ArtifactsCommands();
      const derived = createArtifact({
        kind: "markdown",
        title: "derived from someone else's",
        sessionKey: SESSION,
        lineage: { derivedFrom: foreign.id, note: `built on ${foreign.id} and ${own.id}` },
      } as never);
      commands.attach(derived.id, "artifact", foreign.id);
      const shown = JSON.stringify(asHeld(() => commands.show(derived.id, true)));
      expect(shown).not.toContain(foreign.id);
      expect(shown).toContain("art_[hidden]");
      expect(shown).toContain(own.id);
      // the operator sees the real ids
      expect(JSON.stringify(runWithContext(operator(), () => commands.show(derived.id, true)))).toContain(foreign.id);
    });

    it("another session's artifact and an unknown id are answered identically even when the arguments are invalid (restore without --version, update with a bad file, attach with bad metadata)", async () => {
      const commands = new ArtifactsCommands() as unknown as Record<string, (...a: unknown[]) => unknown>;
      const unknownId = "art_does_not_exist_at_all";
      const answer = async (name: string, id: string, args: unknown[]) => {
        const error = await failure(() => asHeld(() => commands[name]!(id, ...args)));
        return `${error.code ?? ""} ${String(error.message).split(id).join("<id>")}`;
      };
      const cases: Array<[string, unknown[]]> = [
        ["restore", []], // no --version
        ["update", [undefined, undefined, undefined, "/no/such/file/at/all.md"]], // unreadable --path
        ["attach", ["task", "t-1", undefined, "{not json"]], // invalid --metadata
        ["event", ["started", undefined, undefined, undefined, "{not json"]], // invalid --payload
      ];
      const different: string[] = [];
      for (const [name, args] of cases) {
        const foreignAnswer = await answer(name, foreign.id, args);
        const unknownAnswer = await answer(name, unknownId, args);
        if (foreignAnswer !== unknownAnswer || !/ARTIFACT_NOT_FOUND/.test(foreignAnswer)) different.push(name);
      }
      expect(different).toEqual([]);
    });

    it("events, versions and version of the turn's own artifact hide the ids of other sessions' artifacts too", () => {
      const commands = new ArtifactsCommands();
      const derived = createArtifact({ kind: "markdown", title: "with a link", sessionKey: SESSION } as never);
      commands.attach(derived.id, "artifact", foreign.id);
      commands.snapshot(derived.id, "v-with-foreign", undefined, undefined, `built on ${foreign.id}`);
      const read = (run: () => unknown) => JSON.stringify(asHeld(run as () => unknown));
      expect(read(() => commands.events(derived.id, true))).not.toContain(foreign.id);
      expect(read(() => commands.events(derived.id, true))).toContain("art_[hidden]");
      expect(read(() => commands.versions(derived.id, true))).not.toContain(foreign.id);
      expect(read(() => commands.version(derived.id, undefined, true))).not.toContain(foreign.id);
      expect(JSON.stringify(runWithContext(operator(), () => commands.events(derived.id, true)))).toContain(foreign.id);
    });

    it("a held turn's create stamps its own session key even when --session is given (it must see what it creates)", () => {
      const commands = new ArtifactsCommands();
      const args: unknown[] = new Array(28).fill(undefined);
      args[0] = "markdown";
      args[1] = "made with a label";
      args[24] = "a-label-not-a-key";
      args[27] = true;
      const created = asHeld(() => (commands.create as (...a: unknown[]) => { artifact: { id: string } })(...args));
      expect(getArtifact(created.artifact.id)?.sessionKey).toBe(SESSION);
      expect(asHeld(() => commands.show(created.artifact.id, true)).artifact.id).toBe(created.artifact.id);
    });

    it("list --rich also shows a held turn only its own session's artifacts", () => {
      const commands = new ArtifactsCommands();
      const rich = asHeld(() =>
        (commands.list as (...a: unknown[]) => { items: Array<{ id: string }> })(
          undefined,
          undefined,
          undefined,
          undefined,
          "500",
          undefined,
          undefined,
          undefined,
          true,
          true,
        ),
      );
      const ids = rich.items.map((entry) => entry.id);
      expect(ids).toContain(own.id);
      expect(ids).not.toContain(foreign.id);
    });
  });
});
