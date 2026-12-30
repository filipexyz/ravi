// Narrow eligibility of the first hop (legacy global install -> managed release), decided 22/12:
// the first release migrates ONLY the installation form the lab rehearses and ONLY the legacy
// versions whose pruning/cleanup was read from their source. Everything else is refused BEFORE any
// effect (no staging, fetch, spawn or write), in Portuguese, with what the operator does instead.
//
// Exercised form: Linux x64; a regular user or root (30/12), with HOME the account's own home; the Bun global package
// `~/.bun/install/global/node_modules/ravi.bot`; PM2 with one `ravi` (and at most one
// `ravi-channels`, at most one `ravi-nats`) run by that package; the default state `~/.ravi`, a real
// directory, selected without RAVI_STATE_DIR pointing elsewhere, holding no file of another owner; the
// running daemon's IS_SANDBOX (what lets Claude Code run as root) equal to the one the new daemon gets.
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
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
  /** The account's home from the password database by UID (not $HOME, which Bun's userInfo() can inherit): a `sudo` that keeps another HOME differs. */
  accountHome: string | null;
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
  pathLink: () => {
    resolved: string | null;
    writable: boolean;
    /** The owner of the link's directory, and whether its group or others can write it (null when unreadable). */
    dir?: { uid: number; openToOthers: boolean; path?: string | null } | null;
  } | null;
  /** B15: whether this user's PM2 daemon is alive (read from its pid file; nothing is spawned). */
  pm2Alive: () => boolean;
  /** The first entry under `dir` (itself included) of another owner, unreadable, or (root) writable by others; null when none. */
  foreignOwned: (dir: string, uid: number) => StateEntryProblem | null;
  /** Whether `<state>/.env` sets `name` (the daemon loads it over what it inherited). */
  stateEnvSets: (name: string) => boolean;
  /** The environment the process `pid` was started with (/proc/<pid>/environ); null when unreadable. */
  launchEnv: (pid: number) => Record<string, string> | null;
};

