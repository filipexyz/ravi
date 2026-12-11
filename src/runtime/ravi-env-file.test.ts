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
import { pm2LaunchEnv, pm2ReadEnv } from "./managed-env-values.js";
import { markRaviEnvFileSourced } from "./ravi-env-file-origin.js";
import { applyRaviEnvFile } from "../cli/env-file.js";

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

  it("keeps every value the managed file holds out of what PM2 sees, through set, change and unset", () => {
    // Synthetic value assembled at run time; never a real credential.
    const token = ["sk-ant-oat01", "synthetic", String(process.pid)].join("-");
    setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token);
    // The comparison is by value against the file, so a copy with no in-memory record (an inheriting process) counts.
    const inherited = { ...process.env };
    for (const env of [process.env, inherited]) {
      expect(pm2LaunchEnv(env).CLAUDE_CODE_OAUTH_TOKEN).toBe("");
      expect(pm2ReadEnv(env)).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(JSON.stringify(pm2ReadEnv(env))).not.toContain(token);
      expect(pm2ReadEnv(env)).toHaveProperty("PATH", process.env.PATH);
    }

    unsetRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN");
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(JSON.stringify(pm2ReadEnv(process.env))).not.toContain(token);
    // After unset the file no longer names it, but `set` recorded the name: a retained copy is still blanked.
    expect(pm2LaunchEnv({ ...inherited }).CLAUDE_CODE_OAUTH_TOKEN).toBe("");
    expect(pm2ReadEnv({ ...inherited })).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");

    // By name, whatever the value: the daemon and the runner reload the file with override anyway.
    setRaviEnvKey("CODEX_HOME", "/tmp/from-file");
    process.env.CODEX_HOME = "/tmp/from-caller";
    expect(pm2ReadEnv(process.env)).not.toHaveProperty("CODEX_HOME");
    expect(pm2LaunchEnv(process.env).CODEX_HOME).toBe("");
  });

  it("keeps a key out of PM2 after another process rotates or removes it, through the loader's recorded names", () => {
    // Synthetic values; never real credentials.
    const old = ["FAKE_old", String(process.pid)].join("-");
    const path = getRaviEnvFilePath();
    writeFileSync(path, `RAVI_TEST_ROTATED=${old}\nRAVI_TEST_REMOVED=${old}-r\n`, { mode: 0o600 });
    for (const override of [false, true]) {
      // This process (daemon or CLI) loads the file and keeps the copies.
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, RAVI_STATE_DIR: process.env.RAVI_STATE_DIR };
      applyRaviEnvFile(env, path, override);
      expect(env.RAVI_ENV_FILE_KEYS).toBe(JSON.stringify(["RAVI_TEST_REMOVED", "RAVI_TEST_ROTATED"]));
      expect(env.RAVI_ENV_FILE_KEYS).not.toContain(old);
      // Another process rotates one key and removes the other while this one is still alive.
      writeFileSync(path, "RAVI_TEST_ROTATED=FAKE_new\n", { mode: 0o600 });
      // A child (the update supervisor, a reparented worker) inherits the plain copy.
      for (const candidate of [env, JSON.parse(JSON.stringify(env)) as NodeJS.ProcessEnv]) {
        const launch = pm2LaunchEnv(candidate);
        expect(launch.RAVI_TEST_ROTATED).toBe("");
        expect(launch.RAVI_TEST_REMOVED).toBe("");
        const read = pm2ReadEnv(candidate);
        expect(read).not.toHaveProperty("RAVI_TEST_ROTATED");
        expect(read).not.toHaveProperty("RAVI_TEST_REMOVED");
        expect(JSON.stringify([launch, read])).not.toContain(old);
      }
      writeFileSync(path, `RAVI_TEST_ROTATED=${old}\nRAVI_TEST_REMOVED=${old}-r\n`, { mode: 0o600 });
    }
  });

  it("keeps any key name out of PM2 after the file drops or rotates it: export, hyphen, dot, case, space", () => {
    // Synthetic values; never real credentials. Names the dotenv habit and hand edits produce.
    const old = ["FAKE_odd", String(process.pid)].join("-");
    const names = ["export TOKEN", "MY-TOKEN", "my.token", "My.Token", "MY TOKEN"];
    const path = getRaviEnvFilePath();
    const original = names.map((name, index) => `${name}=${old}-${index}`).join("\n");
    for (const override of [false, true]) {
      writeFileSync(path, `${original}\n`, { mode: 0o600 });
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, RAVI_STATE_DIR: process.env.RAVI_STATE_DIR };
      applyRaviEnvFile(env, path, override);
      const recorded: string[] = JSON.parse(env.RAVI_ENV_FILE_KEYS ?? "[]");
      // Exactly as loaded, and without `export `.
      expect(recorded).toEqual(expect.arrayContaining([...names, "TOKEN"]));
      expect(env.RAVI_ENV_FILE_KEYS).not.toContain(old);
      // Another process drops all of them but one, which it rotates.
      writeFileSync(path, "my.token=FAKE_rotated\n", { mode: 0o600 });
      for (const candidate of [env, JSON.parse(JSON.stringify(env)) as NodeJS.ProcessEnv]) {
        const launch = pm2LaunchEnv(candidate);
        const read = pm2ReadEnv(candidate);
        for (const name of names) {
          expect(launch[name]).toBe("");
          expect(read).not.toHaveProperty(name);
        }
        expect(JSON.stringify([launch, read])).not.toContain(old);
      }
    }
  });

  it("never lets the file replace the recorded names, even with override", () => {
    const path = getRaviEnvFilePath();
    writeFileSync(path, 'RAVI_ENV_FILE_KEYS=["X"]\nexport RAVI_ENV_FILE_KEYS=[]\nRAVI_TEST_NEW=FAKE_new\n', {
      mode: 0o600,
    });
    for (const override of [false, true]) {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        RAVI_STATE_DIR: process.env.RAVI_STATE_DIR,
        RAVI_ENV_FILE_KEYS: JSON.stringify(["RAVI_TEST_PRIOR"]),
      };
      applyRaviEnvFile(env, path, override);
      expect(JSON.parse(env.RAVI_ENV_FILE_KEYS ?? "[]")).toEqual(["RAVI_TEST_NEW", "RAVI_TEST_PRIOR"]);
    }
  });

  it("keeps a repeated key out of PM2, whichever occurrence the loader kept", () => {
    // Synthetic values; never real credentials. An operator rotating by hand appends the new line and keeps the old.
    const first = ["FAKE_first", String(process.pid)].join("-");
    const second = ["FAKE_second", String(process.pid)].join("-");
    const path = getRaviEnvFilePath();
    writeFileSync(path, `RAVI_TEST_REPEATED=${first}\nRAVI_TEST_REPEATED=${second}\n`, { mode: 0o600 });

    // The ordinary CLI (`ravi daemon restart`, `ravi update`) loads without override and keeps the FIRST occurrence;
    // a runner loads with override and keeps the LAST. Both must be filtered.
    for (const [override, kept] of [
      [false, first],
      [true, second],
    ] as const) {
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, RAVI_STATE_DIR: process.env.RAVI_STATE_DIR };
      applyRaviEnvFile(env, path, override);
      expect(env.RAVI_TEST_REPEATED).toBe(kept);
      // A plain copy as well: an inheriting process carries the value with no in-memory record.
      for (const candidate of [env, { ...env }]) {
        expect(pm2LaunchEnv(candidate).RAVI_TEST_REPEATED).toBe("");
        expect(pm2ReadEnv(candidate)).not.toHaveProperty("RAVI_TEST_REPEATED");
        const serialized = JSON.stringify([pm2LaunchEnv(candidate), pm2ReadEnv(candidate)]);
        expect(serialized).not.toContain(first);
        expect(serialized).not.toContain(second);
      }
    }

    // A key the file never names passes.
    const own = {
      PATH: process.env.PATH,
      RAVI_STATE_DIR: process.env.RAVI_STATE_DIR,
      RAVI_TEST_UNRELATED: "from-shell",
    };
    expect(pm2LaunchEnv(own).RAVI_TEST_UNRELATED).toBe("from-shell");
    expect(pm2ReadEnv(own).RAVI_TEST_UNRELATED).toBe("from-shell");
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
