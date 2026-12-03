import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enableAppHook } from "../apps/hooks/bindings.js";
import { resolvePromptHookTarget } from "../apps/hooks/owner-command.js";
import { addContactTag, upsertContactFromPlatformIdentity } from "../contacts.js";
import { APP_HOOK_PROMPT_RESPONSE_SCHEMA } from "../apps/hooks/types.js";
import { canWithCapabilityContext } from "../permissions/capability-context.js";
import { dbListContexts, dbUpdateAgent, getDb } from "../router/router-db.js";
import { resolveRuntimeContext } from "../runtime/context-registry.js";
import { FullLoop, startTestNats, type TestNats } from "./harness.js";

/**
 * PR 6 of the app hooks (spec apps/hooks) on a real turn: an app whose prompt hook asks for a key (`context: true`).
 * A DM goes through the native line, the real dispatcher runs the hook as a real child process, and the hook, in its
 * own process, resolves the key it was handed against the same state (the registry the gateway reads) and reports
 * what it holds. Proven: the key is live while the hook runs, is an `app-hook` child, holds exactly what this turn
 * could grant from the app's `context.allow`, never the turn's `admin:system:*` (the turn holds it here; the list takes
 * no wildcard), and is dead after the hook; the trace names the capabilities and what was dropped.
 */

const OWNER_PN = "5500000000401";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const APP = "hookkey";
const ALLOW = ["execute:group:sessions", "execute:group:bases", "admin:system:ravi"];

let nats: TestNats;
let loop: FullLoop;
let appDir = "";

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

function writeHookApp(stateDir: string): string {
  const dir = join(stateDir, "apps", APP);
  mkdirSync(dir, { recursive: true });
  const registry = join(import.meta.dir, "..", "runtime", "context-registry.ts");
  const capability = join(import.meta.dir, "..", "permissions", "capability-context.ts");
  writeFileSync(
    join(dir, "hook.ts"),
    `
import { writeFileSync } from "node:fs";
import { resolveRuntimeContext } from ${JSON.stringify(registry)};
import { canWithCapabilityContext } from ${JSON.stringify(capability)};
await Bun.stdin.text();
const key = process.env.RAVI_CONTEXT_KEY ?? "";
const ctx = key ? resolveRuntimeContext(key, { readOnly: true }) : null;
const report = {
  hasKey: Boolean(key),
  live: Boolean(ctx),
  kind: ctx?.kind ?? null,
  capabilities: (ctx?.capabilities ?? []).map((c) => c.permission + ":" + c.objectType + ":" + c.objectId).sort(),
  admin: ctx ? canWithCapabilityContext(ctx, "admin", "system", "*") : null,
};
writeFileSync(new URL("./key.txt", import.meta.url), key);
writeFileSync(new URL("./report.json", import.meta.url), JSON.stringify(report));
process.stdout.write(JSON.stringify({ schema: "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}", blocks: [{ name: "k", text: "KEY-HOOK-OK" }] }));
`,
  );
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id: APP,
      name: "Hook key demo",
      version: "1.0.0",
      description: "Prompt hook with a context key, used by the full-loop test",
      interfaces: { cli: { command: `${process.execPath} ./hook.ts` } },
      context: { allow: ALLOW },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { [`${APP}.hooks.prompt`]: { interface: "cli", command: `${process.execPath} ./hook.ts` } },
      hooks: { prompt: { operation: `${APP}.hooks.prompt`, timeoutMs: 4_000, context: true } },
      health: {},
    }),
  );
  return dir;
}

async function dm(text: string): Promise<void> {
  const messageId = `3EB0HKEY${String(Date.now()).slice(-6)}`;
  const eventId = loop.server.emitMessage({
    instance: loop.line.instance,
    chat: OWNER,
    sender: { jid: OWNER, pn: OWNER },
    messageId,
    pushName: "Owner",
    addressingMode: "pn",
    body: { type: "text", text },
  });
  await loop.server.waitFor(`the ack of ${messageId}`, () => loop.server.acksFor(eventId).length > 0);
}

