import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import { CloudAuthError } from "../cloud-auth/errors.js";
import { readConfirmedSecret, readHiddenSecret, readNonInteractiveSecret } from "./secret-input.js";

describe("confirmed secret input", () => {
  test("reads one redirected value without trimming meaningful whitespace", async () => {
    const input = new PassThrough();
    input.end("  secret value  \n");

    const result = await readConfirmedSecret({ fromStdin: true, prompt: "Password: " }, { input: input as never });

    expect(result).toBe("  secret value  ");
  });

  test("rejects non-interactive input unless stdin mode is explicit", async () => {
    const input = new PassThrough();
    input.end("secret\n");

    await expect(readConfirmedSecret({ prompt: "Password: " }, { input: input as never })).rejects.toMatchObject({
      code: "PAYLOAD_INVALID",
    });
  });

  test("confirms TTY input without echoing either value", async () => {
    const input = new PassThrough() as PassThrough & {
      isRaw: boolean;
      isTTY: boolean;
      setRawMode(mode: boolean): void;
    };
    input.isRaw = false;
    input.isTTY = true;
    input.setRawMode = (mode) => {
      input.isRaw = mode;
    };
    let output = "";
    const pending = readConfirmedSecret(
      { confirmPrompt: "Confirm: ", prompt: "Password: " },
      {
        input,
        output: {
          write: (value) => {
            output += String(value);
            return true;
          },
        },
      },
    );
    input.write("super secret\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    input.write("super secret\n");

    await expect(pending).resolves.toBe("super secret");
    expect(output).toBe("Password: \nConfirm: \n");
    expect(output).not.toContain("super secret");
  });

  test("reads a provided secret without touching stdin", async () => {
    await expect(readNonInteractiveSecret({ provided: "gateway-token" })).resolves.toBe("gateway-token");
  });

  test("rejects TTY stdin for non-interactive secrets", async () => {
    const input = new PassThrough() as PassThrough & { isTTY: boolean };
    input.isTTY = true;
    await expect(readNonInteractiveSecret({ fromStdin: true }, { input })).rejects.toThrow(/TTY prompts are disabled/);
  });

  test("does not include submitted secret in size errors", async () => {
    const input = new PassThrough();
    const secret = "sensitive-value";
    input.end(`${secret}\n`);

    try {
      await readConfirmedSecret({ fromStdin: true, prompt: "Password: " }, { input: input as never, maxBytes: 4 });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(CloudAuthError);
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe("hidden secret input (ravi connect)", () => {
  function fakeTty() {
    const input = new PassThrough() as PassThrough & {
      isRaw: boolean;
      isTTY: boolean;
      setRawMode(mode: boolean): void;
    };
    input.isRaw = false;
    input.isTTY = true;
    input.setRawMode = (mode) => {
      input.isRaw = mode;
    };
    return input;
  }

  test("reads one TTY value without echoing it and without asking for confirmation", async () => {
    const input = fakeTty();
    let output = "";
    const pending = readHiddenSecret(
      { prompt: "Code: " },
      {
        input,
        output: {
          write: (value) => {
            output += String(value);
            return true;
          },
        },
      },
    );
    input.write("sk-ant-oat01-hidden-value \n");
    await expect(pending).resolves.toBe("sk-ant-oat01-hidden-value");
    expect(output).toBe("Code: \n");
    expect(output).not.toContain("hidden-value");
    expect(input.isRaw).toBe(false);
  });

  test("reads redirected stdin when --stdin is explicit, trimming the pasted line ending", async () => {
    const input = new PassThrough();
    input.end("sk-ant-api03-from-file\n");
    await expect(readHiddenSecret({ fromStdin: true, prompt: "Code: " }, { input: input as never })).resolves.toBe(
      "sk-ant-api03-from-file",
    );
  });

  test("refuses a non-interactive stream without --stdin", async () => {
    const input = new PassThrough();
    input.end("sk-ant-api03-x\n");
    await expect(readHiddenSecret({ prompt: "Code: " }, { input: input as never })).rejects.toBeInstanceOf(
      CloudAuthError,
    );
  });
});
