import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFifo, probeInChild } from "../fs/fifo-probe.js";
import {
  SensitiveUploadPathError,
  assertNotSensitiveUploadPath,
  assertUploadablePath,
  sensitiveUploadReason,
} from "./sensitive-upload-path.js";

describe("files Ravi never uploads or sends as media", () => {
  let root: string;
  let home: string;
  let stateDir: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sensitive-upload-"));
    home = join(root, "home");
    stateDir = join(root, "state");
    outside = join(root, "work");
    for (const dir of [home, stateDir, outside]) mkdirSync(dir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function file(path: string, bytes = "x"): string {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  }

  const options = () => ({ home, stateDir });

  it("lets an ordinary file through and returns its real path", () => {
    const photo = file(join(outside, "foto.png"));
    expect(sensitiveUploadReason(photo, options())).toBeNull();
    expect(assertUploadablePath(photo, options())).toBe(realpathSync(photo));
  });

  it("refuses the state directory and ~/.ravi", () => {
    expect(sensitiveUploadReason(file(join(stateDir, "device.db")), options())).toBe("ravi_state");
    expect(sensitiveUploadReason(file(join(home, ".ravi", "credentials.json")), options())).toBe("ravi_state");
  });

  it("refuses a credential reached through a relative link inside a directory-symlink of another depth", () => {
    // physical: work/a/b/c/f -> ../../../home/.aws/credentials (up from c: b, a, work... lands on home/.aws)
    const credentials = file(join(home, ".aws", "credentials"), "AWS_SECRET");
    const physicalDir = join(outside, "a", "b", "c");
    mkdirSync(physicalDir, { recursive: true });
    mkdirSync(join(outside, "q1", "q2", "q3", "q4"), { recursive: true });
    symlinkSync(physicalDir, join(outside, "q1", "q2", "q3", "q4", "e"));
    symlinkSync(join("..", "..", "..", "..", "home", ".aws", "credentials"), join(physicalDir, "f"));
    const viaLinks = join(outside, "q1", "q2", "q3", "q4", "e", "f");
    // the OS (and the old realpath) read the link from the REAL directory; so must the guard
    expect(realpathSync(viaLinks)).toBe(realpathSync(credentials));
    expect(sensitiveUploadReason(viaLinks, options())).toBe("credential_directory");
  });

  it("refuses a named pipe, and a link to one, without blocking (real mkfifo, child process with a hard timeout)", () => {
    const pipe = join(outside, "pipe");
    makeFifo(pipe);
    const viaLink = join(outside, "link-to-pipe");
    symlinkSync(pipe, viaLink);
    for (const path of [pipe, viaLink]) {
      const result = probeInChild(
        `import { assertUploadablePath } from "./src/security/sensitive-upload-path.ts";
try { assertUploadablePath(process.env.P!); console.log("UPLOADABLE"); }
catch (e) { console.log((e as { reason?: string }).reason ?? "error"); }`,
        { P: path },
      );
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe("not_regular_file");
    }
  }, 20_000);

  it("refuses a credential reached by a different spelling of its name on a case-insensitive volume", () => {
    const credentials = file(join(home, ".aws", "credentials"), "AWS_SECRET");
    const netrc = file(join(home, ".netrc"), "machine x");
    const insensitive = existsSync(join(home, ".AWS", "CREDENTIALS"));
    if (!insensitive) {
      console.warn("case-sensitive volume: the miscased spelling does not exist, nothing to prove here");
      return;
    }
    expect(sensitiveUploadReason(join(home, ".AWS", "Credentials"), options())).toBe("credential_directory");
    expect(sensitiveUploadReason(join(home, ".Aws", "credentials"), options())).toBe("credential_directory");
    expect(sensitiveUploadReason(join(home, ".NETRC"), options())).toBe("credential_file");
    expect(credentials).toBeTruthy();
    expect(netrc).toBeTruthy();
  });

  it("refuses every credentials directory under home", () => {
    for (const dir of [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gcloud", ".config/gh"]) {
      expect(sensitiveUploadReason(file(join(home, dir, "anything.txt")), options())).toBe("credential_directory");
    }
  });

  it("refuses credentials files under home", () => {
    for (const name of [".netrc", ".npmrc", ".pgpass", ".git-credentials"]) {
      expect(sensitiveUploadReason(file(join(home, name)), options())).toBe("credential_file");
    }
  });

  it("refuses secrets by name anywhere, but not env templates", () => {
    for (const name of [
      ".env",
      ".env.local",
      ".env.production",
      "id_rsa",
      "id_ed25519",
      "server.pem",
      "tls.key",
      "cert.p12",
      "a.pfx",
      "store.jks",
      "x.keystore",
    ]) {
      expect(sensitiveUploadReason(file(join(outside, name)), options())).toBe("secret_file_name");
    }
    for (const name of [".env.example", ".env.sample", ".env.template", "id_rsa.pub", "keynote.md"]) {
      expect(sensitiveUploadReason(file(join(outside, name)), options())).toBeNull();
    }
  });

  it("refuses a symlink with an innocent name that resolves into a protected place", () => {
    const key = file(join(home, ".ssh", "id_ed25519"));
    const link = join(outside, "photo.png");
    symlinkSync(key, link);
    expect(sensitiveUploadReason(link, options())).toBe("credential_directory");
    const dirLink = join(outside, "dir");
    symlinkSync(join(home, ".aws"), dirLink);
    file(join(home, ".aws", "credentials"));
    expect(sensitiveUploadReason(join(dirLink, "credentials"), options())).toBe("credential_directory");
  });

  it("refuses a hard link, which realpath cannot tell from its protected original", () => {
    const secret = file(join(home, ".ssh", "config"));
    const link = join(outside, "innocent.txt");
    linkSync(secret, link);
    expect(sensitiveUploadReason(link, options())).toBe("hard_link");
    expect(() => assertUploadablePath(link, options())).toThrow(SensitiveUploadPathError);
  });

  it("names a protected path as protected even when it does not exist", () => {
    expect(sensitiveUploadReason(join(home, ".ssh", "id_ed25519"), options())).toBe("credential_directory");
    expect(sensitiveUploadReason(join(outside, ".env"), options())).toBe("secret_file_name");
  });

  it("the lenient check refuses only protected files, leaving a missing one to the caller's read", () => {
    expect(() => assertNotSensitiveUploadPath(join(outside, "virtual.png"), options())).not.toThrow();
    expect(() => assertNotSensitiveUploadPath(file(join(outside, "ok.png")), options())).not.toThrow();
    expect(() => assertNotSensitiveUploadPath(file(join(home, ".aws", "credentials")), options())).toThrow(
      SensitiveUploadPathError,
    );
    const original = file(join(outside, "a.txt"));
    linkSync(original, join(outside, "b.txt"));
    expect(() => assertNotSensitiveUploadPath(join(outside, "b.txt"), options())).toThrow(SensitiveUploadPathError);
  });

  it("says a missing file is missing, with a fixed refusal for the rest", () => {
    expect(sensitiveUploadReason(join(outside, "nope.png"), options())).toBe("not_found");
    try {
      assertUploadablePath(file(join(outside, ".env")), options());
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(SensitiveUploadPathError);
      expect((error as SensitiveUploadPathError).reason).toBe("secret_file_name");
      expect((error as Error).message).not.toContain(outside);
    }
  });
});
