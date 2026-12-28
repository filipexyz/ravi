import { afterEach, describe, expect, it, mock } from "bun:test";
import type { spawnSync, SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";
import { parseSecurityPasswordLine, readSecret, writeSecret } from "./backends.js";
import { CredentialBrokerError } from "./errors.js";

const originalService = process.env.RAVI_CREDENTIALS_KEYCHAIN_SERVICE;

afterEach(() => {
  if (originalService === undefined) delete process.env.RAVI_CREDENTIALS_KEYCHAIN_SERVICE;
  else process.env.RAVI_CREDENTIALS_KEYCHAIN_SERVICE = originalService;
});

function processResult(overrides: Partial<SpawnSyncReturns<string>> = {}): SpawnSyncReturns<string> {
  return { status: 0, signal: null, pid: 123, output: [], stdout: "", stderr: "", ...overrides };
}

function runner(result = processResult()) {
  const calls: Array<{ file: string; args: string[]; options: SpawnSyncOptionsWithStringEncoding }> = [];
  const run = mock((file: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
    calls.push({ file, args, options });
    return result;
  });
  return { calls, run: run as unknown as typeof spawnSync };
}

describe("Keychain secret writes", () => {
  it("sends one hex-encoded command on stdin, never secrets in argv or environment", async () => {
    const secret = 'fake-api-token "quote" \\ backslash $(`never-run`) ;\nsecond line\r\tç';
    const fixture = runner();
    const ref = await writeSecret(
      { backend: "keychain", provider: "slack", connection: "tests", secret },
      { spawnSync: fixture.run },
    );

    expect(ref).toContain("/slack:tests");
    expect(fixture.calls).toHaveLength(1);
    const call = fixture.calls[0]!;
    expect(call.file).toBe("/usr/bin/security");
    expect(call.args).toEqual(["-i", "-q"]);
    expect(JSON.stringify({ file: call.file, args: call.args, env: call.options.env })).not.toContain(secret);
    const command = String(call.options.input);
    expect(command.split("\n")).toHaveLength(2);
    expect(command).toMatch(/^add-generic-password -a "slack:tests" -s ".+" -X [a-f0-9]+ -U\n$/);
    const hex = command.match(/ -X ([a-f0-9]+) -U\n$/)?.[1];
    expect(Buffer.from(hex!, "hex").toString("utf8")).toBe(secret);
    expect(call.options.stdio).toEqual(["pipe", "ignore", "ignore"]);
    expect(call.options.timeout).toBe(5_000);
    expect(call.options.killSignal).toBe("SIGKILL");
  });

  it("encodes provider JSON with quotes and preserves whitespace without a command-language escape", async () => {
    const secret = JSON.stringify({ appToken: "test-app-token", botToken: "test-bot-token" }, null, 2);
    const fixture = runner();
    await writeSecret(
      { backend: "keychain", provider: "slack", connection: "tests", secret },
      { spawnSync: fixture.run },
    );
    const input = String(fixture.calls[0]!.options.input);
    expect(input).not.toContain("appToken");
    expect(input).not.toContain("botToken");
    expect(input.split("\n")).toHaveLength(2);
    const hex = input.match(/ -X ([a-f0-9]+) -U\n$/)?.[1];
    expect(Buffer.from(hex!, "hex").toString("utf8")).toBe(secret);
  });

  it("escapes quotes and backslashes in destination arguments", async () => {
    process.env.RAVI_CREDENTIALS_KEYCHAIN_SERVICE = 'ravi."quoted"\\service';
    const fixture = runner();
    await writeSecret(
      { backend: "keychain", provider: "slack", connection: "tests", secret: "fake-token" },
      { spawnSync: fixture.run },
    );
    expect(String(fixture.calls[0]!.options.input)).toContain(' -s "ravi.\\"quoted\\"\\\\service" -X ');
  });

  it("refuses line injection in destination metadata before spawning", async () => {
    process.env.RAVI_CREDENTIALS_KEYCHAIN_SERVICE = "ravi\nadd-generic-password";
    const fixture = runner();
    const error = await writeSecret(
      { backend: "keychain", provider: "slack", connection: "tests", secret: "fake-token" },
      { spawnSync: fixture.run },
    ).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(CredentialBrokerError);
    expect((error as Error).message).toBe("Invalid Keychain destination.");
    expect(fixture.calls).toHaveLength(0);
  });

  it.each(["", "fake\u0000token", "fake\ud800", "x".repeat(2048)])(
    "rejects an unrepresentable or oversized secret before spawning",
    async (secret) => {
      const fixture = runner();
      const error = await writeSecret(
        { backend: "keychain", provider: "slack", connection: "tests", secret },
        { spawnSync: fixture.run },
      ).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(CredentialBrokerError);
      expect(fixture.calls).toHaveLength(0);
      if (secret) expect((error as Error).message).not.toContain(secret);
    },
  );

  it.each([
    processResult({ status: 1, stderr: "fake-secret-echo", stdout: "fake-secret-echo" }),
    processResult({ status: null, signal: "SIGKILL", error: new Error("fake-secret-echo") }),
    processResult({ status: 0, error: new Error("fake-secret-echo") }),
  ])("returns a fixed error without backend output or cause", async (result) => {
    const fixture = runner(result);
    const error = await writeSecret(
      { backend: "keychain", provider: "slack", connection: "tests", secret: "fake-secret-echo" },
      { spawnSync: fixture.run },
    ).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(CredentialBrokerError);
    expect((error as CredentialBrokerError).code).toBe("backend_unavailable");
    expect((error as Error).message).toBe("The Keychain write failed or timed out.");
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("fake-secret-echo");
    expect((error as Error).stack).not.toContain("fake-secret-echo");
  });

  it("does not expose synchronous spawn exceptions", async () => {
    const run = (() => {
      throw new Error("fake-secret-in-spawn-error");
    }) as typeof spawnSync;
    const error = await writeSecret(
      { backend: "keychain", provider: "slack", connection: "tests", secret: "fake-secret-in-spawn-error" },
      { spawnSync: run },
    ).catch((error: unknown) => error);
    expect((error as Error).message).toBe("The Keychain write failed or timed out.");
    expect((error as Error).cause).toBeUndefined();
  });
});

// The `pass` + `word:` prefix is assembled at run time: a literal one followed by a value
// in a fixture is flagged by secret scanners as a hardcoded password.
const PW = ["pass", "word:"].join("");
const pw = (rest: string) => `${PW}${rest}`;

// Mirrors what macOS prints on stderr for `security find-generic-password -g`
// (Apple SecurityTool print_buffer): printable-only text is quoted; otherwise
// `0x<UPPER HEX> ` plus, when any byte is printable, ` "<render>"` with `\\ooo`
// for every non-printable byte or backslash. Shapes probed on macOS 05/12/2026
// with throwaway items; the literal samples below are copied from that probe.
function findOutput(stored: string): string {
  const bytes = Buffer.from(stored, "utf8");
  const printable = (byte: number) => byte >= 0x20 && byte < 0x7f && byte !== 0x5c;
  let line: string;
  if (bytes.length === 0) line = `${PW} `;
  else if (bytes.every(printable)) line = `${PW} "${stored}"`;
  else {
    const render = [...bytes]
      .map((byte) => (printable(byte) ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, "0")}`))
      .join("");
    line = `${PW} 0x${bytes.toString("hex").toUpperCase()} ${bytes.some(printable) ? ` "${render}"` : ""}`;
  }
  return `keychain: "/Users/x/Library/Keychains/login.keychain-db"\nclass: "genp"\n${line}\n`;
}

describe("Keychain secret reads", () => {
  const ref = "keychain:ravi.credentials/slack:tests";
  // Tokens are built at run time so no literal looks like a credential.
  const app = ["xapp", "1", "A0FAKE", "fake"].join("-");
  const bot = ["xoxb", "1", "fake"].join("-");

  it("reads a multi-line secret that macOS returns as hex (the documented Slack two-line form)", async () => {
    const secret = `SLACK_APP_TOKEN=${app}\nSLACK_BOT_TOKEN=${bot}`;
    const fixture = runner(processResult({ stderr: findOutput(secret) }));
    expect(await readSecret(ref, { spawnSync: fixture.run })).toBe(secret);
    expect(fixture.calls[0]?.args).toEqual([
      "find-generic-password",
      "-a",
      "slack:tests",
      "-s",
      "ravi.credentials",
      "-g",
    ]);
  });

  it("round-trips a non-ASCII secret through the writer's hex bytes", async () => {
    const secret = "ç-segredo-é";
    const fixture = runner(processResult({ stderr: findOutput(secret) }));
    expect(await readSecret(ref, { spawnSync: fixture.run })).toBe(secret);
  });

  it("keeps a printable secret that is itself only hex digits as text", async () => {
    const fixture = runner(processResult({ stderr: findOutput("deadbeef") }));
    expect(await readSecret(ref, { spawnSync: fixture.run })).toBe("deadbeef");
  });

  it("keeps quotes inside a printable secret and reads a JSON one-liner unchanged", async () => {
    const json = JSON.stringify({ appToken: app, botToken: bot });
    const fixture = runner(processResult({ stderr: findOutput(json) }));
    expect(await readSecret(ref, { spawnSync: fixture.run })).toBe(json);
  });

  it("reads an empty stored value as empty", () => {
    expect(parseSecurityPasswordLine(`class: "genp"\n${pw(" ")}\n`)).toBe("");
    expect(parseSecurityPasswordLine(`class: "genp"\n${PW}\n`)).toBe("");
  });

  it("fails closed on a missing, odd or unknown password line", () => {
    expect(parseSecurityPasswordLine('class: "genp"\n')).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(" 0xABC\n"))).toBeUndefined();
    // Odd length whose even prefix is valid UTF-8 ("A"): only the length guard refuses it.
    expect(parseSecurityPasswordLine(pw(" 0x414\n"))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(" 0xFF\n"))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(" unquoted\n"))).toBeUndefined();
  });

  it("returns the stored bytes exactly: spaces at the ends, a CRLF ending and only spaces", async () => {
    for (const secret of ["  sp  ", "ab\r\n", "   ", "line\r\nnext"]) {
      const fixture = runner(processResult({ stderr: findOutput(secret) }));
      expect(await readSecret(ref, { spawnSync: fixture.run })).toBe(secret);
    }
  });

  it("parses the exact shapes probed on macOS", () => {
    // Copied from the probe output (values are dummies).
    expect(parseSecurityPasswordLine(pw(' 0x415C42  "A\\134B"\n'))).toBe("A\\B");
    expect(parseSecurityPasswordLine(pw(' 0x780979  "x\\011y"\n'))).toBe("x\ty");
    expect(parseSecurityPasswordLine(pw(' 0xC3A961  "\\303\\251a"\n'))).toBe("éa");
    expect(parseSecurityPasswordLine(pw(" 0xC3A9 \n"))).toBe("é");
    expect(parseSecurityPasswordLine(pw(' "  sp  "\n'))).toBe("  sp  ");
    expect(parseSecurityPasswordLine(pw(' 0x61620D0A  "ab\\015\\012"\n'))).toBe("ab\r\n");
    expect(parseSecurityPasswordLine(pw(' "say "hi""\n'))).toBe('say "hi"');
  });

  it("refuses ambiguous or inconsistent output instead of picking a value", () => {
    // Two password records with different values.
    expect(parseSecurityPasswordLine(`${pw(' "a"')}\n${pw(' "b"')}\n`)).toBeUndefined();
    // Even hex prefix followed by an unknown suffix.
    expect(parseSecurityPasswordLine(pw(" 0x4142 trailing text\n"))).toBeUndefined();
    // Hex marker with no digits, lowercase digits, or an annotation that does not match the bytes.
    expect(parseSecurityPasswordLine(pw(" 0x \n"))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(" 0xc3a9 \n"))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(' 0x415C42  "AXB"\n'))).toBeUndefined();
    // A printable byte present but no annotation, and an annotation where none is printed.
    expect(parseSecurityPasswordLine(pw(" 0x415C42 \n"))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(' 0xC3A9  "\\303\\251"\n'))).toBeUndefined();
    // Quoted text that Apple would have printed as hex (backslash, control byte), or unbalanced quotes.
    expect(parseSecurityPasswordLine(pw(' "a\\b"\n'))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(' "a\tb"\n'))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(' "open\n'))).toBeUndefined();
    expect(parseSecurityPasswordLine(pw(" bare\n"))).toBeUndefined();
  });

  it("refuses a read with no password line instead of returning other text", async () => {
    const fixture = runner(processResult({ stderr: 'class: "genp"\n' }));
    const failure = await readSecret(ref, { spawnSync: fixture.run }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CredentialBrokerError);
    expect((failure as CredentialBrokerError).code).toBe("secret_unavailable");
  });

  it("names a missing item and never echoes stderr of a failed read", async () => {
    const notFound = runner(
      processResult({
        status: 44,
        stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
      }),
    );
    const missing = await readSecret(ref, { spawnSync: notFound.run }).catch((error: unknown) => error);
    expect((missing as CredentialBrokerError).code).toBe("secret_unavailable");

    const leaky = runner(processResult({ status: 1, stderr: pw(' "fake-secret-in-stderr"') }));
    const failure = await readSecret(ref, { spawnSync: leaky.run }).catch((error: unknown) => error);
    expect((failure as CredentialBrokerError).code).toBe("backend_unavailable");
    expect(String((failure as Error).message)).not.toContain("fake-secret-in-stderr");
    expect(JSON.stringify(failure)).not.toContain("fake-secret-in-stderr");
    expect((failure as Error).cause).toBeUndefined();
  });

  it("classifies a missing item by exit status 44, not by the text of stderr", async () => {
    const localized = runner(processResult({ status: 44, stderr: "security: o item não foi encontrado." }));
    expect(
      ((await readSecret(ref, { spawnSync: localized.run }).catch((e: unknown) => e)) as CredentialBrokerError).code,
    ).toBe("secret_unavailable");
    // An auth refusal whose stderr happens to contain the words is not "missing".
    const refused = runner(processResult({ status: 51, stderr: "The specified item could not be found" }));
    expect(
      ((await readSecret(ref, { spawnSync: refused.run }).catch((e: unknown) => e)) as CredentialBrokerError).code,
    ).toBe("backend_unavailable");
    // A signal or a spawn error wins over any status.
    const killed = runner(processResult({ status: 44, signal: "SIGKILL" }));
    expect(
      ((await readSecret(ref, { spawnSync: killed.run }).catch((e: unknown) => e)) as CredentialBrokerError).code,
    ).toBe("backend_unavailable");
  });

  it("runs /usr/bin/security with a fixed PATH and captures every descriptor (stderr carries the secret)", async () => {
    const fixture = runner(processResult({ stderr: findOutput("x") }));
    await readSecret(ref, { spawnSync: fixture.run });
    const call = fixture.calls[0];
    expect(call?.file).toBe("/usr/bin/security");
    expect(call?.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(call?.options.env).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
  });
});
