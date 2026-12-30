// Narrow eligibility of the first hop (legacy global install -> managed release), decided 22/12:
// the first release migrates ONLY the installation form the lab rehearses and ONLY the legacy
// versions whose pruning/cleanup was read from their source. Everything else is refused BEFORE any
// effect (no staging, fetch, spawn or write), in Portuguese, with what the operator does instead.
//
// Exercised form: Linux x64; a regular user; the Bun global package
// `~/.bun/install/global/node_modules/ravi.bot`; PM2 with one `ravi` (and at most one
// `ravi-channels`, at most one `ravi-nats`) run by that package; the default state `~/.ravi`, a real
// directory, selected without RAVI_STATE_DIR pointing elsewhere.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { safeRealpathSync } from "../fs/safe-realpath.js";

import { belowLegacyRange, ELIGIBLE_LEGACY_VERSIONS, LEGACY_RANGE } from "./legacy-cleanup.js";

/** Legacy versions whose cleanup rules were read: the generated inventory (src/distribution/legacy-cleanup.ts). */
export { ELIGIBLE_LEGACY_VERSIONS };

export type EligibilityProbe = {
  platform: string;
  arch: string;
  uid: number;
  home: string;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  /** PM2's list, read only (name, exec path). Null when PM2 cannot be read. */
  processes: () => Array<{
    name: string;
    execPath?: string | null;
    args?: string[];
    status?: string;
    pid?: number;
  }> | null;
  /** realpath (for comparing where the PATH link resolves). */
  resolveReal: (path: string) => string;
  readVersion: (packageRoot: string) => string | null;
  isRealDirectory: (path: string) => boolean;
  /**
   * B5: the `ravi` this user's PATH finds: where it resolves (null when it is not a symlink into a global
   * `ravi.bot` package: a regular wrapper, another program, nothing) and whether its directory is writable.
   */
  pathLink: () => { resolved: string | null; writable: boolean } | null;
  /** B15: whether this user's PM2 daemon is alive (read from its pid file; nothing is spawned). */
  pm2Alive: () => boolean;
};

export function hostEligibilityProbe(
  stateDir: string,
  processes: EligibilityProbe["processes"],
  pathLink: EligibilityProbe["pathLink"],
): EligibilityProbe {
  return {
    pathLink,
    pm2Alive: () => pm2DaemonAlive(process.env.PM2_HOME || join(homedir(), ".pm2")),
    platform: process.platform,
    arch: process.arch,
    uid: process.getuid?.() ?? -1,
    home: homedir(),
    env: process.env,
    stateDir,
    processes,
    resolveReal: (path) => {
      try {
        return safeRealpathSync(path);
      } catch {
        // no-cause: an unresolvable path is compared as written, and so never matches a resolved link.
        return path;
      }
    },
    readVersion: (root) => {
      try {
        return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? null;
      } catch {
        // no-cause: an unreadable package is not an eligible one.
        return null;
      }
    },
    isRealDirectory: (path) => {
      try {
        return lstatSync(path).isDirectory() && safeRealpathSync(path) === path;
      } catch {
        // no-cause: a missing or unreadable state is not the exercised form.
        return false;
      }
    },
  };
}

type Pm2DaemonProbe = {
  readPidFile: (path: string) => string;
  alive: (pid: number) => boolean;
  /** The process's command line (NUL-separated, as in /proc/<pid>/cmdline); null when it cannot be read. */
  cmdline: (pid: number) => string | null;
};

const hostPm2DaemonProbe: Pm2DaemonProbe = {
  readPidFile: (path) => readFileSync(path, "utf8"),
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      // no-cause: a signal probe that fails means no such process of this user.
      return false;
    }
  },
  cmdline: (pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      // no-cause: an unreadable command line cannot prove a PM2 daemon.
      return null;
    }
  },
};

/**
 * B15/N13: this user's PM2 daemon is alive. Read from its pid file, and the pid must be PM2's own daemon for THIS
 * PM2 root (its title is "PM2 vX: God Daemon (<PM2_HOME>)"): a stale pid file whose pid was reused by another
 * process is not a PM2, and `pm2 jlist` would start a new daemon. Nothing is spawned here.
 */
