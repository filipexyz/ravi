import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  addRaviEnvKey,
  RAVI_ENV_ALLOWLIST,
  RaviEnvFileError,
  getRaviEnvFilePath,
  getRaviEnvKey,
  setRaviEnvKey,
  unsetRaviEnvKey,
} from "./ravi-env-file.js";
import { markRaviEnvFileSourced } from "./ravi-env-file-origin.js";

describe("ravi-env-file", () => {
  let previous: Record<string, string | undefined> = {};

  beforeEach(async () => {
    await createIsolatedRaviState("ravi-env-file-");
    previous = {
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      CODEX_HOME: process.env.CODEX_HOME,
    };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CODEX_HOME;
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("writes allowlisted keys atomically with mode 0600 and redacts secrets on get", () => {
    const token = "sk-ant-oat01-super-secret-token";
    const mutation = setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token);
    expect(mutation.action).toBe("set");
    expect(mutation.present).toBe(true);
    expect(mutation.redacted).toBe(true);
    expect(mutation.value).toBe("[REDACTED]");
    expect(mutation.daemonReloadRequired).toBe(true);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);

    const path = getRaviEnvFilePath();
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${token}`);

    const got = getRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN");
    expect(got.value).toBe("[REDACTED]");
    expect(JSON.stringify(got)).not.toContain(token);
  });

  it("reports process-only secrets without treating unset as a file change", () => {
    const inherited = "sk-ant-api03-fake-not-a-real-key";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = inherited;
    const got = getRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN");
    expect(got.present).toBe(false);
    expect(got.processPresent).toBe(true);
    expect(got.origin).toBe("process");
    expect(got.value).toBeNull();
    expect(JSON.stringify(got)).not.toContain(inherited);

    const unset = unsetRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN");
    expect(unset.present).toBe(false);
    expect(unset.processPresent).toBe(true);
    expect(unset.origin).toBe("process");
    expect(unset.daemonReloadRequired).toBe(false);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(inherited);
    const path = getRaviEnvFilePath();
    if (existsSync(path)) {
      expect(readFileSync(path, "utf8")).not.toContain("CLAUDE_CODE_OAUTH_TOKEN=");
    }
  });

  it("reports origin=file for values the loader or set copied from the env file", () => {
    const set = setRaviEnvKey("CODEX_HOME", "/tmp/codex-a");
    expect(set.processPresent).toBe(false);
    expect(set.origin).toBe("file");

    // Simulate a fresh CLI/daemon process: src/cli/env.ts copied the file value.
    delete process.env.CODEX_HOME;
    process.env.CODEX_HOME = "/tmp/codex-a";
    markRaviEnvFileSourced(process.env, "CODEX_HOME", "/tmp/codex-a", getRaviEnvFilePath());
    const got = getRaviEnvKey("CODEX_HOME");
    expect(got.origin).toBe("file");

    const unset = unsetRaviEnvKey("CODEX_HOME");
    expect(unset.origin).toBe("absent");
    expect(process.env.CODEX_HOME).toBeUndefined();
  });

  it("reports a retained startup copy as process-present after the file drops the key", () => {
    setRaviEnvKey("CODEX_HOME", "/tmp/codex-a");
    // Another CLI process removes the key; this process still holds its copy.
    writeFileSync(getRaviEnvFilePath(), "", { mode: 0o600 });
    const got = getRaviEnvKey("CODEX_HOME");
    expect(got.present).toBe(false);
    expect(got.processPresent).toBe(true);
    expect(got.origin).toBe("process");
  });

  it("keeps an inherited value that differs from the file and reports file+process", () => {
    setRaviEnvKey("CODEX_HOME", "/tmp/codex-file");
    process.env.CODEX_HOME = "/tmp/codex-pm2";
    expect(getRaviEnvKey("CODEX_HOME").origin).toBe("file+process");

    const unset = unsetRaviEnvKey("CODEX_HOME");
    expect(unset.present).toBe(false);
    expect(unset.origin).toBe("process");
    expect(process.env.CODEX_HOME).toBe("/tmp/codex-pm2");
  });

  it("rejects an API key written into the OAuth env key", () => {
    const secret = "sk-ant-api03-fake-not-a-real-key";
    expect(() => setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", secret)).toThrow(RaviEnvFileError);
    try {
      setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", secret);
    } catch (err) {
      expect(err).toBeInstanceOf(RaviEnvFileError);
      expect((err as RaviEnvFileError).code).toBe("SECRET_SHAPE_MISMATCH");
      expect((err as Error).message).not.toContain(secret);
    }
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("returns non-secret allowlisted values and fails closed on unknown keys", () => {
    setRaviEnvKey("CODEX_HOME", "/tmp/ravi-codex");
    expect(getRaviEnvKey("CODEX_HOME").value).toBe("/tmp/ravi-codex");

    expect(() => setRaviEnvKey("OPENAI_API_KEY", "sk-secret")).toThrow(RaviEnvFileError);
    try {
      setRaviEnvKey("OPENAI_API_KEY", "sk-secret");
    } catch (err) {
      expect(err).toBeInstanceOf(RaviEnvFileError);
      expect((err as RaviEnvFileError).code).toBe("ENV_KEY_NOT_ALLOWED");
      expect((err as Error).message).toContain(RAVI_ENV_ALLOWLIST[0]);
      expect((err as Error).message).not.toContain("sk-secret");
    }
  });

  it("rejects newlines and unsets keys without leaking values", () => {
    expect(() => setRaviEnvKey("CODEX_HOME", "one\ntwo")).toThrow(/newlines/);
    setRaviEnvKey("CODEX_HOME", "/tmp/a");
    const unset = unsetRaviEnvKey("CODEX_HOME");
    expect(unset.present).toBe(false);
    expect(process.env.CODEX_HOME).toBeUndefined();
    expect(readFileSync(getRaviEnvFilePath(), "utf8")).not.toContain("CODEX_HOME=");
  });

  it("rejects an inherited empty target in add-only without creating an env file", () => {
    const env = { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR, CODEX_HOME: "" };
    expect(() => addRaviEnvKey("CODEX_HOME", "/tmp/new", env)).toThrow("ENV_KEY_EXISTS");
    expect(existsSync(getRaviEnvFilePath(env))).toBe(false);
    expect(env.CODEX_HOME).toBe("");
  });

  it("preserves comments and other assignments when updating one key", () => {
    setRaviEnvKey("CODEX_HOME", "/tmp/a");
    const path = getRaviEnvFilePath();
    chmodSync(path, 0o600);
    const existing = `# keep me\nCODEX_HOME=/tmp/a\nGROK_HOME=/tmp/g\n`;
    writeFileSync(path, existing, { mode: 0o600 });
    setRaviEnvKey("CODEX_HOME", "/tmp/b");
    const next = readFileSync(path, "utf8");
    expect(next).toContain("# keep me");
    expect(next).toContain("CODEX_HOME=/tmp/b");
    expect(next).toContain("GROK_HOME=/tmp/g");
  });

  describe("a held or orphaned lock", () => {
    // Synthetic value assembled at run time; never a real credential.
    const secret = () => ["sk-ant-oat01", randomUUID().replaceAll("-", "")].join("-");
    const lockPath = () => `${getRaviEnvFilePath()}.lock`;
    const plant = (path: string, text: string) => writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    const busy = (): RaviEnvFileError => {
      try {
        setRaviEnvKey("CODEX_HOME", "/tmp/after");
      } catch (error) {
        if (error instanceof RaviEnvFileError) return error;
        throw error;
      }
      throw new Error("expected ENV_FILE_BUSY");
    };

    beforeEach(() => {
      setRaviEnvKey("CODEX_HOME", "/tmp/before");
    });

    it("says in Portuguese how to clear an interrupted write, with the exact rm of the lock and its 0600 temporary", () => {
      const value = secret();
      const temporary = `${getRaviEnvFilePath()}.${randomUUID()}.tmp`;
      plant(lockPath(), "");
      plant(temporary, `CLAUDE_CODE_OAUTH_TOKEN=${value}\n`);
      const before = readFileSync(getRaviEnvFilePath(), "utf8");

      const error = busy();

      expect(error.code).toBe("ENV_FILE_BUSY");
      expect(error.message).toContain("O .env do Ravi está travado");
      expect(error.message).toContain("espere ele terminar e tente de novo");
      expect(error.message).toContain("interrompida");
      expect(error.message).toContain("0600");
      expect(error.message).toContain("segredos");
      expect(error.message).toContain("confirme que nenhum `ravi` está rodando");
      expect(error.message.endsWith(`apague: rm '${lockPath()}' '${temporary}'`)).toBe(true);
      expect(error.message).not.toContain(value);
      // Nothing is removed on the operator's behalf.
      expect(readFileSync(lockPath(), "utf8")).toBe("");
      expect(readFileSync(temporary, "utf8")).toContain(value);
      expect(readFileSync(getRaviEnvFilePath(), "utf8")).toBe(before);

      // The command is exact: running it clears the leftovers and the next write goes through.
      const command = error.message.slice(error.message.indexOf("apague: ") + "apague: ".length);
      expect(spawnSync("sh", ["-c", command]).status).toBe(0);
      expect(existsSync(lockPath())).toBe(false);
      expect(existsSync(temporary)).toBe(false);
      setRaviEnvKey("CODEX_HOME", "/tmp/after");
      expect(getRaviEnvKey("CODEX_HOME").value).toBe("/tmp/after");
    });

    it("names only the lock when no temporary was left, and never another file", () => {
      const dir = dirname(getRaviEnvFilePath());
      const other = join(dir, "other.txt");
      plant(other, "keep");
      const symlink = `${getRaviEnvFilePath()}.${randomUUID()}.tmp`;
      symlinkSync(other, symlink);
      plant(`${getRaviEnvFilePath()}.backup.tmp`, "keep");
      plant(lockPath(), "");

      const error = busy();

      expect(error.message.endsWith(`apague: rm '${lockPath()}'`)).toBe(true);
      expect(error.message).not.toContain("temporário");
      expect(error.message).not.toContain(symlink);
      expect(error.message).not.toContain(".backup.tmp");
      expect(lstatSync(symlink).isSymbolicLink()).toBe(true);
    });
  });
});
