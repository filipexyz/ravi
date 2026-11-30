import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("../config-store.js", () => ({
  configStore: {
    resolveInstanceId: (accountId: string) => (accountId === "hana-slack" ? undefined : accountId),
  },
}));

import { runWithContext } from "./context.js";
import { mapMediaSendFailure, MediaSendAuthError } from "./media-send-auth.js";

const { sendMediaWithOmniCli, resolveMediaSendTarget } = await import("./media-send.js");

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
