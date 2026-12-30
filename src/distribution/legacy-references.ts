// V2 of the security review (22/12): after the hop, anything that still calls the legacy package by
// its ABSOLUTE path (".../node_modules/ravi.bot/...") starts the old Ravi on B's state, and the old
// daemon opens and WRITES every store. No mark the legacy release already honors can stop it without
// a new class of change (see design/first-migration-legacy.md), so the hop looks for those callers
// first and asks for them to be fixed. Read-only; nothing is changed.
//
// Where it looks (N10, N14), everything readable WITHOUT privileges: the user's crontab, /etc/crontab,
// /etc/cron.d/*, systemd units (and their drop-ins) in every system unit directory (/etc, /run,
// /usr/local/lib, /usr/lib, /lib) and the user's own, PM2's saved and live lists (other than Ravi's own
// ravi/ravi-channels), PM2 ecosystem files and the user's shell startup files. A link is followed (B1).
// What needs root (root's or other users' crontabs and units, system files this user cannot read) is
// not seen: the operator is told to check it.
//
// N9: a matching line can carry secrets (`KEY=value ... ravi.bot/bin/ravi --token x`). NOTHING of the
// line is ever printed, logged or returned except where it is (`source:line`) and the deep path
// itself, cut right after `ravi.bot/` plus at most the next path segments, never an argument.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pm2ReadEnv } from "../pm2-env-allowlist.js";
import { safeRealpathSync } from "../fs/safe-realpath.js";

/**
 * `where`: "<source>:<line number>"; `path`: only the deep path, masked (N9). `unreadableSystem`: a system file
 * (/etc) this user cannot read: like what needs root, it is not checked and the operator is told to check it
 * (it does not refuse). An unreadable source of THIS user's (crontab, own units, shell files, PM2) refuses.
 */
export type LegacyReference = { where: string; path: string; unreadableSystem?: true };

/**
 * N14 (3rd security re-read): every system unit directory, not only /etc. Their unreadable files, like every
 * system file, are a warning to the operator; a source of THIS user's that cannot be read refuses.
 */
export const SYSTEM_UNIT_DIRS = Object.freeze([
  "/etc/systemd/system",
  "/run/systemd/system",
  "/usr/local/lib/systemd/system",
  "/usr/lib/systemd/system",
  "/lib/systemd/system",
]);
/**
 * B16 (Codex, 4th re-read): a source's class comes from the ROOT it was reached from, never from its path's
 * prefix: a home under /usr (e.g. /usr/local/home/ana) is the user's. Only the enumerated system roots warn.
 */
type Origin = "user" | "system";

const MAX_SOURCE_BYTES = 4 * 1024 ** 2;

/**
 * A source's text; null when there is nothing a caller could run (no file, a directory, a dangling link, a unit
 * masked by a link to /dev/null); false when it exists but cannot be read whole (B16). B1 (3rd security re-read):
 * a LINK is followed (dotfiles managers, `systemctl --user link`): its target is scanned with the same size cap,
 * and a target this user cannot read is reported as unreadable, never skipped as clean.
 */
export function readSource(path: string): string | null | false {
  let info;
  try {
    info = lstatSync(path);
  } catch (cause) {
    // no-cause: a missing file has nothing to report; any other failure is an incomplete scan.
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? null : false;
  }
  if (info.isSymbolicLink()) {
    try {
      info = statSync(path);
    } catch (cause) {
      // no-cause: a dangling link runs nothing (the shell or systemd cannot read it either); any other failure
      // (a target this user cannot reach) is an incomplete scan.
      return (cause as NodeJS.ErrnoException).code === "ENOENT" ? null : false;
    }
    if (info.isCharacterDevice()) {
      try {
        if (safeRealpathSync(path) === "/dev/null") return null;
      } catch {
        // no-cause: a target that cannot be resolved is an incomplete scan.
        return false;
      }
    }
  }
  if (info.isDirectory()) return null;
  if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return false;
  try {
    return readFileSync(path, "utf8");
  } catch {
    // no-cause: an existing file that cannot be read makes the scan incomplete, which refuses.
    return false;
  }
}

export type ReferenceProbe = {
  home: string;
  /** B16: the PM2 root the hop itself uses (PM2_HOME, else ~/.pm2). */
  pm2Home: string;
  /** B16: the text; null when the user has no crontab; false when it could not be read whole (timeout, limit, error). */
  crontab: () => string | null | false;
  /** The file's text; null when it does not exist; false when it exists but cannot be read whole (B16). */
  read: (path: string) => string | null | false;
  /** B16: the names; [] when the directory does not exist; false when it exists but cannot be listed. */
  list: (dir: string) => string[] | false;
  /** B16: PM2's LIVE list (apps that are not saved yet are callers too); null when it cannot be read. */
  jlist: () => Array<Record<string, unknown>> | null;
  /** N14: a directory's real path, so a directory reached twice (/lib -> usr/lib) is scanned once. */
  realDir?: (dir: string) => string;
};

