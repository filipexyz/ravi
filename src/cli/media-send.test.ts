import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The router reads the account table through `getConfig`: a case sets `routerConfig` to decide who owns the account.
let routerConfig: Record<string, unknown> = { channels: {}, instances: {}, instanceToAccount: {} };
mock.module("../config-store.js", () => ({
  configStore: {
    resolveInstanceId: (accountId: string) => (accountId === "hana-slack" ? undefined : accountId),
    getConfig: () => routerConfig,
  },
}));

import { runWithContext } from "./context.js";
import { mapMediaSendFailure, MediaSendAuthError } from "./media-send-auth.js";
import { stageOutboundMedia } from "../channels/outbound-media-staging.js";
import type { ChannelOutboundJob } from "../channels/outbound-stream.js";
import { tinyWebp } from "../test/webp.js";

const { sendMediaWithOmniCli, resolveMediaSendTarget, sendStickerThroughNativeChannel } = await import(
  "./media-send.js"
);

const ORIGINAL_OMNI_API_URL = process.env.OMNI_API_URL;
const ORIGINAL_OMNI_API_KEY = process.env.OMNI_API_KEY;

function restoreOmniEnv(): void {
  if (ORIGINAL_OMNI_API_URL === undefined) delete process.env.OMNI_API_URL;
  else process.env.OMNI_API_URL = ORIGINAL_OMNI_API_URL;
  if (ORIGINAL_OMNI_API_KEY === undefined) delete process.env.OMNI_API_KEY;
  else process.env.OMNI_API_KEY = ORIGINAL_OMNI_API_KEY;
}

const ORIGINAL_PATH = process.env.PATH ?? "";
const ORIGINAL_OMNI_CLI_PATH = process.env.OMNI_CLI_PATH;
const ORIGINAL_BUN_INSTALL = process.env.BUN_INSTALL;
const tempDirs: string[] = [];

// The resolver reads OMNI_CLI_PATH before the PATH: a value exported in the developer's shell would run that binary,
// with the real `send` arguments, instead of the fixture of the case.
beforeEach(() => {
  delete process.env.OMNI_CLI_PATH;
});

afterEach(() => {
  routerConfig = { channels: {}, instances: {}, instanceToAccount: {} };
  process.env.PATH = ORIGINAL_PATH;
  if (ORIGINAL_OMNI_CLI_PATH === undefined) delete process.env.OMNI_CLI_PATH;
  else process.env.OMNI_CLI_PATH = ORIGINAL_OMNI_CLI_PATH;
  if (ORIGINAL_BUN_INSTALL === undefined) delete process.env.BUN_INSTALL;
  else process.env.BUN_INSTALL = ORIGINAL_BUN_INSTALL;
  restoreOmniEnv();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveMediaSendTarget", () => {
  it("resolves account and chat from tool context source without --account/--to", () => {
    const target = runWithContext(
      {
        source: {
          channel: "whatsapp-baileys",
          accountId: "acct-media",
          chatId: "group:120363425628305127",
          threadId: "thread-1",
        },
      },
      () => resolveMediaSendTarget(),
    );

    expect(target).toEqual({
      channel: "whatsapp-baileys",
      accountId: "acct-media",
      instanceId: "acct-media",
      chatId: "120363425628305127@g.us",
      threadId: "thread-1",
    });
  });
});

