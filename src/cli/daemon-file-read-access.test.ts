/**
 * Commands that read a local file inside the daemon (media send, transcribe
 * file, stickers add) read it with the daemon's own filesystem authority. A
 * held turn on Codex can take a literal `ravi <group> ...` call out of its
 * sandbox (`restrictedRaviCliArgv`): the CLI is then a thin gateway client and
 * the daemon runs the handler as the held person. These tests run the handlers
 * in that person's runtime context and check the read is refused unless the
 * person could read the file directly (use:tool:Read; a person held below the
 * agent only inside the session workspace and temp).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getOrCreateSession } from "../router/index.js";
import { dbCreateAgent } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { MediaCommands } from "./commands/media.js";
import { StickerCommands } from "./commands/stickers.js";
import { TranscribeCommands } from "./commands/transcribe.js";
import { runWithContext, type ToolContext } from "./context.js";

const SESSION = "agent:support:held";

function context(cwd: string, sessionKey: string | undefined, ...capabilities: string[]): ToolContext {
  return {
    agentId: "support",
    cwd,
    context: {
      contextId: "ctx_support",
      contextKey: "rctx_support",
      kind: "turn-runtime",
      agentId: "support",
      ...(sessionKey ? { sessionKey } : {}),
      capabilities: capabilities.map((value) => {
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

describe("daemon-side file reads follow the caller's file authority", () => {
  let stateDir: string;
  // Outside the temp roots, so only the workspace rule can allow a read.
  const workspace = join(homedir(), `ravi-disk-access-workspace-${process.pid}`);
  const outside = join(homedir(), `ravi-disk-access-operator-${process.pid}`);
  const operatorFile = join(outside, "contrato.pdf");
  const inside = join(workspace, "report.pdf");
  const link = join(workspace, "linked.pdf");
  const silent = console.log;

  beforeAll(async () => {
    stateDir = await createIsolatedRaviState("disk-access-");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(operatorFile, "%PDF-1.4 operator\n");
    writeFileSync(inside, "%PDF-1.4 workspace\n");
    symlinkSync(operatorFile, link);
    dbCreateAgent({ id: "support", cwd: workspace });
    getOrCreateSession(SESSION, "support", workspace, { name: "held" });
    console.log = () => {};
  });

  afterAll(async () => {
    console.log = silent;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    await cleanupIsolatedRaviState(stateDir);
  });

  // The person a contact grant holds below a full-access agent: can send media, cannot read files.
  const heldNoRead = () =>
    context(
      workspace,
      SESSION,
      "mutate:media:send",
      "mutate:stickers:add",
      "use:tool:Bash",
      "deny_execute:executable:*",
    );
  // Same person with the Read tool: reads stay inside the session workspace and temp.
  const heldReader = () =>
    context(workspace, SESSION, "mutate:media:send", "use:tool:Read", "deny_execute:executable:*");
  const operator = () => context(workspace, SESSION, "admin:system:*");

  const send = (path: string) =>
    new MediaCommands().send(
      path,
      undefined,
      undefined,
      "5511999999999@s.whatsapp.net",
      "acct",
      undefined,
      false,
      true,
      false,
    );

  it("refuses media send of an operator file to a turn without the Read tool", async () => {
    const error = await failure(() => runWithContext(heldNoRead(), () => send(operatorFile)));
    expect(error.code).toBe("PERMISSION_DENIED");
    expect(error.message).toContain("use:tool:Read");
  });

  it("refuses before the existence probe, so a refused path never reveals whether it exists", async () => {
    const error = await failure(() => runWithContext(heldNoRead(), () => send(join(outside, "missing.pdf"))));
    expect(error.code).toBe("PERMISSION_DENIED");
  });

  it("keeps a held reader inside the session workspace: absolute, `..`, `~` and symlinked paths out are refused", async () => {
    for (const path of [operatorFile, "../" + outside.split("/").pop() + "/contrato.pdf", link]) {
      const error = await failure(() => runWithContext(heldReader(), () => send(path)));
      expect(error.code).toBe("PERMISSION_DENIED");
    }
    const home = await failure(() =>
      runWithContext(heldReader(), () => send(`~/${outside.split("/").pop()}/contrato.pdf`)),
    );
    expect(home.code).toBe("PERMISSION_DENIED");
  });

  it("lets a held reader send a file of its own workspace (reaches the write brake)", async () => {
    for (const path of [inside, "report.pdf"]) {
      const error = await failure(() => runWithContext(heldReader(), () => send(path)));
      expect(error.code).toBe("WRITE_REQUIRES_EXECUTE");
    }
  });

  it("keeps a held relay inside the session workspace too (the predicate that lets it escape the sandbox)", async () => {
    // A relay whose caller does not cover the agent (`relayNarrowing` without
    // `relayCallerUnrestricted`) carries no deny_* marks, yet it is held below the
    // agent and may take a literal `ravi ...` call out of the Codex sandbox.
    const base = context(workspace, SESSION, "mutate:media:send", "use:tool:Read");
    const heldRelay: ToolContext = {
      ...base,
      context: { ...base.context!, metadata: { relayNarrowing: true } },
    };
    const refused = await failure(() => runWithContext(heldRelay, () => send(operatorFile)));
    expect(refused.code).toBe("PERMISSION_DENIED");
    const own = await failure(() => runWithContext(heldRelay, () => send(inside)));
    expect(own.code).toBe("WRITE_REQUIRES_EXECUTE");
    // An unrestricted relay (the operator's own) keeps reading where Read allows.
    const unrestricted: ToolContext = {
      ...base,
      context: { ...base.context!, metadata: { relayNarrowing: true, relayCallerUnrestricted: true } },
    };
    const allowed = await failure(() => runWithContext(unrestricted, () => send(operatorFile)));
    expect(allowed.code).toBe("WRITE_REQUIRES_EXECUTE");
  });

  it("does not narrow the operator", async () => {
    const error = await failure(() => runWithContext(operator(), () => send(operatorFile)));
    expect(error.code).toBe("WRITE_REQUIRES_EXECUTE");
  });

  it("refuses transcribe file and stickers add of an operator file the same way", async () => {
    const audio = join(outside, "call.ogg");
    writeFileSync(audio, "OggS");
    const transcribe = await failure(() =>
      runWithContext(heldNoRead(), () => new TranscribeCommands().file(audio, "pt", true)),
    );
    expect(transcribe.code).toBe("PERMISSION_DENIED");
    const sticker = await failure(() =>
      runWithContext(heldNoRead(), () =>
        new StickerCommands().add(
          "leak",
          operatorFile,
          undefined,
          "a sticker",
          undefined,
          undefined,
          undefined,
          false,
          false,
          true,
        ),
      ),
    );
    expect(sticker.code).toBe("PERMISSION_DENIED");
  });
});
