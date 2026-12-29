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
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { sessionTempRoot } from "../permissions/provider-config-paths.js";
import { getOrCreateSession } from "../router/index.js";
import { dbCreateAgent } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { AppsIndexCommands, AppsStoreCommands } from "./commands/apps-store.js";
import { AudioCommands } from "./commands/audio.js";
import { BridgeCommands } from "./commands/bridge.js";
import { MediaCommands } from "./commands/media.js";
import { SlackCommands } from "./commands/slack.js";
import { CredentialDestinationsCommands } from "./commands/credential-destinations.js";
import { SdkOpenApiCommands } from "./commands/sdk.js";
import { StickerCommands } from "./commands/stickers.js";
import { TranscribeCommands } from "./commands/transcribe.js";
import { runWithContext, type ToolContext } from "./context.js";

const SESSION = "agent:support:held";

// The chat the turn is in: the sends below name it explicitly, so the turn-chat rule of `media send` lets them through
// and the file authority is what decides (synthetic ids).
const TURN_CHAT = { channel: "whatsapp", accountId: "acct", chatId: "5511999999999@s.whatsapp.net" };

function context(cwd: string, sessionKey: string | undefined, ...capabilities: string[]): ToolContext {
  return {
    agentId: "support",
    cwd,
    source: TURN_CHAT,
    context: {
      source: TURN_CHAT,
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

  it("refuses, through the command, a held reader's send to another chat with the policy code and no plan", async () => {
    // Same file and same person as the case below; only the target differs. The ordinary dry-run of the case below is
    // WRITE_REQUIRES_EXECUTE with a plan; this one stops earlier, with the turn-chat code and no plan.
    const error = (await failure(() =>
      runWithContext(heldReader(), () =>
        new MediaCommands().send(
          inside,
          undefined,
          undefined,
          "OTHER-CHAT@s.whatsapp.net",
          "acct",
          undefined,
          false,
          true,
          false,
        ),
      ),
    )) as { code?: string; exitCode?: number; details?: Record<string, unknown> };
    expect(error.code).toBe("MEDIA_TARGET_NOT_TURN_CHAT");
    expect(error.code).not.toBe("WRITE_REQUIRES_EXECUTE");
    expect(error.exitCode).toBe(3);
    expect(error.details).toEqual({ field: "to" });
    expect(error.details).not.toHaveProperty("plan");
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

  it("fails closed when the held turn's session workspace is unknown: only the session temp, never the caller's cwd or the shared temp", async () => {
    // No session in the context, or a session the store does not know: the declared cwd is the
    // workspace's own directory, yet it must not stand in for the authenticated workspace.
    const sharedTemp = join(tmpdir(), `ravi-disk-access-temp-${process.pid}.pdf`);
    writeFileSync(sharedTemp, "%PDF-1.4 temp\n");
    const unknownSession = "agent:support:not-in-the-store";
    const sessionTemp = sessionTempRoot(unknownSession)!;
    mkdirSync(sessionTemp, { recursive: true });
    const ownTemp = join(sessionTemp, "own.pdf");
    writeFileSync(ownTemp, "%PDF-1.4 own temp\n");
    try {
      for (const sessionKey of [undefined, unknownSession]) {
        const base = () =>
          context(workspace, sessionKey, "mutate:media:send", "use:tool:Read", "deny_execute:executable:*");
        const refusedInside = await failure(() => runWithContext(base(), () => send(inside)));
        expect(refusedInside.code).toBe("PERMISSION_DENIED");
        expect(refusedInside.message).toContain("session workspace of this turn is unknown");
        const refusedOutside = await failure(() => runWithContext(base(), () => send(operatorFile)));
        expect(refusedOutside.code).toBe("PERMISSION_DENIED");
        // The SHARED temp is refused too: other sessions and the operator leave files there.
        const shared = await failure(() => runWithContext(base(), () => send(sharedTemp)));
        expect(shared.code).toBe("PERMISSION_DENIED");
      }
      // The session's own temp directory stays reachable: the read passes and the command reaches its write brake.
      const own = await failure(() =>
        runWithContext(
          context(workspace, unknownSession, "mutate:media:send", "use:tool:Read", "deny_execute:executable:*"),
          () => send(ownTemp),
        ),
      );
      expect(own.code).toBe("WRITE_REQUIRES_EXECUTE");
    } finally {
      rmSync(sharedTemp, { force: true });
      rmSync(sessionTemp, { recursive: true, force: true });
    }
  });

  it("a held reader with a known workspace does not read the shared temp, another session's temp, or a temp symlink out", async () => {
    const sharedTemp = join(tmpdir(), `ravi-disk-access-shared-${process.pid}.pdf`);
    writeFileSync(sharedTemp, "%PDF-1.4 shared\n");
    const otherTemp = sessionTempRoot("agent:support:other-session")!;
    mkdirSync(otherTemp, { recursive: true });
    const otherFile = join(otherTemp, "other.pdf");
    writeFileSync(otherFile, "%PDF-1.4 other\n");
    const ownTemp = sessionTempRoot(SESSION)!;
    mkdirSync(ownTemp, { recursive: true });
    const escape = join(ownTemp, "escape.pdf");
    symlinkSync(operatorFile, escape);
    try {
      for (const path of [sharedTemp, otherFile, escape]) {
        const error = await failure(() => runWithContext(heldReader(), () => send(path)));
        expect(error.code).toBe("PERMISSION_DENIED");
      }
      const ok = join(ownTemp, "ok.pdf");
      writeFileSync(ok, "%PDF-1.4 ok\n");
      const own = await failure(() => runWithContext(heldReader(), () => send(ok)));
      expect(own.code).toBe("WRITE_REQUIRES_EXECUTE");
    } finally {
      rmSync(sharedTemp, { force: true });
      rmSync(otherTemp, { recursive: true, force: true });
      rmSync(ownTemp, { recursive: true, force: true });
    }
  });

  it("refuses the files that audio, apps install, apps index sign and bridge enroll read for a turn without Read", async () => {
    // The turn branches of these commands run only inside a runtime invocation: pin it by transport
    // (not by RAVI_* in the environment, which a CI run does not have).
    const turn = (): ToolContext => ({ ...heldNoRead(), transport: "gateway" });
    // `--text-file` is relative to the caller's cwd; the others take an absolute path from a turn.
    writeFileSync(join(workspace, "notes.txt"), "read this aloud\n");
    const audio = await failure(() =>
      runWithContext(turn(), () =>
        new AudioCommands().generate(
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
          "notes.txt",
          false,
        ),
      ),
    );
    expect(audio.code).toBe("PERMISSION_DENIED");
    const install = await failure(() =>
      runWithContext(turn(), () =>
        new AppsStoreCommands().install(undefined, undefined, outside, false, undefined, false, true, true),
      ),
    );
    expect(install.code).toBe("PERMISSION_DENIED");
    const key = join(outside, "signing.pem");
    writeFileSync(key, "not a key\n");
    const sign = await failure(() =>
      runWithContext(turn(), () => new AppsIndexCommands().sign(join(outside, "index.json"), key, true, true)),
    );
    expect(sign.code).toBe("PERMISSION_DENIED");
    const enroll = await failure(() =>
      runWithContext(turn(), () => new BridgeCommands().enroll(operatorFile, true, true)),
    );
    expect(enroll.code).toBe("PERMISSION_DENIED");
  });

  it("refuses slack canvas-create --markdown-file, sdk openapi check --against and credentials destinations discover --config of an operator file to a turn without Read", async () => {
    const canvas = await failure(() =>
      runWithContext(heldNoRead(), () =>
        new SlackCommands().canvasCreate(
          undefined,
          undefined,
          undefined,
          operatorFile,
          undefined,
          undefined,
          false,
          true,
          false,
        ),
      ),
    );
    expect(canvas.message).toContain("use:tool:Read");
    const sdk = await failure(() =>
      runWithContext(heldNoRead(), () => new SdkOpenApiCommands().check(operatorFile, false)),
    );
    expect(sdk.message).toContain("use:tool:Read");
    let configRead = false;
    const destinations = new CredentialDestinationsCommands({
      readConfig: () => {
        configRead = true;
        return "";
      },
      discover: () => [],
    } as never);
    const refused = await failure(() => runWithContext(heldNoRead(), () => destinations.discover(operatorFile, true)));
    expect(refused.message).toContain("use:tool:Read");
    expect(configRead).toBe(false);
    // The default ~/.ssh/config is the operator's file too: refused with no --config at all.
    const defaulted = await failure(() => runWithContext(heldNoRead(), () => destinations.discover(undefined, true)));
    expect(defaulted.message).toContain("use:tool:Read");
    expect(configRead).toBe(false);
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