describe("sendMediaWithOmniCli", () => {
  // The daemon started from a non-interactive shell has no ~/.bun/bin on its PATH, where `bun add -g` puts omni.
  function fakeOmniThatRecordsItsPath(binDir: string, pathFile: string): string {
    mkdirSync(binDir, { recursive: true });
    const omniPath = join(binDir, "omni");
    writeFileSync(
      omniPath,
      `#!/bin/sh
printf '%s' "$PATH" > "${pathFile}"
printf '{"success":true,"message":"Media sent","data":{"messageId":"msg-test","status":"sent"}}\n'
`,
    );
    chmodSync(omniPath, 0o755);
    return omniPath;
  }

  const groupTarget = { channel: "whatsapp-baileys", accountId: "acct-media", chatId: "group:120363425628305127" };

  it("sends with the omni named by OMNI_CLI_PATH although the PATH does not hold it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);
    const pathFile = join(dir, "child-path.txt");
    const omniPath = fakeOmniThatRecordsItsPath(join(dir, "elsewhere"), pathFile);
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");

    process.env.PATH = "/usr/bin:/bin";
    process.env.OMNI_CLI_PATH = omniPath;

    const result = await sendMediaWithOmniCli({ filePath: mediaPath, target: groupTarget });

    expect(result.delivery.transport).toBe("omni-send");
    expect(readFileSync(pathFile, "utf-8")).toBe(`${join(dir, "elsewhere")}:/usr/bin:/bin`);
  });

  it("names the omni it found when the binary cannot run because its interpreter is missing", async () => {
    // The shape of a global bun install on a host whose bun is not where the shebang says: the file is there and
    // executable, and the kernel still answers ENOENT. "not found in PATH" would send the operator to the wrong place.
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);
    const omniPath = join(dir, "omni");
    writeFileSync(omniPath, "#!/nonexistent/interpreter-for-omni\nexit 0\n");
    chmodSync(omniPath, 0o755);
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");

    process.env.PATH = "/usr/bin:/bin";
    process.env.OMNI_CLI_PATH = omniPath;

    const failure = await sendMediaWithOmniCli({ filePath: mediaPath, target: groupTarget }).then(
      () => null,
      (error: unknown) => error as Error & { cause?: { code?: string } },
    );

    expect(failure).not.toBeNull();
    expect(failure?.message).toContain(omniPath);
    expect(failure?.message).toContain("could not be executed");
    expect(failure?.message).toContain("interpreter");
    expect(failure?.message).not.toContain("not found in PATH");
    expect(failure?.cause?.code).toBe("ENOENT");
  });

  it("sends with the omni in the global bun bin when the PATH lacks it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);
    const pathFile = join(dir, "child-path.txt");
    fakeOmniThatRecordsItsPath(join(dir, "bun-home", "bin"), pathFile);
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");

    process.env.PATH = "/usr/bin:/bin";
    delete process.env.OMNI_CLI_PATH;
    process.env.BUN_INSTALL = join(dir, "bun-home");

    const result = await sendMediaWithOmniCli({ filePath: mediaPath, target: groupTarget });

    expect(result.delivery.transport).toBe("omni-send");
    // The omni's own directory leads, so a `#!/usr/bin/env bun` shebang finds the bun installed beside it.
    expect(readFileSync(pathFile, "utf-8")).toBe(`${join(dir, "bun-home", "bin")}:/usr/bin:/bin`);
  });

  it("uses omni send directly and preserves thread-aware arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);

    const argsFile = join(dir, "args.txt");
    const omniPath = join(dir, "omni");
    writeFileSync(
      omniPath,
      `#!/bin/sh
printf '%s\n' "$@" > "${argsFile}"
printf '{"success":true,"message":"Media sent","data":{"messageId":"msg-test","status":"sent"}}\n'
`,
    );
    chmodSync(omniPath, 0o755);

    const mediaPath = join(dir, "sample.ogg");
    writeFileSync(mediaPath, "audio");

    process.env.PATH = `${dir}:${ORIGINAL_PATH}`;

    const result = await sendMediaWithOmniCli({
      filePath: mediaPath,
      voiceNote: true,
      target: {
        channel: "whatsapp-baileys",
        accountId: "bdd3db21-63ef-41b1-a48c-2fdf86df238c",
        chatId: "group:120363425628305127",
        threadId: "thread-1",
      },
    });

    const args = readFileSync(argsFile, "utf-8").trim().split("\n");
    expect(args).toEqual([
      "send",
      "--instance",
      "bdd3db21-63ef-41b1-a48c-2fdf86df238c",
      "--to",
      "120363425628305127@g.us",
      "--media",
      mediaPath,
      "--voice",
      "--thread-id",
      "thread-1",
    ]);
    expect(result.target).toEqual({
      channel: "whatsapp-baileys",
      accountId: "bdd3db21-63ef-41b1-a48c-2fdf86df238c",
      instanceId: "bdd3db21-63ef-41b1-a48c-2fdf86df238c",
      chatId: "120363425628305127@g.us",
      threadId: "thread-1",
    });
    expect(result.delivery).toMatchObject({
      transport: "omni-send",
      message: "Media sent",
      messageId: "msg-test",
      status: "sent",
    });
  });

  it("injects the runtime Omni credentials so the CLI cannot prefer a stale servers.list key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);

    const envFile = join(dir, "env.txt");
    const configFile = join(dir, "captured-config.json");
    const omniPath = join(dir, "omni");
    writeFileSync(
      omniPath,
      `#!/bin/sh
printf 'OMNI_API_URL=%s\\nOMNI_API_KEY=%s\\nOMNI_CONFIG_DIR=%s\\n' \\
  "$OMNI_API_URL" "$OMNI_API_KEY" "$OMNI_CONFIG_DIR" > "${envFile}"
if [ -n "$OMNI_CONFIG_DIR" ] && [ -f "$OMNI_CONFIG_DIR/config.json" ]; then
  cp "$OMNI_CONFIG_DIR/config.json" "${configFile}"
fi
printf '{"success":true,"message":"Media sent","data":{"messageId":"msg-auth","status":"sent"}}\\n'
`,
    );
    chmodSync(omniPath, 0o755);

    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");

    process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
    process.env.OMNI_API_URL = "http://omni.runtime.test:8882";
    process.env.OMNI_API_KEY = "runtime-primary-key";

    await sendMediaWithOmniCli({
      filePath: mediaPath,
      target: {
        channel: "whatsapp-baileys",
        accountId: "acct-media",
        chatId: "5511999999999",
      },
    });

    const env = readFileSync(envFile, "utf-8");
    expect(env).toContain("OMNI_API_URL=http://omni.runtime.test:8882");
    expect(env).toContain("OMNI_API_KEY=runtime-primary-key");
    expect(env).toMatch(/OMNI_CONFIG_DIR=\/.+/);

    const captured = JSON.parse(readFileSync(configFile, "utf-8")) as {
      apiKey: string;
      apiUrl: string;
      servers: { active: string; list: { default: { apiKey: string; url: string } } };
    };
    expect(captured.apiUrl).toBe("http://omni.runtime.test:8882");
    expect(captured.apiKey).toBe("runtime-primary-key");
    expect(captured.servers.active).toBe("default");
    expect(captured.servers.list.default).toEqual({
      url: "http://omni.runtime.test:8882",
      apiKey: "runtime-primary-key",
    });
  });

  it("throws MediaSendAuthError when Omni reports Invalid API key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);

    const omniPath = join(dir, "omni");
    writeFileSync(
      omniPath,
      `#!/bin/sh
printf '{"success":false,"error":"Invalid API key"}\\n' >&2
exit 1
`,
    );
    chmodSync(omniPath, 0o755);

    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");

    process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
    process.env.OMNI_API_URL = "http://omni.runtime.test:8882";
    process.env.OMNI_API_KEY = "runtime-primary-key";

    await expect(
      sendMediaWithOmniCli({
        filePath: mediaPath,
        target: {
          channel: "whatsapp-baileys",
          accountId: "acct-media",
          chatId: "5511999999999",
        },
      }),
    ).rejects.toBeInstanceOf(MediaSendAuthError);
  });

  it("media_send_preserves_nested_omni_provider_cause_without_instance_token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);
    const omniPath = join(dir, "omni");
    writeFileSync(
      omniPath,
      `#!/bin/sh
printf '%s\\n' '{"success":false,"error":{"code":"unsupported_media_type","status":415,"message":"Omni rejected upload: unsupported media format","cause":"Decoder rejected the file signature; token=MEDIA_INSTANCE_SECRET"}}' >&2
exit 1
`,
    );
    chmodSync(omniPath, 0o755);
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");
    process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
    process.env.OMNI_API_URL = "http://omni.runtime.test:8882";
    process.env.OMNI_API_KEY = "runtime-primary-key";
    let caught: unknown;
    try {
      await sendMediaWithOmniCli({
        filePath: mediaPath,
        target: { channel: "whatsapp-baileys", accountId: "acct-media", chatId: "5511999999999" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const failure = mapMediaSendFailure(caught);
    expect(failure.code).toBe("MEDIA_SEND_FAILED");
    expect(failure.cause).toContain("Omni rejected upload: unsupported media format");
    expect(failure.cause).toContain("Decoder rejected the file signature");
    expect(failure.context).toMatchObject({
      operation: "media send",
      provider: "omni",
      code: "unsupported_media_type",
      status: 415,
    });
    expect(JSON.stringify(failure)).not.toContain("MEDIA_INSTANCE_SECRET");
  });

  it("uses native Slack delivery when the source channel is Slack", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-"));
    tempDirs.push(dir);
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image");
    const slackCalls: unknown[] = [];

    const result = await sendMediaWithOmniCli(
      {
        filePath: mediaPath,
        caption: "native upload",
        target: {
          channel: "slack",
          accountId: "hana-slack",
          chatId: "C123",
          threadId: "1783999999.000099",
        },
      },
      {
        sendSlackMedia: async (input) => {
          slackCalls.push(input);
          return {
            transport: "slack-native",
            provider: "slack",
            success: true,
            status: "sent",
            fileId: "F123",
            messageId: "1784000000.000100",
            raw: { ok: true },
          };
        },
      },
    );

    expect(slackCalls).toEqual([
      {
        accountId: "hana-slack",
        chatId: "C123",
        filePath: mediaPath,
        filename: "sample.png",
        caption: "native upload",
        threadId: "1783999999.000099",
      },
    ]);
    expect(result.target).toEqual({
      channel: "slack",
      accountId: "hana-slack",
      instanceId: "hana-slack",
      chatId: "C123",
      threadId: "1783999999.000099",
    });
    expect(result.delivery).toMatchObject({
      transport: "slack-native",
      provider: "slack",
      fileId: "F123",
      messageId: "1784000000.000100",
    });
  });
});