export function hostReferenceProbe(home: string): ReferenceProbe {
  return {
    home,
    pm2Home: process.env.PM2_HOME || join(home, ".pm2"),
    jlist: () => {
      const result = spawnSync("pm2", ["jlist"], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 32 * 1024 ** 2,
        env: pm2ReadEnv(process.env),
      });
      if (result.status !== 0) return null;
      try {
        const list = JSON.parse(result.stdout) as unknown;
        return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : null;
      } catch {
        // no-cause: an unreadable live list is reported as an incomplete scan by the caller.
        return null;
      }
    },
    crontab: () => {
      const result = spawnSync("crontab", ["-l"], {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: MAX_SOURCE_BYTES,
        env: process.env, // resolve `crontab` through the PATH of this process now, not one cached at start
      });
      if (result.error) return false; // timeout, output over the limit, no crontab command: not verified
      if (result.status === 0) return result.stdout;
      // `crontab -l` without a crontab: exit 1 and "no crontab for <user>". Any other failure is not "none".
      return result.status === 1 && /no crontab for/i.test(result.stderr ?? "") ? null : false;
    },
    read: readSource,
    realDir: (dir) => {
      try {
        return safeRealpathSync(dir);
      } catch {
        // no-cause: a directory that cannot be resolved is compared as written.
        return dir;
      }
    },
    list: (dir) => {
      try {
        return readdirSync(dir);
      } catch (cause) {
        // no-cause: a missing directory has nothing to report; one that exists but cannot be listed was not verified.
        const code = (cause as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? [] : false;
      }
    },
  };
}

const DEEP = /node_modules\/ravi\.bot\//;
// The deep path only: up to `ravi.bot/` and the path segments right after it (bin/ravi, dist/bundle/…),
// never what follows a space, `=`, `:` or a quote.
const DEEP_PATH = /node_modules\/ravi\.bot\/[A-Za-z0-9._/-]{0,60}/;

/** What may be shown of a matching line: the deep path alone, truncated (N9). */
export function maskedReference(line: string): string {
  const found = DEEP_PATH.exec(line)?.[0] ?? "node_modules/ravi.bot/";
  return `…/${found}`.slice(0, 100);
}