export function pm2DaemonAlive(pm2Home: string, probe: Pm2DaemonProbe = hostPm2DaemonProbe): boolean {
  let pid: number;
  try {
    pid = Number(probe.readPidFile(join(pm2Home, "pm2.pid")).trim());
  } catch {
    // no-cause: no pid file: no PM2 to read, so nothing to migrate.
    return false;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || !probe.alive(pid)) return false;
  const title = probe.cmdline(pid)?.split("\0")[0] ?? "";
  return /^PM2 v[^:]*: God Daemon \(/.test(title) && title.endsWith(`(${pm2Home})`);
}

const CALL = "chame o suporte do Ravi antes de migrar";

/** Null when eligible; otherwise the refusal the operator reads. Reads only. */
export function firstHopRefusal(p: EligibilityProbe): string | null {
  const no = (why: string, todo = CALL) =>
    `ravi: esta instalação não pode migrar por aqui: ${why}. Nada foi mudado. Próximo passo: ${todo}.`;
  if (p.platform !== "linux" || p.arch !== "x64")
    return no(`a migração automática só cobre Linux x64 (este é ${p.platform} ${p.arch})`);
  if (p.uid === 0) return no("ela roda como root; migre com o usuário que roda o Ravi");
  const defaultState = join(p.home, ".ravi");
  const selected = p.env.RAVI_STATE_DIR;
  if ((selected && resolve(selected) !== defaultState) || resolve(p.stateDir) !== defaultState)
    return no(`o estado não é o padrão ${defaultState} (RAVI_STATE_DIR aponta para outro lugar)`);
  if (!p.isRealDirectory(defaultState)) return no(`${defaultState} não é um diretório real (é um link ou não existe)`);
  // B15: PM2 is read (one `pm2 jlist`) only when its daemon is alive; without it there is no Ravi to migrate.
  if (!p.pm2Alive()) return no("o PM2 deste usuário não está no ar, então não há um Ravi rodando para migrar");
  const list = p.processes();
  if (!list) return no("não consegui ler o PM2 deste usuário");
  const count = (name: string) => list.filter((entry) => entry.name === name).length;
  if (count("ravi") !== 1 || count("ravi-channels") > 1 || count("ravi-nats") > 1)
    return no("o PM2 não tem exatamente um processo ravi (ou tem nomes repetidos)");
  const root = join(p.home, ".bun/install/global/node_modules/ravi.bot");
  const bundle = join(root, "dist/bundle/index.js");
  const daemon = list.find((entry) => entry.name === "ravi")!;
  // B15: the daemon must be RUNNING (online, with a pid), not a stopped registration.
  if (daemon.status !== "online" || !daemon.pid || daemon.pid <= 0)
    return no(
      "o processo ravi do PM2 não está no ar (está parado ou sem pid); suba o Ravi e rode de novo",
      "rode: ravi daemon start",
    );
  if (daemon.execPath !== bundle)
    return no(`o Ravi no ar não é o pacote global do Bun em ${root} (npm, systemd ou daemon manual não são cobertos)`);
  const runner = list.find((entry) => entry.name === "ravi-channels");
  if (runner && runner.args?.[0] !== bundle) return no("o ravi-channels no ar não é do mesmo pacote global");
  const version = p.readVersion(root);
  if (version && belowLegacyRange(version))
    return no(
      `a versão instalada (${version}) é anterior a ${LEGACY_RANGE.from}, a primeira que o salto sabe ler`,
      `atualize antes pelo "ravi update" da instalação atual para ${LEGACY_RANGE.from}, ou ${CALL}`,
    );
  if (!version || !ELIGIBLE_LEGACY_VERSIONS.includes(version))
    return no(
      `a versão instalada (${version ?? "desconhecida"}) não está entre as provadas (${LEGACY_RANGE.from} a ${LEGACY_RANGE.to}, as versões cujas tags o inventário leu)`,
      CALL,
    );
  // B5: the user's `ravi` must be a link into THIS package, in a directory the hop can rewrite. A regular
  // wrapper (or no link) is never moved silently: refused, with what to do.
  const link = p.pathLink();
  if (!link || link.resolved === null)
    return no(
      'o comando "ravi" do PATH não é um link para o pacote global (é um wrapper próprio, outro programa ou nenhum)',
      `faça o "ravi" do PATH ser um link para ${join(root, "bin/ravi")} e rode de novo, ou ${CALL}`,
    );
  if (link.resolved !== p.resolveReal(join(root, "bin/ravi")))
    return no('o comando "ravi" do PATH aponta para outra instalação', CALL);
  if (!link.writable) return no('não tenho permissão para trocar o link do "ravi" no PATH', CALL);
  return null;
}