/** A watch that answers the same outcome whatever happens, for the cases that are not about the order of events. */
function fixedOutcome(outcome: unknown) {
  return (() => ({ wait: async () => outcome, cancel: () => {} })) as never;
}

describe("sendMediaWithOmniCli: an account a native channel owns", () => {
  const OMNI_UUID = "11111111-1111-1111-1111-111111111111";
  const CHAT = "5511900000001@s.whatsapp.net";
  const target = { channel: "whatsapp", accountId: "main", chatId: CHAT };

  function ownedBy(mode: "active" | "shadow" | undefined): void {
    routerConfig = {
      channels: mode
        ? { main: { name: "main", provider: "whatsapp", enabled: true, mode, createdAt: 1, updatedAt: 1 } }
        : {},
      instances: {
        main: {
          name: "main",
          instanceId: OMNI_UUID,
          channel: "whatsapp",
          dmPolicy: "open",
          groupPolicy: "open",
          contactIntakeMode: "off",
          createdAt: 1,
          updatedAt: 1,
        },
      },
      instanceToAccount: { [OMNI_UUID]: "main" },
    };
  }

  /** An `omni` on the PATH that leaves a marker when it runs, so a test can prove the Omni was (not) called. */
  function omniWithMarker(dir: string): string {
    const marker = join(dir, "omni-was-called");
    const omniPath = join(dir, "omni");
    writeFileSync(
      omniPath,
      `#!/bin/sh
printf '%s\n' "$@" > "${marker}"
printf '{"success":true,"message":"Media sent","data":{"messageId":"msg-omni","status":"sent"}}\n'
`,
    );
    chmodSync(omniPath, 0o755);
    process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
    return marker;
  }

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-native-"));
    tempDirs.push(dir);
    const root = join(dir, "staging");
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image-bytes");
    const published: ChannelOutboundJob[] = [];
    const enqueueDependencies = {
      stage: (input: Parameters<typeof stageOutboundMedia>[0]) => stageOutboundMedia({ ...input, root }),
      publish: async (job: ChannelOutboundJob) => {
        published.push(job);
        return { ok: true, disposition: "published" } as never;
      },
    };
    return { dir, root, mediaPath, published, enqueueDependencies };
  }

  it("an active native account publishes a media job and never calls the Omni", async () => {
    ownedBy("active");
    const { dir, mediaPath, published, enqueueDependencies } = fixture();
    const marker = omniWithMarker(dir);

    const result = await sendMediaWithOmniCli(
      { filePath: mediaPath, caption: "segue", target },
      { enqueueDependencies, watchOutcome: fixedOutcome({ status: "delivered", messageId: "m-1" }) },
    );

    expect(existsSync(marker)).toBe(false);
    expect(published).toHaveLength(1);
    const content = published[0]!.request.content;
    expect(content.type).toBe("media");
    if (content.type !== "media") throw new Error("not media");
    expect(content.media).toMatchObject({
      kind: "image",
      filename: "sample.png",
      mimeType: "image/png",
      caption: "segue",
    });
    expect(published[0]!.request).toMatchObject({ accountId: "main", targetChatId: CHAT, channelId: "whatsapp" });
    expect(result.delivery).toMatchObject({ transport: "channel-outbound", status: "delivered", messageId: "m-1" });
  });

  it("answers queued when the runner reports nothing in time, with the job id", async () => {
    ownedBy("active");
    const { mediaPath, published, enqueueDependencies } = fixture();

    const result = await sendMediaWithOmniCli(
      { filePath: mediaPath, target },
      { enqueueDependencies, watchOutcome: fixedOutcome({ status: "pending" }) },
    );

    expect(result.delivery).toMatchObject({
      transport: "channel-outbound",
      status: "queued",
      jobId: published[0]!.jobId,
    });
    expect((result.delivery as { note?: string }).note).toContain("not confirmed");
  });

  it("answers failed (an error the command prints) when the runner reports a final failure", async () => {
    ownedBy("active");
    const { mediaPath, enqueueDependencies } = fixture();

    const failure = await sendMediaWithOmniCli(
      { filePath: mediaPath, target },
      {
        enqueueDependencies,
        watchOutcome: fixedOutcome({ status: "failed", reason: "invalid_media", error: "unsupported" }),
      },
    ).then(
      () => null,
      (error: unknown) => error as Error & { code?: string; retryable?: boolean },
    );

    expect(failure?.name).toBe("NativeMediaSendError");
    expect(failure).toMatchObject({ code: "delivery_failed", retryable: false });
    expect(failure?.message).toContain("invalid_media");
  });

  it("warns the agent that the caption of an audio file is ignored", async () => {
    ownedBy("active");
    const { dir, published, enqueueDependencies } = fixture();
    const audio = join(dir, "nota.ogg");
    writeFileSync(audio, "ogg");

    const result = await sendMediaWithOmniCli(
      { filePath: audio, caption: "olha", voiceNote: true, target },
      { enqueueDependencies, watchOutcome: fixedOutcome({ status: "delivered" }) },
    );

    expect((result.delivery as { warnings: string[] }).warnings.join(" ")).toContain("caption");
    const content = published[0]!.request.content;
    if (content.type !== "media") throw new Error("not media");
    expect(content.media.voiceNote).toBe(true);
  });

  it("refuses a file from the state directory before anything is queued", async () => {
    ownedBy("active");
    const { published, enqueueDependencies } = fixture();
    const stateDir = join(process.env.RAVI_STATE_DIR as string, "media-send-guard");
    mkdirSync(stateDir, { recursive: true });
    tempDirs.push(stateDir);
    const secret = join(stateDir, "device.db");
    writeFileSync(secret, "SECRET");

    const failure = await sendMediaWithOmniCli({ filePath: secret, target }, { enqueueDependencies }).then(
      () => null,
      (error: unknown) => error as Error & { code?: string },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "invalid_media" });
    expect(published).toHaveLength(0);
  });

  it("a shadow native account stays on the Omni, with the same arguments as before", async () => {
    ownedBy("shadow");
    const { dir, mediaPath, published, enqueueDependencies } = fixture();
    const marker = omniWithMarker(dir);

    const result = await sendMediaWithOmniCli({ filePath: mediaPath, target }, { enqueueDependencies });

    expect(published).toHaveLength(0);
    expect(result.delivery.transport).toBe("omni-send");
    expect(readFileSync(marker, "utf-8").trim().split("\n")).toEqual([
      "send",
      "--instance",
      "main",
      "--to",
      CHAT,
      "--media",
      mediaPath,
    ]);
  });

  it("an account without a native row stays on the Omni", async () => {
    ownedBy(undefined);
    const { dir, mediaPath, published, enqueueDependencies } = fixture();
    omniWithMarker(dir);

    const result = await sendMediaWithOmniCli({ filePath: mediaPath, target }, { enqueueDependencies });

    expect(published).toHaveLength(0);
    expect(result.delivery.transport).toBe("omni-send");
  });

  it("a Slack target never reaches the router", async () => {
    ownedBy("active");
    const { mediaPath, published, enqueueDependencies } = fixture();
    let routed = false;

    await sendMediaWithOmniCli(
      { filePath: mediaPath, target: { channel: "slack", accountId: "hana-slack", chatId: "C123" } },
      {
        enqueueDependencies,
        routeMedia: (() => {
          routed = true;
          throw new Error("must not be asked");
        }) as never,
        sendSlackMedia: async () => ({
          transport: "slack-native",
          provider: "slack",
          success: true,
          status: "sent",
          fileId: "F1",
          messageId: "1",
          raw: {},
        }),
      },
    );

    expect(routed).toBe(false);
    expect(published).toHaveLength(0);
  });
});