export function legacyPathReferences(p: ReferenceProbe): LegacyReference[] {
  const found: LegacyReference[] = [];
  const scan = (source: string, text: string | null | false, origin: Origin) => {
    // B16: a source that exists but cannot be read whole is reported, never treated as clean. A system file
    // (/etc) unreadable to this user is in the "needs root" class: reported to the operator, not a refusal.
    if (text === false) {
      found.push({
        where: source,
        path: "(não consegui ler este arquivo inteiro)",
        ...(origin === "system" ? { unreadableSystem: true as const } : {}),
      });
      return;
    }
    if (!text) return;
    text.split("\n").forEach((line, index) => {
      if (DEEP.test(line) && !line.trimStart().startsWith("#"))
        found.push({ where: `${source}:${index + 1}`, path: maskedReference(line) });
    });
  };
  const files = (dir: string, match: RegExp, origin: Origin) => {
    const names = p.list(dir);
    if (names === false) {
      // B16: a directory that could not be listed is reported (a user's refuses; a system one warns).
      scan(dir, false, origin);
      return [];
    }
    return names.filter((name) => match.test(name)).map((name) => join(dir, name));
  };
  scan("crontab", p.crontab(), "user");
  scan("/etc/crontab", p.read("/etc/crontab"), "system");
  for (const file of files("/etc/cron.d", /^[^.]/, "system")) scan(file, p.read(file), "system");
  // Each unit directory once by its real path; a directory that is ALSO the user's counts as the user's.
  const userUnits = join(p.home, ".config/systemd/user");
  const real = (dir: string) => (p.realDir ? p.realDir(dir) : dir);
  const seenDirs = new Set<string>([real(userUnits)]);
  const unitRoots: Array<[string, Origin]> = [];
  for (const dir of SYSTEM_UNIT_DIRS) {
    if (seenDirs.has(real(dir))) continue;
    seenDirs.add(real(dir));
    unitRoots.push([dir, "system"]);
  }
  unitRoots.push([userUnits, "user"]);
  for (const [units, origin] of unitRoots) {
    for (const file of files(units, /\.(service|timer|socket|path)$/, origin)) scan(file, p.read(file), origin);
    // Drop-ins: <unit>.d/*.conf
    for (const dir of files(units, /\.(service|timer|socket|path)\.d$/, origin))
      for (const file of files(dir, /\.conf$/, origin)) scan(file, p.read(file), origin);
  }
  for (const name of ["ecosystem.config.js", "ecosystem.config.cjs", "ecosystem.config.json", "ecosystem.json"])
    scan(join(p.home, name), p.read(join(p.home, name)), "user");
  for (const name of [".bashrc", ".zshrc", ".profile", ".bash_profile", ".bash_aliases", ".zprofile"])
    scan(join(p.home, name), p.read(join(p.home, name)), "user");
  // PM2: the saved list in the hop's own PM2 root, and the live list. What an app runs is its program, its
  // arguments, its working directory AND its interpreter arguments (`node_args`, e.g. `sh -c "<command>"`).
  const apps = (source: string, entries: Array<Record<string, unknown>>) => {
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || entry.name === "ravi" || entry.name === "ravi-channels") continue;
      const env = (entry.pm2_env && typeof entry.pm2_env === "object" ? entry.pm2_env : entry) as Record<
        string,
        unknown
      >;
      const text = JSON.stringify([env.pm_exec_path, env.args, env.pm_cwd, env.node_args]);
      // The app is named by its PM2 id, never by its (operator-chosen) name or arguments.
      if (DEEP.test(text))
        found.push({
          where: `${source}:app id ${String(entry.pm_id ?? env.pm_id ?? "?")}`,
          path: maskedReference(text),
        });
    }
  };
  const dumpPath = join(p.pm2Home, "dump.pm2");
  const dump = p.read(dumpPath);
  if (dump === false) found.push({ where: dumpPath, path: "(não consegui ler este arquivo inteiro)" });
  else if (dump) {
    try {
      const entries = JSON.parse(dump) as unknown;
      if (!Array.isArray(entries)) throw new Error("not a list");
      apps("PM2 dump", entries as Array<Record<string, unknown>>);
    } catch {
      // no-cause: a saved list that does not parse makes the scan incomplete, which refuses.
      found.push({ where: dumpPath, path: "(não consegui ler este arquivo inteiro)" });
    }
  }
  const live = p.jlist();
  if (live === null) found.push({ where: "pm2 jlist", path: "(não consegui ler a lista do PM2)" });
  else apps("PM2 live", live);
  return found;
}

/** What the operator must check alone: system files this user cannot read (null when none). */
export function legacyReferencesWarning(found: LegacyReference[]): string | null {
  const unchecked = found.filter((ref) => ref.unreadableSystem);
  if (!unchecked.length) return null;
  return [
    "ravi: não consegui ler estes arquivos do sistema (precisam de root), então não sei se chamam o Ravi antigo pelo " +
      "caminho do pacote. Confira por conta própria antes de usar o Ravi novo:",
    ...unchecked.map((ref) => `  ${ref.where}`),
  ].join("\n");
}

/** The refusal the operator reads, or null when nothing calls the legacy package by its path. */
export function legacyReferencesRefusal(all: LegacyReference[]): string | null {
  const found = all.filter((ref) => !ref.unreadableSystem);
  if (!found.length) return null;
  // N13 (Codex, 4th re-read): a call found and a source of the user's that could not be verified are different
  // situations, told apart.
  const unread = found.filter((ref) => ref.path.startsWith("(não consegui ler"));
  const calls = found.filter((ref) => !ref.path.startsWith("(não consegui ler"));
  const lines: string[] = [];
  if (calls.length)
    lines.push(
      "ravi: encontrei chamadas ao Ravi antigo pelo caminho do pacote (node_modules/ravi.bot/...). Depois da migração " +
        "elas subiriam o Ravi antigo sobre os dados novos, e ele escreveria nos bancos. Nada foi mudado.",
      ...calls.map((ref) => `  ${ref.where}: ${ref.path}`),
      'Troque cada uma por "ravi" (o comando do PATH).',
    );
  if (unread.length)
    lines.push(
      "ravi: não consegui verificar por inteiro estas fontes suas (podem chamar o Ravi antigo pelo caminho do " +
        "pacote). Nada foi mudado.",
      ...unread.map((ref) => `  ${ref.where}`),
      "Deixe cada uma legível por inteiro (permissão, tamanho, `crontab -l` que responda) ou corrija-a.",
    );
  lines.push(
    "Depois rode a migração de novo. Confira também por conta própria o que esta varredura não lê: o crontab de " +
      "outros usuários e as unidades systemd deles (e, se você não é root, o crontab do root).",
  );
  return lines.join("\n");
}
