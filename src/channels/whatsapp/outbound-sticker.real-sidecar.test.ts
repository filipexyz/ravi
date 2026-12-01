import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { tinyWebp } from "../../test/webp.js";
import { createWhatsAppMediaDelivery } from "./driver.js";
import { SIDECAR_BINARY_ENV, resolveSidecarBinary } from "./protocol/sidecar-binary.js";
import { SidecarTransport } from "./transport/sidecar.js";

/**
 * A sticker against the REAL sidecar binary (the one the package ships), not a fixture.
 *
 * A fixture written in TypeScript carried the wrong arguments once (the display name of a document sent with an image)
 * and passed. The sidecar validates `sendMedia` before it needs a connection, so a binary with no paired device answers
 * `invalid_args` to an argument it refuses and `not_paired` to one it accepts: that difference is the proof, and it needs
 * no number. The test runs where a binary is installed (`RAVI_WHATSAPP_SIDECAR_BIN`, or the global package) and is
 * skipped where there is none.
 */

function findBinary(): string | undefined {
  const override = process.env[SIDECAR_BINARY_ENV]?.trim();
  if (override) return existsSync(override) ? override : undefined;
  const bunInstall = process.env.BUN_INSTALL?.trim() || join(homedir(), ".bun");
  const resolved = resolveSidecarBinary({
    packageRoot: join(bunInstall, "install", "global", "node_modules", "ravi.bot"),
    env: {},
  });
  return resolved.ok && existsSync(resolved.path) ? resolved.path : undefined;
}

const binary = findBinary();
const CHAT = "5511900000001@s.whatsapp.net";
const TARGET = { channel: "whatsapp", accountId: "main", chatId: CHAT };

describe.skipIf(!binary)("a sticker against the real sidecar binary", () => {
  let work: string;
  let mediaDir: string;
  let transport: SidecarTransport;

  beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), "whatsapp-real-sidecar-sticker-"));
    mediaDir = join(work, "media");
    mkdirSync(mediaDir, { mode: 0o700 });
    transport = new SidecarTransport({
      binaryPath: binary!,
      args: ["--device-db", join(work, "device.db"), "--media-dir", mediaDir],
      env: { PATH: process.env.PATH, HOME: work },
      autoConnect: false,
      label: "main",
      helloTimeoutMs: 20_000,
    });
    await transport.start();
  });

  afterEach(async () => {
    await transport.stop();
    rmSync(work, { recursive: true, force: true });
  });

  const sendRaw = (overrides: Record<string, unknown>) =>
    transport
      .sendMedia({
        to: CHAT,
        kind: "sticker",
        path: join(mediaDir, "wave.webp"),
        mimeType: "image/webp",
        clientId: "c-1",
        ...overrides,
      } as never)
      .then(
        () => null,
        (error: { code: string; message: string }) => error,
      );

  it("knows the sticker kind and refuses a caption or a display name on it (what the driver must never send)", async () => {
    const accepted = await sendRaw({});
    // Past the validator, the first thing missing is a paired device.
    expect(accepted).toMatchObject({ code: "not_paired" });

    const withCaption = await sendRaw({ caption: "oi" });
    expect(withCaption).toMatchObject({ code: "invalid_args" });
    expect(withCaption!.message).toContain("sticker carries no caption");

    const withName = await sendRaw({ fileName: "wave.webp" });
    expect(withName).toMatchObject({ code: "invalid_args" });
    expect(withName!.message).toContain("fileName only applies to a document");

    const unknownKind = await sendRaw({ kind: "gif" });
    expect(unknownKind).toMatchObject({ code: "invalid_args" });
    expect(unknownKind!.message).toContain("sticker");
  });

  it("the driver's sticker request, caption included, is exactly what the binary accepts", async () => {
    const delivery = createWhatsAppMediaDelivery("main", transport, undefined, { mediaDir });
    const source = join(work, "wave.webp");
    const bytes = tinyWebp(400);
    writeFileSync(source, bytes);

    const error = await delivery
      .deliverMedia({
        sessionName: "s",
        idempotencyKey: "k-1",
        target: TARGET,
        type: "sticker",
        filePath: source,
        filename: "wave.webp",
        mimeType: "image/webp",
        // A caption must never reach the sidecar for a sticker: the driver drops it.
        caption: "oi",
      })
      .then(
        () => null,
        (e: { code: string; message: string }) => e,
      );

    // `invalid_args` would mean the driver sent something the real validator refuses.
    expect(error).toMatchObject({ code: "not_paired" });
  });
});