describe("sendStickerThroughNativeChannel: a sticker for an account a native channel owns", () => {
  const OMNI_UUID = "11111111-1111-1111-1111-111111111111";
  const CHAT = "5511900000001@s.whatsapp.net";
  const target = { channel: "whatsapp", accountId: "main", chatId: CHAT };

  function ownedBy(mode: "active" | "shadow" | undefined): void {
    routerConfig = {
      channels: mode
        ? { main: { name: "main", provider: "whatsapp", enabled: true, mode, createdAt: 1, updatedAt: 1 } }
        : {},
      instances: {
        main: {
          name: "main",
          instanceId: OMNI_UUID,
          channel: "whatsapp",
          dmPolicy: "open",
          groupPolicy: "open",
          contactIntakeMode: "off",
          createdAt: 1,
          updatedAt: 1,
        },
      },
      instanceToAccount: { [OMNI_UUID]: "main" },
    };
  }

  function fixture(bytes: Buffer = tinyWebp(200)) {
    const dir = mkdtempSync(join(tmpdir(), "ravi-sticker-send-native-"));
    tempDirs.push(dir);
    const root = join(dir, "staging");
    const stickerPath = join(dir, "wave.webp");
    writeFileSync(stickerPath, bytes);
    const published: ChannelOutboundJob[] = [];
    const enqueueDependencies = {
      stage: (input: Parameters<typeof stageOutboundMedia>[0]) => stageOutboundMedia({ ...input, root }),
      publish: async (job: ChannelOutboundJob) => {
        published.push(job);
        return { ok: true, disposition: "published" } as never;
      },
    };
    return { dir, stickerPath, published, enqueueDependencies };
  }

  it("an active native account publishes a sticker job and says delivered with the runner's message id", async () => {
    ownedBy("active");
    const { stickerPath, published, enqueueDependencies } = fixture();

    const result = await sendStickerThroughNativeChannel(
      { filePath: stickerPath, filename: "wave.webp", target },
      { enqueueDependencies, watchOutcome: fixedOutcome({ status: "delivered", messageId: "m-1" }) },
    );

    expect(published).toHaveLength(1);
    const content = published[0]!.request.content;
    if (content.type !== "media") throw new Error("not media");
    expect(content.media).toMatchObject({ kind: "sticker", mimeType: "image/webp", filename: "wave.webp", size: 200 });
    expect(published[0]!.request).toMatchObject({ accountId: "main", targetChatId: CHAT, channelId: "whatsapp" });
    expect(result?.type).toBe("sticker");
    expect(result?.delivery).toMatchObject({ transport: "channel-outbound", status: "delivered", messageId: "m-1" });
  });

  it("answers queued with the job id when the runner reports nothing in time", async () => {
    ownedBy("active");
    const { stickerPath, published, enqueueDependencies } = fixture();

    const result = await sendStickerThroughNativeChannel(
      { filePath: stickerPath, target },
      { enqueueDependencies, watchOutcome: fixedOutcome({ status: "pending" }) },
    );

    expect(result?.delivery).toMatchObject({ status: "queued", jobId: published[0]!.jobId });
  });

  it("answers failed (an error the command prints) when the runner reports a final failure", async () => {
    ownedBy("active");
    const { stickerPath, enqueueDependencies } = fixture();

    const failure = await sendStickerThroughNativeChannel(
      { filePath: stickerPath, target },
      { enqueueDependencies, watchOutcome: fixedOutcome({ status: "failed", reason: "invalid_media", error: "no" }) },
    ).then(
      () => null,
      (error: unknown) => error as Error & { code?: string; retryable?: boolean },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "delivery_failed", retryable: false });
  });

  it("refuses a file that is not WebP before anything is queued", async () => {
    ownedBy("active");
    const { stickerPath, published, enqueueDependencies } = fixture(Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"));

    const failure = await sendStickerThroughNativeChannel(
      { filePath: stickerPath, target },
      { enqueueDependencies },
    ).then(
      () => null,
      (error: unknown) => error as Error & { code?: string },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "invalid_media" });
    expect(failure?.message).toContain("WebP");
    expect(published).toHaveLength(0);
  });

  it("returns null for a shadow account, an Omni account and an unknown account: they keep the event path", async () => {
    const { stickerPath, published, enqueueDependencies } = fixture();
    for (const mode of ["shadow", undefined] as const) {
      ownedBy(mode);
      expect(
        await sendStickerThroughNativeChannel({ filePath: stickerPath, target }, { enqueueDependencies }),
      ).toBeNull();
    }
    routerConfig = { channels: {}, instances: {}, instanceToAccount: {} };
    expect(
      await sendStickerThroughNativeChannel(
        { filePath: stickerPath, target: { ...target, accountId: "ghost" } },
        { enqueueDependencies },
      ),
    ).toBeNull();
    expect(published).toHaveLength(0);
  });

  it("returns null for a Slack account without consulting anything else", async () => {
    const { stickerPath, published, enqueueDependencies } = fixture();
    const result = await sendStickerThroughNativeChannel(
      { filePath: stickerPath, target: { channel: "slack", accountId: "hana-slack", chatId: "C123" } },
      {
        enqueueDependencies,
        routeMedia: () => ({
          kind: "slack",
          accountId: "hana-slack",
          instanceId: "hana-slack",
          credentialConfigured: true,
        }),
      },
    );
    expect(result).toBeNull();
    expect(published).toHaveLength(0);
  });
});

