import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distributionRoot } from "./releases.js";
import {
  readHopSandbox,
  recordHopSandbox,
  recoverySandboxRefusal,
  type RecoverySandboxProbe,
} from "./legacy-sandbox.js";

const TO = "a".repeat(64);
const head = "ravi: a recuperação não foi feita: ";
const unconfirmed = `${head}não consegui confirmar com que IS_SANDBOX o salto rodou (o registro dele falta, não é desta migração ou não pôde ser lido). Nada foi mudado. Próximo passo: ponha IS_SANDBOX no ~/.ravi/.env com o valor que o Ravi antigo usava (por exemplo IS_SANDBOX=1, se ele rodava como root com ele) e rode a recuperação de novo.`;

const probe = (change: Partial<RecoverySandboxProbe> = {}): RecoverySandboxProbe => ({
  uid: 0,
  to: TO,
  record: { schema: 1, to: TO, isSandbox: "1" },
  stateEnvSets: false,
  env: { IS_SANDBOX: "1" },
  ...change,
});

describe("B1 (30/12): the return checks IS_SANDBOX against the value the hop ran with", () => {
  test("root, the shell has the hop's IS_SANDBOX: the recovery goes on", () => {
    expect(recoverySandboxRefusal(probe())).toBeNull();
  });

  test("the hop ran with IS_SANDBOX=1 and this shell has none or another value: refused, with the value to set", () => {
    expect(recoverySandboxRefusal(probe({ env: {} }))).toBe(
      `${head}o salto rodou com IS_SANDBOX=1, e este terminal não tem. Nada foi mudado. Próximo passo: rode a recuperação com IS_SANDBOX=1 no ambiente, para o Ravi antigo voltar com ele.`,
    );
    expect(recoverySandboxRefusal(probe({ env: { IS_SANDBOX: "0" } }))).toBe(
      `${head}o salto rodou com IS_SANDBOX=1, e este terminal tem IS_SANDBOX=0. Nada foi mudado. Próximo passo: rode a recuperação com IS_SANDBOX=1 no ambiente, para o Ravi antigo voltar com ele.`,
    );
  });

  test("the hop ran without IS_SANDBOX: absent on both sides goes on, a shell that has it is refused", () => {
    const record = { schema: 1 as const, to: TO, isSandbox: null };
    expect(recoverySandboxRefusal(probe({ record, env: {} }))).toBeNull();
    expect(recoverySandboxRefusal(probe({ record, env: { IS_SANDBOX: "1" } }))).toBe(
      `${head}o salto rodou sem IS_SANDBOX, e este terminal tem. Nada foi mudado. Próximo passo: rode a recuperação sem IS_SANDBOX no ambiente.`,
    );
  });

  test("when the state's .env sets IS_SANDBOX the shell does not matter, even without a record", () => {
    expect(recoverySandboxRefusal(probe({ stateEnvSets: true, env: {} }))).toBeNull();
    expect(recoverySandboxRefusal(probe({ stateEnvSets: true, record: null, env: {} }))).toBeNull();
    expect(recoverySandboxRefusal(probe({ stateEnvSets: true, record: "unreadable", env: {} }))).toBeNull();
  });

  test("a record that cannot confirm (unreadable, another hop's, or missing as root) refuses before any effect", () => {
    expect(recoverySandboxRefusal(probe({ record: "unreadable" }))).toBe(unconfirmed);
    expect(recoverySandboxRefusal(probe({ record: { schema: 1, to: "b".repeat(64), isSandbox: "1" } }))).toBe(
      unconfirmed,
    );
    expect(recoverySandboxRefusal(probe({ record: null }))).toBe(unconfirmed);
  });

  test("a regular account with no record (a hop from before this version) goes on as before", () => {
    expect(recoverySandboxRefusal(probe({ uid: 1000, record: null, env: {} }))).toBeNull();
    expect(recoverySandboxRefusal(probe({ uid: 1000, record: "unreadable" }))).toBe(unconfirmed);
  });
});

describe("the hop's IS_SANDBOX record on disk", () => {
  const state = () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-sandbox-"));
    mkdirSync(distributionRoot(dir), { recursive: true, mode: 0o700 });
    return dir;
  };

  test("recorded before the hop, read back bound to the target, replaced by a later attempt", () => {
    const dir = state();
    try {
      expect(readHopSandbox(dir)).toBeNull();
      recordHopSandbox(dir, TO, { IS_SANDBOX: "1" });
      expect(readHopSandbox(dir)).toEqual({ schema: 1, to: TO, isSandbox: "1" });
      recordHopSandbox(dir, "c".repeat(64), {});
      expect(readHopSandbox(dir)).toEqual({ schema: 1, to: "c".repeat(64), isSandbox: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a record open to others or not a valid record is unreadable", () => {
    const dir = state();
    const file = join(distributionRoot(dir), "legacy-sandbox.json");
    try {
      recordHopSandbox(dir, TO, { IS_SANDBOX: "1" });
      chmodSync(file, 0o644);
      expect(readHopSandbox(dir)).toBe("unreadable");
      writeFileSync(file, "{not json", { mode: 0o600 });
      chmodSync(file, 0o600);
      expect(readHopSandbox(dir)).toBe("unreadable");
      writeFileSync(file, JSON.stringify({ schema: 1, to: TO, isSandbox: 1 }));
      expect(readHopSandbox(dir)).toBe("unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