export function hostEligibilityProbe(
  stateDir: string,
  processes: EligibilityProbe["processes"],
  pathLink: EligibilityProbe["pathLink"],
  /** From resolveAccountHome() (the password database by UID), looked up once by the caller. */
  accountHome: string | null,
): EligibilityProbe {
  return {
    pathLink,
    pm2Alive: () => pm2DaemonAlive(process.env.PM2_HOME || join(homedir(), ".pm2")),
    platform: process.platform,
    arch: process.arch,
    uid: process.getuid?.() ?? -1,
    home: homedir(),
    accountHome,
    foreignOwned,
    stateEnvSets: (name) => stateEnvFileSets(stateDir, name),
    launchEnv: (pid) => {
      try {
        const env: Record<string, string> = {};
        for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
          const at = entry.indexOf("=");
          if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
        }
        return env;
      } catch {
        // no-cause: an unreadable environment cannot prove what the new daemon must keep; refused.
        return null;
      }
    },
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

type PathStat = { uid: number; mode: number; isSymbolicLink(): boolean };
type PathReader = {
  lstat: (path: string) => PathStat;
  canonical: (path: string) => string;
  readlink: (path: string) => string;
};
const hostPath: PathReader = {
  lstat: (path) => lstatSync(path),
  canonical: (path) => safeRealpathSync(path),
  readlink: (path) => readlinkSync(path, "utf8"),
};
/** Links followed while expanding one path; past it the path is treated as unreadable (a loop or an abuse). */
const MAX_LINKS = 40;

function prefixes(path: string): string[] {
  const parts = resolve(path).split("/").filter(Boolean);
  return ["/", ...parts.map((_, i) => `/${parts.slice(0, i + 1).join("/")}`)];
}

/**
 * Every entry the kernel walks to reach `path`, expanded one component at a time the way it does: each link is
 * visited (its own entry, in the directory that holds it) and its target, relative or absolute, is walked in turn,
 * so a directory reached only between two links is visited too. Returns the visits and the final real directory.
 * `..` steps back from the real directory reached so far, never lexically over a link. Throws when an entry cannot
 * be read or more than MAX_LINKS links are followed.
 */
function expandedWalk(path: string, fs: PathReader): { visits: { path: string; info: PathStat }[]; real: string } {
  const visits = [{ path: "/", info: fs.lstat("/") }];
  let current = "/";
  let pending = (path.startsWith("/") ? path : `${process.cwd()}/${path}`).split("/").filter(Boolean);
  let links = 0;
  while (pending.length) {
    const name = pending.shift()!;
    if (name === ".") continue;
    if (name === "..") {
      current = current === "/" ? "/" : current.slice(0, current.lastIndexOf("/")) || "/";
      continue;
    }
    const entry = current === "/" ? `/${name}` : `${current}/${name}`;
    const info = fs.lstat(entry);
    visits.push({ path: entry, info });
    if (!info.isSymbolicLink()) {
      current = entry;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error(`more than ${MAX_LINKS} links on the way to ${path}`);
    const target = fs.readlink(entry);
    if (target.startsWith("/")) current = "/";
    pending = [...target.split("/").filter(Boolean), ...pending];
  }
  return { visits, real: current };
}

/**
 * Reads only: whether every entry on the way to the PATH link's directory can be swapped by another account. The
 * path is judged twice: expanded link by link as the kernel walks it (every link and every directory between two
 * links included) and as resolved. Every entry, link or not, must be root's (a link is judged by its own owner and by
 * the directory that holds it, which is visited before it). The final directory must be closed to the group and
 * others; any other directory may be group- or world-writable only with the sticky bit, since there others cannot
 * rename or replace root's entries, and the entry that follows is itself required to be root's. Answers the owner
 * found, whether something is open, and the first entry that failed (null when none). Anything unreadable answers null.
 */
export function linkDirectoryGuard(
  dir: string,
  fs: PathReader = hostPath,
): { uid: number; openToOthers: boolean; path: string | null } | null {
  try {
    let uid = 0;
    let openToOthers = false;
    let failed: string | null = null;
    const expanded = expandedWalk(dir, fs);
    const resolvedWalk = prefixes(fs.canonical(dir)).map((path) => ({ path, info: fs.lstat(path) }));
    const final = new Set([expanded.real, resolvedWalk[resolvedWalk.length - 1]!.path]);
    for (const { path, info } of [...expanded.visits, ...resolvedWalk]) {
      let bad = false;
      if (info.uid !== 0) {
        if (uid === 0) uid = info.uid;
        bad = true;
      }
      if (!info.isSymbolicLink() && info.mode & 0o022 && (final.has(path) || !(info.mode & 0o1000))) {
        openToOthers = true;
        bad = true;
      }
      if (bad && failed === null) failed = path;
    }
    return { uid, openToOthers, path: failed };
  } catch {
    // no-cause: an unreadable path is refused for root by the eligibility itself.
    return null;
  }
}

/**
 * A path as it may be shown in a refusal. File names in the state or on the PATH can be chosen by another account, so
 * control characters (C0, DEL, C1) and the Unicode line and paragraph separators are written as escapes: a name can
 * neither move the cursor nor fake a line of the refusal in the operator's terminal.
 */
export function printablePath(path: string): string {
  return path.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => {
    const code = c.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

export type StateEntryProblem = { path: string; reason: "owner" | "writable" | "unreadable" };

type TreeReader = {
  lstat: (path: string) => { uid: number; mode: number; isDirectory(): boolean; isSymbolicLink(): boolean };
  readdir: (path: string) => string[];
};
const hostTree: TreeReader = { lstat: (path) => lstatSync(path), readdir: (path) => readdirSync(path) };

/**
 * Reads only: lstat of every entry of `dir` (itself included, no link followed), stopping at the first one another
 * account owns, one that cannot be read or listed, or, for root, one that is not a link and that the group or others
 * can write (another local user could swap what the hop copies or restores there).
 */
export function foreignOwned(dir: string, uid: number, fs: TreeReader = hostTree): StateEntryProblem | null {
  const pending = [dir];
  while (pending.length) {
    const path = pending.pop()!;
    let info: ReturnType<TreeReader["lstat"]>;
    try {
      info = fs.lstat(path);
    } catch {
      // no-cause: an entry that vanished or cannot be read is reported as not provably this account's.
      return { path, reason: "unreadable" };
    }
    if (info.uid !== uid) return { path, reason: "owner" };
    if (uid === 0 && !info.isSymbolicLink() && info.mode & 0o022) return { path, reason: "writable" };
    if (!info.isDirectory()) continue;
    try {
      for (const name of fs.readdir(path)) pending.push(join(path, name));
    } catch {
      // no-cause: a directory this account cannot list is not provably its own.
      return { path, reason: "unreadable" };
    }
  }
  return null;
}

/** Whether `<state>/.env` sets `name`: a `name=` line, not commented (the daemon loads the file over what it inherited). */
export function stateEnvFileSets(stateDir: string, name: string): boolean {
  try {
    const text = readFileSync(join(stateDir, ".env"), "utf8");
    return text.split("\n").some((line) => {
      const trimmed = line.trim();
      return (
        !trimmed.startsWith("#") && trimmed.includes("=") && trimmed.slice(0, trimmed.indexOf("=")).trim() === name
      );
    });
  } catch {
    // no-cause: no .env (or an unreadable one) sets nothing; the shell's value is then compared.
    return false;
  }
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
  // Root is accepted (30/12) as its own account: HOME must be root's home, never another user's kept by `sudo`.
  if (p.accountHome === null || resolve(p.home) !== resolve(p.accountHome))
    return no(
      `o HOME (${p.home}) não é a pasta do usuário que está rodando (${p.accountHome ?? "sem entrada no sistema"})`,
      p.uid === 0
        ? 'entre como root com "sudo -i" (ou rode com o usuário dono do Ravi) e rode de novo'
        : `rode com HOME=${p.accountHome ?? "a pasta do usuário"}, ou ${CALL}`,
    );
  const defaultState = join(p.home, ".ravi");
  const selected = p.env.RAVI_STATE_DIR;
  if ((selected && resolve(selected) !== defaultState) || resolve(p.stateDir) !== defaultState)
    return no(`o estado não é o padrão ${defaultState} (RAVI_STATE_DIR aponta para outro lugar)`);
  if (!p.isRealDirectory(defaultState)) return no(`${defaultState} não é um diretório real (é um link ou não existe)`);
  // No mixed owners: everything the new release reads and writes in the state stays this account's.
  const foreign = p.foreignOwned(defaultState, p.uid);
  if (foreign) {
    const shown = printablePath(foreign.path);
    return no(
      foreign.reason === "owner"
        ? `${shown} não pertence ao usuário que está migrando (uid ${p.uid})`
        : foreign.reason === "writable"
          ? `${shown} pode ser alterado por outros usuários (escrita para o grupo ou para todos)`
          : `não consegui ler ${shown}`,
      foreign.reason === "writable"
        ? `tire a escrita do grupo e de outros (chmod go-w) em ${shown} e rode de novo, ou ${CALL}`
        : `deixe tudo em ${defaultState} com o mesmo dono do Ravi e rode de novo, ou ${CALL}`,
    );
  }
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
  // IS_SANDBOX is what lets Claude Code run as root. The new daemon gets it from the state's .env when the file
  // sets it, else from this shell (launchEnv in lifecycle.ts); it must equal what the running daemon started with.
  const started = p.launchEnv(daemon.pid);
  if (!started) return no("não consegui ler o ambiente do processo ravi no ar", CALL);
  if (!p.stateEnvSets("IS_SANDBOX") && (p.env.IS_SANDBOX ?? null) !== (started.IS_SANDBOX ?? null))
    return no(
      started.IS_SANDBOX === undefined
        ? "o Ravi no ar não tem IS_SANDBOX, e este terminal tem"
        : `o Ravi no ar roda com IS_SANDBOX=${started.IS_SANDBOX}, e este terminal ${p.env.IS_SANDBOX === undefined ? "não tem" : `tem IS_SANDBOX=${p.env.IS_SANDBOX}`}`,
      started.IS_SANDBOX === undefined
        ? "rode a migração sem IS_SANDBOX no ambiente"
        : `rode a migração com IS_SANDBOX=${started.IS_SANDBOX} no ambiente, para o Ravi novo herdar`,
    );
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
  // As root, the hop rewrites this link: its directory must be root's and closed to others, or another user could
  // swap the command root runs.
  if (p.uid === 0 && (!link.dir || link.dir.uid !== 0 || link.dir.openToOthers))
    return no(
      `o caminho até a pasta do comando "ravi" no PATH não é só do root (outro dono, escrita para o grupo ou para todos, ou não consegui lê-lo)${link.dir?.path ? `; reprovado: ${printablePath(link.dir.path)}` : ""}`,
      `deixe cada pasta e cada link no caminho até a pasta do comando com dono root e sem escrita para o grupo e outros (só uma pasta intermediária com sticky pode ter), e rode de novo, ou ${CALL}`,
    );
  return null;
}