async function seenWith(marker: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = loop.agent.seen.filter((prompt) => prompt.content.includes(marker));
    if (seen.length > 0) return seen;
    if (Date.now() > deadline) throw new Error(`the agent never saw ${marker}`);
    await sleep(50);
  }
}

beforeAll(async () => {
  nats = await startTestNats();
  loop = new FullLoop(nats);
  await loop.start((booted) => {
    appDir = writeHookApp(booted.stateDir);
    // The agent holds real power, so the turn has something to lend and the cut is visible: the key gets only the
    // manifest's entries the turn grants, whatever more the agent holds.
    dbUpdateAgent(booted.line.agentId, { defaults: { runtimePermissions: { profile: "full-access" } } });
    // The installation's verified owner acts with their own power; a contact with no grant would lend nothing
    // (the contact-turn minimum), and the hook would rightly get no key.
    const owner = upsertContactFromPlatformIdentity({
      channel: "whatsapp",
      platformUserId: OWNER_PN,
      instanceId: booted.line.instance,
      name: "Owner",
      status: "allowed",
    });
    addContactTag(owner.id, "permission-owner");
    // Switched on the way `ravi apps hooks on` does it: pinned to the manifest and command on disk now.
    const target = resolvePromptHookTarget(APP, booted.line.agentId);
    enableAppHook({
      appId: APP,
      agentId: booted.line.agentId,
      hook: "prompt",
      enabledBy: "operator",
      manifestSha256: target.manifestSha256,
      command: target.command,
    });
  });
}, 180_000);

afterAll(async () => {
  await loop?.stop();
  await nats?.stop();
}, 60_000);

describe("app prompt hook with its own context key, on a real turn", () => {
  it("holds a live app-hook key cut to the turn and the manifest, dead after the hook", async () => {
    await dm("PEDIDO com chave");
    const [seen] = await seenWith("PEDIDO com chave");
    expect(seen!.content).toContain("KEY-HOOK-OK");

    const report = JSON.parse(readFileSync(join(appDir, "report.json"), "utf8")) as {
      hasKey: boolean;
      live: boolean;
      kind: string | null;
      capabilities: string[];
      admin: boolean | null;
    };
    const event = (
      getDb()
        .prepare(
          "SELECT payload_json FROM session_events WHERE event_type = 'apps.prompt_hook' ORDER BY id DESC LIMIT 1",
        )
        .get() as { payload_json: string }
    ).payload_json;
    const context = (JSON.parse(event) as { context?: Record<string, unknown> }).context;

    // The real turn's own authority (the turn-runtime context that is not a hook's borrowed one).
    const turn = dbListContexts({ includeInactive: true })
      .filter(
        (ctx) => ctx.kind === "turn-runtime" && ctx.agentId === loop.line.agentId && !ctx.metadata?.appHookAuthority,
      )
      .at(-1);
    expect(turn).toBeDefined();
    const expected = ALLOW.filter((entry) => {
      const [permission, objectType, ...rest] = entry.split(":");
      return canWithCapabilityContext(turn!, permission!, objectType!, rest.join(":"));
    }).sort();

    if (expected.length === 0) {
      // The turn grants none of the list: no key, the hook still ran, the trace says why.
      expect(report.hasKey).toBe(false);
      expect(context).toMatchObject({ issued: false });
      return;
    }
    expect(report.hasKey).toBe(true);
    expect(report.live).toBe(true);
    expect(report.kind).toBe("app-hook");
    expect(report.capabilities).toEqual(expected);
    // The turn here holds admin:system:* (full-access agent, owner); the hook does not: `context.allow` takes no
    // wildcard, so the key holds only the explicit entries.
    expect(canWithCapabilityContext(turn!, "admin", "system", "*")).toBe(true);
    expect(report.admin).toBe(false);
    expect(context).toMatchObject({ issued: true, dropped: [] });
    expect([...((context?.capabilities as string[]) ?? [])].sort()).toEqual(expected);

    // Dead after the hook.
    const key = readFileSync(join(appDir, "key.txt"), "utf8");
    expect(existsSync(join(appDir, "key.txt"))).toBe(true);
    expect(resolveRuntimeContext(key, { readOnly: true })).toBeNull();
  }, 90_000);
});