describe("sendMediaWithOmniCli: the outcome watch opens before the publish (N1)", () => {
  const OMNI_UUID = "11111111-1111-1111-1111-111111111111";
  const target = { channel: "whatsapp", accountId: "main", chatId: "5511900000001@s.whatsapp.net" };

  function nativeActive(): void {
    routerConfig = {
      channels: {
        main: { name: "main", provider: "whatsapp", enabled: true, mode: "active", createdAt: 1, updatedAt: 1 },
      },
      instances: {
        main: {
          name: "main",
          instanceId: OMNI_UUID,
          channel: "whatsapp",
          dmPolicy: "open",
          groupPolicy: "open",
          contactIntakeMode: "off",
          createdAt: 1,
          updatedAt: 1,
        },
      },
      instanceToAccount: { [OMNI_UUID]: "main" },
    };
  }

  /** A pub/sub like the real subscription: an event emitted while nobody listens is lost. */
  function bus() {
    const listeners = new Set<(data: Record<string, unknown>) => void>();
    return {
      emit: (data: Record<string, unknown>) => {
        for (const listener of listeners) listener(data);
      },
      subscribe: (_topic: string, options: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          const queue: Array<Record<string, unknown>> = [];
          let wake: (() => void) | null = null;
          const listener = (data: Record<string, unknown>) => {
            queue.push(data);
            wake?.();
          };
          listeners.add(listener);
          try {
            while (!options.signal.aborted) {
              const next = queue.shift();
              if (next) {
                yield { data: next };
                continue;
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
                options.signal.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          } finally {
            listeners.delete(listener);
          }
        },
      }),
    };
  }

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "ravi-media-send-watch-"));
    tempDirs.push(dir);
    const root = join(dir, "staging");
    const mediaPath = join(dir, "sample.png");
    writeFileSync(mediaPath, "image-bytes");
    return { dir, root, mediaPath };
  }

  it("a final failure that the runner reports the moment the job is published is a failure, not 'queued' for 30 s", async () => {
    nativeActive();
    const { root, mediaPath } = setup();
    const events = bus();

    const failure = await sendMediaWithOmniCli(
      { filePath: mediaPath, target },
      {
        outcomeDependencies: { subscribe: events.subscribe as never, getReceipt: () => null },
        outcomeTimeoutMs: 2_000,
        enqueueDependencies: {
          stage: (input) => stageOutboundMedia({ ...input, root }),
          publish: async (job: ChannelOutboundJob) => {
            // The runner answers before `publish` returns: the failure is on the bus before any later subscription.
            events.emit({
              jobId: job.jobId,
              status: "failed",
              retryable: false,
              reason: "invalid_args",
              error: "outside media dir",
            });
            return { ok: true, disposition: "published" } as never;
          },
        },
      },
    ).then(
      () => null,
      (error: unknown) => error as Error & { code?: string },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "delivery_failed" });
    expect(failure?.message).toContain("invalid_args");
  });

  it("a delivered event that arrives before the publish returns is delivered", async () => {
    nativeActive();
    const { root, mediaPath } = setup();
    const events = bus();

    const result = await sendMediaWithOmniCli(
      { filePath: mediaPath, target },
      {
        outcomeDependencies: { subscribe: events.subscribe as never, getReceipt: () => null },
        outcomeTimeoutMs: 2_000,
        enqueueDependencies: {
          stage: (input) => stageOutboundMedia({ ...input, root }),
          publish: async (job: ChannelOutboundJob) => {
            events.emit({ jobId: job.jobId, status: "delivered", messageId: "m-fast" });
            return { ok: true, disposition: "published" } as never;
          },
        },
      },
    );

    expect(result.delivery).toMatchObject({ status: "delivered", messageId: "m-fast" });
  });
});
