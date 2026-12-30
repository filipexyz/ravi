// IS_SANDBOX across the first hop and its return (30/12). The first hop checks that the shell running it has the
// IS_SANDBOX the running legacy daemon started with (first-hop-eligibility.ts), because that is what a daemon the hop
// starts inherits; Claude Code needs it to run as root. A return run later, by another process (`--recover --execute`
// after a cut or a reboot), starts the legacy daemon again from THAT shell's environment. So the value the hop ran
// with is recorded here, bound to the hop's target release, and the recovery checks its own shell against it before
// any effect. When the state's .env sets IS_SANDBOX, every daemon reads it from there and the shell does not matter.
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { distributionRoot, flush } from "./releases.js";

export type HopSandboxRecord = { schema: 1; to: string; isSandbox: string | null };

const recordPath = (state: string) => join(distributionRoot(state), "legacy-sandbox.json");

/** Written by the bootstrap before it starts the hop, for that hop's target release. Replaces an earlier attempt's. */
export function recordHopSandbox(state: string, to: string, env: NodeJS.ProcessEnv): void {
  const file = recordPath(state);
  const record: HopSandboxRecord = { schema: 1, to, isSandbox: env.IS_SANDBOX ?? null };
  writeFileSync(`${file}.tmp`, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "w" });
  flush(`${file}.tmp`);
  renameSync(`${file}.tmp`, file);
  flush(dirname(file));
}

/** Null when absent; "unreadable" when present but not a record this account wrote. */
export function readHopSandbox(state: string): HopSandboxRecord | null | "unreadable" {
  const file = recordPath(state);
  if (!existsSync(file)) return null;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.nlink !== 1 || info.size > 4096)
      return "unreadable";
    const record = JSON.parse(readFileSync(file, "utf8")) as HopSandboxRecord;
    if (
      record.schema !== 1 ||
      typeof record.to !== "string" ||
      (record.isSandbox !== null && typeof record.isSandbox !== "string")
    )
      return "unreadable";
    return record;
  } catch {
    // no-cause: a record that cannot be parsed cannot confirm the value; the recovery refuses and says so.
    return "unreadable";
  }
}

export type RecoverySandboxProbe = {
  uid: number;
  /** The interrupted hop's target release (the journal's pair.to). */
  to: string;
  record: HopSandboxRecord | null | "unreadable";
  /** Whether `<state>/.env` sets IS_SANDBOX (the daemon loads it over what it inherited). */
  stateEnvSets: boolean;
  env: NodeJS.ProcessEnv;
};

/** Null when the recovery may go on; otherwise the refusal the operator reads. Reads only. */
export function recoverySandboxRefusal(p: RecoverySandboxProbe): string | null {
  const no = (why: string, todo: string) =>
    `ravi: a recuperação não foi feita: ${why}. Nada foi mudado. Próximo passo: ${todo}.`;
  if (p.stateEnvSets) return null;
  const record = p.record;
  if (record === "unreadable" || (record && record.to !== p.to) || (record === null && p.uid === 0))
    return no(
      "não consegui confirmar com que IS_SANDBOX o salto rodou (o registro dele falta, não é desta migração ou não pôde ser lido)",
      "ponha IS_SANDBOX no ~/.ravi/.env com o valor que o Ravi antigo usava (por exemplo IS_SANDBOX=1, se ele rodava como root com ele) e rode a recuperação de novo",
    );
  // Recorded before this version only for a regular account: nothing to compare, as before.
  if (record === null) return null;
  const now = p.env.IS_SANDBOX ?? null;
  if (now === record.isSandbox) return null;
  return no(
    record.isSandbox === null
      ? "o salto rodou sem IS_SANDBOX, e este terminal tem"
      : `o salto rodou com IS_SANDBOX=${record.isSandbox}, e este terminal ${now === null ? "não tem" : `tem IS_SANDBOX=${now}`}`,
    record.isSandbox === null
      ? "rode a recuperação sem IS_SANDBOX no ambiente"
      : `rode a recuperação com IS_SANDBOX=${record.isSandbox} no ambiente, para o Ravi antigo voltar com ele`,
  );
}
