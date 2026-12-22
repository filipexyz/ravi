// Imported FIRST by the bootstrap: before any module reads NATS_URL at load time.
// A recovery talks to the broker of the installation it recovers, so it reads that
// installation's `.env` with the CLI's precedence (a value the caller set is kept).
// Without it the PID-scoped runner probe falls back to the default broker port, which
// may belong to another account on the same host (it did: see design/first-migration-legacy.md).
// Only `--recover` talks to NATS in this process; `--next`/`--stable` hand off to the CLI,
// which loads the same `.env` itself.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { applyRaviEnvFile } from "../src/cli/env-file.js";
import { getRaviStateDir } from "../src/utils/paths.js";
import { normalizeShellBroker, requireStateBroker } from "../src/distribution/broker.js";

export const NATS_REFUSAL =
  "não achei o NATS desta instalação; recusei usar o padrão para não falar com outro Ravi na mesma máquina";

// The broker of this installation, or undefined when the installation is the default one
// (its own default port). A non-default state without NATS_URL never falls back to 4222.
export function recoveryNatsUrl(env: NodeJS.ProcessEnv, state: string, home = homedir()): string | undefined {
  const url = env.NATS_URL?.trim();
  if (url) return url;
  if (resolve(state) === resolve(join(home, ".ravi"))) return undefined;
  throw new Error(`${NATS_REFUSAL} (estado ${state}: defina NATS_URL em ${join(state, ".env")})`);
}

// The broker this recovery talks to: always explicit, never a library default.
export const DEFAULT_INSTALLATION_NATS_URL = "nats://127.0.0.1:4222";
export function recoveryBroker(env: NodeJS.ProcessEnv, state: string, home = homedir()): string {
  return recoveryNatsUrl(env, state, home) ?? DEFAULT_INSTALLATION_NATS_URL;
}

if (["--recover", "--next", "--stable"].includes(process.argv[2] ?? "")) {
  const state = getRaviStateDir();
  // B9: a shell value of only spaces is no value; any other is trimmed before anything compares it.
  normalizeShellBroker(process.env);
  const shell = process.env.NATS_URL;
  try {
    // B9/N17: the same local preflight at both entries, before any effect.
    requireStateBroker(state, shell);
    applyRaviEnvFile(process.env, join(state, ".env"), false);
    // ...and the URL that will actually be used is the installation's.
    requireStateBroker(state, process.env.NATS_URL);
    if (getRaviStateDir() !== state) throw new Error(`o .env de ${state} aponta para outro diretório de estado; recusei`);
    recoveryNatsUrl(process.env, state);
  } catch (error) {
    // Before any module that could open a connection is evaluated.
    const message = (error as Error).message;
    // B24: the sources that differ are named; no URL value is printed (it can carry credentials).
    console.error(
      /NATS_URL of this shell/.test(message)
        ? `ravi: o NATS_URL desta shell é diferente do NATS_URL de ${join(state, ".env")} (valores não mostrados). ` +
            "Nada foi mudado. Remova o NATS_URL da shell (unset NATS_URL) ou use o mesmo, e rode de novo."
        : `ravi bootstrap: ${message}`,
    );
    process.exit(1);
  }
}
