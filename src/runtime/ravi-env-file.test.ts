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
  ENV_FILE_BUSY_MESSAGE,
} from "./ravi-env-file.js";
import { markRaviEnvFileSourced } from "./ravi-env-file-origin.js";
import { resetDaemonProcessForTests } from "../daemon-profile/process-role.js";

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
    resetDaemonProcessForTests(false);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("needs no daemon reload when the write runs inside the daemon on its own environment", () => {
    const token = "sk-ant-oat01-in-daemon-secret";
    resetDaemonProcessForTests(true);
    // A gateway call: the daemon's process.env is the env just written, so the next session start reads it.
    const inDaemon = setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token);
    expect(inDaemon.daemonReloadRequired).toBe(false);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);

    // Inside the daemon but on another env object, the daemon's environment did not change.
    const other: NodeJS.ProcessEnv = { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR };
    expect(setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token, other).daemonReloadRequired).toBe(true);

    // Outside the daemon (the operator's CLI runs in its own process) only the file changed.
    resetDaemonProcessForTests(false);
    expect(setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token).daemonReloadRequired).toBe(true);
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

    it("explains in Portuguese when removing the lock is safe, prints no command and removes nothing", () => {
      const value = secret();
      const temporary = `${getRaviEnvFilePath()}.${randomUUID()}.tmp`;
      plant(lockPath(), "");
      plant(temporary, `CLAUDE_CODE_OAUTH_TOKEN=${value}\n`);
      const before = readFileSync(getRaviEnvFilePath(), "utf8");

      const error = busy();

      expect(error.code).toBe("ENV_FILE_BUSY");
      // A fixed text: no path, no value from the environment.
      expect(error.message).toBe(ENV_FILE_BUSY_MESSAGE);
      expect(error.message).not.toContain(dirname(getRaviEnvFilePath()));
      expect(error.message.startsWith("O arquivo .env.lock na pasta de estado do Ravi")).toBe(true);
      expect(error.message).toContain("espere ele terminar e tente de novo");
      expect(error.message).toContain("Se nenhum `ravi` estiver rodando (confirme antes, com os escritores parados)");
      expect(error.message).toContain("manutenção manual do operador");
      expect(error.message).toContain(".env.<id>.tmp (modo 0600, pode conter segredo)");
      expect(error.message).toContain("O Ravi não apaga nada.");
      expect(error.message).toContain("inspecione antes de qualquer remoção");
      // No executable guidance and no enumeration: the temporary is never named, its contents never read.
      expect(error.message).not.toMatch(/\brm\b/);
      expect(error.message).not.toContain(temporary);
      expect(error.message).not.toContain(value);
      expect(readFileSync(lockPath(), "utf8")).toBe("");
      expect(readFileSync(temporary, "utf8")).toContain(value);
      expect(readFileSync(getRaviEnvFilePath(), "utf8")).toBe(before);
    });

    it("keeps ENV_FILE_BUSY whatever the lock is, without inspecting it", () => {
      const dir = dirname(getRaviEnvFilePath());
      const other = join(dir, "other.txt");
      plant(other, "keep");
      symlinkSync(other, lockPath());

      const error = busy();

      expect(error.code).toBe("ENV_FILE_BUSY");
      expect(error.message).toBe(ENV_FILE_BUSY_MESSAGE);
      expect(lstatSync(lockPath()).isSymbolicLink()).toBe(true);
      expect(readFileSync(other, "utf8")).toBe("keep");
    });
  });
});
