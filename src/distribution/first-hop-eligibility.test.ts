import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ELIGIBLE_LEGACY_VERSIONS,
  firstHopRefusal,
  foreignOwned,
  hostEligibilityProbe,
  linkDirectoryGuard,
  pm2DaemonAlive,
  type EligibilityProbe,
} from "./first-hop-eligibility.js";

const home = "/home/u";
const bundle = `${home}/.bun/install/global/node_modules/ravi.bot/dist/bundle/index.js`;

function probe(change: Partial<EligibilityProbe> = {}): EligibilityProbe {
  return {
    platform: "linux",
    arch: "x64",
    uid: 1000,
    home,
    accountHome: home,
    env: {},
    stateDir: `${home}/.ravi`,
    processes: () => [
      { name: "ravi-nats", execPath: `${home}/.ravi/bin/nats-server`, status: "online", pid: 9 },
      { name: "ravi", execPath: bundle, args: ["daemon", "run"], status: "online", pid: 10 },
      {
        name: "ravi-channels",
        execPath: "/opt/bun/bin/bun",
        args: [bundle, "channels", "run"],
        status: "online",
        pid: 11,
      },
    ],
    readVersion: () => ELIGIBLE_LEGACY_VERSIONS[0],
    isRealDirectory: () => true,
    resolveReal: (path) => path,
    pathLink: () => ({ resolved: `${home}/.bun/install/global/node_modules/ravi.bot/bin/ravi`, writable: true }),
    pm2Alive: () => true,
    foreignOwned: () => null,
    stateEnvSets: () => false,
    launchEnv: () => ({}),
    ...change,
  };
}

describe("first-hop eligibility (narrow, decided 22/12)", () => {
  test("the exercised form is eligible", () => {
    expect(firstHopRefusal(probe())).toBeNull();
  });

  test("every other form is refused in Portuguese, with what to do", () => {
    const cases: Array<[Partial<EligibilityProbe>, string]> = [
      [{ platform: "darwin", arch: "arm64" }, "só cobre Linux x64"],
      [{ arch: "arm64" }, "só cobre Linux x64"],
      [{ uid: 0, accountHome: "/root" }, "não é a pasta do usuário que está rodando"],
      [
        { foreignOwned: () => ({ path: `${home}/.ravi/ravi.db`, reason: "owner" }) },
        "não pertence ao usuário que está migrando",
      ],
      [{ foreignOwned: () => ({ path: `${home}/.ravi/jobs`, reason: "unreadable" }) }, "não consegui ler"],
      [{ launchEnv: () => null }, "não consegui ler o ambiente do processo ravi"],
      [{ env: { RAVI_STATE_DIR: "/srv/other" } }, "não é o padrão"],
      [{ stateDir: "/srv/other" }, "não é o padrão"],
      [{ isRealDirectory: () => false }, "não é um diretório real"],
      [{ processes: () => null }, "não consegui ler o PM2"],
      [{ processes: () => [] }, "exatamente um processo ravi"],
      [
        {
          processes: () => [
            { name: "ravi", execPath: bundle },
            { name: "ravi", execPath: bundle },
          ],
        },
        "exatamente um processo ravi",
      ],
      [
        {
          processes: () => [
            {
              name: "ravi",
              execPath: "/usr/lib/node_modules/ravi.bot/dist/bundle/index.js",
              status: "online",
              pid: 10,
            },
          ],
        },
        "pacote global do Bun",
      ],
      [
        {
          processes: () => [
            { name: "ravi", execPath: bundle, status: "online", pid: 10 },
            { name: "ravi-channels", args: ["/elsewhere/index.js", "channels", "run"] },
          ],
        },
        "mesmo pacote global",
      ],
      [{ readVersion: () => "3.261213.14" }, "não está entre as provadas"],
      [{ readVersion: () => "3.261113.2" }, "é anterior a 3.261116.4"],
      [{ readVersion: () => "3.261116.3" }, "é anterior a 3.261116.4"],
      [{ readVersion: () => null }, "desconhecida"],
      [{ pm2Alive: () => false }, "não está no ar"],
      [{ processes: () => [{ name: "ravi", execPath: bundle, status: "stopped", pid: 0 }] }, "está parado ou sem pid"],
      [{ pathLink: () => ({ resolved: null, writable: false }) }, "não é um link para o pacote global"],
      [{ pathLink: () => null }, "não é um link para o pacote global"],
      [
        { pathLink: () => ({ resolved: "/home/u/proj/node_modules/ravi.bot/bin/ravi", writable: true }) },
        "outra instalação",
      ],
      [
        {
          pathLink: () => ({ resolved: `${home}/.bun/install/global/node_modules/ravi.bot/bin/ravi`, writable: false }),
        },
        "permissão",
      ],
    ];
    for (const [change, reason] of cases) {
      const refusal = firstHopRefusal(probe(change));
      expect(refusal).toContain(reason);
      expect(refusal).toContain("Nada foi mudado");
      expect(refusal).toContain("Próximo passo");
    }
    expect(firstHopRefusal(probe({ readVersion: () => "3.261113.2" }))).toContain('"ravi update"');
  });

  test("3.261213.11, 3.261213.12 and 3.261213.13 are eligible (all inside the range)", () => {
    for (const version of ["3.261213.11", "3.261213.12", "3.261213.13"])
      expect(firstHopRefusal(probe({ readVersion: () => version }))).toBeNull();
  });

  test("B15: PM2 is read at most once, and never for a form refused before it or when PM2 is not alive", () => {
    const counted = (change: Partial<EligibilityProbe>) => {
      let spawns = 0;
      const base = probe(change);
      firstHopRefusal({
        ...base,
        processes: () => {
          spawns += 1;
          return base.processes();
        },
      });
      return spawns;
    };
    for (const change of [
      { platform: "darwin" },
      { arch: "arm64" },
      { uid: 0, accountHome: "/root" },
      { accountHome: "/home/other" },
      { foreignOwned: () => ({ path: `${home}/.ravi/ravi.db`, reason: "owner" as const }) },
      { env: { RAVI_STATE_DIR: "/srv/other" } },
      { isRealDirectory: () => false },
      { pm2Alive: () => false },
    ] as Array<Partial<EligibilityProbe>>)
      expect(counted(change)).toBe(0);
    for (const change of [{}, { readVersion: () => "3.261213.14" }, { pathLink: () => null }] as Array<
      Partial<EligibilityProbe>
    >)
      expect(counted(change)).toBe(1);
  });

  test("macOS is refused before PM2 is even read", () => {
    let read = false;
    firstHopRefusal(
      probe({
        platform: "darwin",
        processes: () => {
          read = true;
          return [];
        },
      }),
    );
    expect(read).toBe(false);
  });
});

describe("N13: PM2 is alive only when the pid in its pid file IS this root's PM2 daemon", () => {
  const pm2Home = "/home/u/.pm2";
  const daemon = (cmdline: string | null, alive = true, pidFile = "4242\n") =>
    pm2DaemonAlive(pm2Home, {
      readPidFile: (path) => {
        expect(path).toBe(`${pm2Home}/pm2.pid`);
        return pidFile;
      },
      alive: () => alive,
      cmdline: () => cmdline,
    });
  test("the God Daemon of this PM2 root is alive", () => {
    expect(daemon(`PM2 v6.0.14: God Daemon (${pm2Home})\0\0\0`)).toBe(true);
  });
  test("a reused pid (another program, another user's root, an unreadable command line) is not a PM2", () => {
    expect(daemon("/usr/bin/python3\0server.py\0")).toBe(false);
    expect(daemon("PM2 v6.0.14: God Daemon (/home/other/.pm2)\0")).toBe(false);
    expect(daemon(`node\0/x/God Daemon (${pm2Home})\0`)).toBe(false);
    expect(daemon(null)).toBe(false);
  });
  test("no process, or no valid pid file, is not alive", () => {
    expect(daemon(`PM2 v6.0.14: God Daemon (${pm2Home})`, false)).toBe(false);
    expect(daemon(`PM2 v6.0.14: God Daemon (${pm2Home})`, true, "abc")).toBe(false);
    expect(
      pm2DaemonAlive(pm2Home, {
        readPidFile: () => {
          throw new Error("ENOENT");
        },
        alive: () => true,
        cmdline: () => "",
      }),
    ).toBe(false);
  });
});

describe("first-hop eligibility: the legacy range (inventory read from the tags)", () => {
  const refusalOf = (version: string | null) => firstHopRefusal(probe({ readVersion: () => version }));

  test("the versions the clients run are eligible", () => {
    for (const version of ["3.261118.11", "3.261119.6", "3.261213.12", "3.261213.13"])
      expect(refusalOf(version)).toBeNull();
  });

  test("both ends of the range are eligible", () => {
    expect(refusalOf("3.261116.4")).toBeNull();
    expect(refusalOf("3.261213.13")).toBeNull();
  });

  test("below the range: refused with the exact text, pointing to 3.261116.4 (the first with the thread fence)", () => {
    for (const v of ["3.261113.2", "3.261113.3", "3.261116.3"])
      expect(refusalOf(v)).toBe(
        `ravi: esta instalação não pode migrar por aqui: a versão instalada (${v}) é anterior a 3.261116.4, a primeira que o salto sabe ler. Nada foi mudado. Próximo passo: atualize antes pelo "ravi update" da instalação atual para 3.261116.4, ou chame o suporte do Ravi antes de migrar.`,
      );
  });

  test("above the range, or a version the inventory did not read: refused with the exact text", () => {
    const text = (v: string) =>
      `ravi: esta instalação não pode migrar por aqui: a versão instalada (${v}) não está entre as provadas (3.261116.4 a 3.261213.13, as versões cujas tags o inventário leu). Nada foi mudado. Próximo passo: chame o suporte do Ravi antes de migrar.`;
    expect(refusalOf("3.261213.14")).toBe(text("3.261213.14"));
    expect(refusalOf("3.261229.1")).toBe(text("3.261229.1"));
    // inside the range by number, but no tag was read for it
    expect(refusalOf("3.261118.999")).toBe(text("3.261118.999"));
  });
});

describe("root (30/12): accepted as its own account, with its home, one owner and the same IS_SANDBOX", () => {
  const rootBundle = "/root/.bun/install/global/node_modules/ravi.bot/dist/bundle/index.js";
  const asRoot = (change: Partial<EligibilityProbe> = {}) =>
    probe({
      uid: 0,
      home: "/root",
      accountHome: "/root",
      stateDir: "/root/.ravi",
      env: { IS_SANDBOX: "1" },
      launchEnv: () => ({ IS_SANDBOX: "1", HOME: "/root" }),
      processes: () => [
        { name: "ravi", execPath: rootBundle, args: ["daemon", "run"], status: "online", pid: 10 },
        {
          name: "ravi-channels",
          execPath: "/root/.bun/bin/bun",
          args: [rootBundle, "channels", "run"],
          status: "online",
          pid: 11,
        },
      ],
      pathLink: () => ({
        resolved: "/root/.bun/install/global/node_modules/ravi.bot/bin/ravi",
        writable: true,
        dir: { uid: 0, openToOthers: false },
      }),
      ...change,
    });
  const head = "ravi: esta instalação não pode migrar por aqui: ";

  test("root in /root, with the running daemon's IS_SANDBOX in this shell, is eligible", () => {
    expect(firstHopRefusal(asRoot())).toBeNull();
  });

  test("root with another user's HOME (a sudo that kept it) is refused before PM2 is read", () => {
    let read = false;
    const refusal = firstHopRefusal(
      asRoot({
        home: "/home/u",
        stateDir: "/home/u/.ravi",
        processes: () => {
          read = true;
          return [];
        },
      }),
    );
    expect(refusal).toBe(
      `${head}o HOME (/home/u) não é a pasta do usuário que está rodando (/root). Nada foi mudado. Próximo passo: entre como root com "sudo -i" (ou rode com o usuário dono do Ravi) e rode de novo.`,
    );
    expect(read).toBe(false);
  });

  test("a file of another owner in /root/.ravi is refused (no mixed owners)", () => {
    expect(
      firstHopRefusal(asRoot({ foreignOwned: () => ({ path: "/root/.ravi/knowledge.db", reason: "owner" }) })),
    ).toBe(
      `${head}/root/.ravi/knowledge.db não pertence ao usuário que está migrando (uid 0). Nada foi mudado. Próximo passo: deixe tudo em /root/.ravi com o mesmo dono do Ravi e rode de novo, ou chame o suporte do Ravi antes de migrar.`,
    );
  });

  test("an entry of root's state the group or others can write is refused (another user could swap it)", () => {
    expect(firstHopRefusal(asRoot({ foreignOwned: () => ({ path: "/root/.ravi/jobs", reason: "writable" }) }))).toBe(
      `${head}/root/.ravi/jobs pode ser alterado por outros usuários (escrita para o grupo ou para todos). Nada foi mudado. Próximo passo: tire a escrita do grupo e de outros (chmod go-w) em /root/.ravi/jobs e rode de novo, ou chame o suporte do Ravi antes de migrar.`,
    );
  });

  test("as root, the directory of the PATH link must be root's and closed to others", () => {
    const text = `${head}a pasta do comando "ravi" no PATH não é só do root (outro dono, escrita para o grupo ou para todos, ou não consegui lê-la). Nada foi mudado. Próximo passo: deixe a pasta do link com dono root e sem escrita para o grupo e outros, e rode de novo, ou chame o suporte do Ravi antes de migrar.`;
    const resolved = "/root/.bun/install/global/node_modules/ravi.bot/bin/ravi";
    for (const dir of [{ uid: 1003, openToOthers: false }, { uid: 0, openToOthers: true }, null, undefined])
      expect(firstHopRefusal(asRoot({ pathLink: () => ({ resolved, writable: true, dir }) }))).toBe(text);
    // A regular account is not held to it (its own link directory was already required writable).
    expect(
      firstHopRefusal(
        probe({
          pathLink: () => ({
            resolved: `${home}/.bun/install/global/node_modules/ravi.bot/bin/ravi`,
            writable: true,
            dir: { uid: 0, openToOthers: true },
          }),
        }),
      ),
    ).toBeNull();
  });

  test("as root, every directory on the way to the PATH link, as written and as resolved, must be unswappable", () => {
    type Entry = { uid: number; mode: number; link?: boolean };
    const reader = (tree: Record<string, Entry>, real: Record<string, string> = {}) => ({
      lstat: (path: string) => {
        const entry = tree[path];
        if (!entry) throw new Error(`ENOENT ${path}`);
        return { uid: entry.uid, mode: entry.mode, isSymbolicLink: () => Boolean(entry.link) };
      },
      canonical: (path: string) => real[path] ?? path,
    });
    const rootDir = { uid: 0, mode: 0o40755 };
    const base = { "/": rootDir, "/srv": rootDir, "/srv/shared": rootDir, "/srv/shared/root-bin": rootDir };
    expect(linkDirectoryGuard("/srv/shared/root-bin", reader(base))).toEqual({ uid: 0, openToOthers: false });
    // A root-owned, world-writable, non-sticky ancestor: another account can rename root-bin and put its own there.
    const worldWritable = { ...base, "/srv/shared": { uid: 0, mode: 0o40777 } };
    expect(linkDirectoryGuard("/srv/shared/root-bin", reader(worldWritable))).toEqual({ uid: 0, openToOthers: true });
    // With the sticky bit, others cannot rename root's entries: the ancestor is accepted.
    const sticky = { ...base, "/srv/shared": { uid: 0, mode: 0o41777 } };
    expect(linkDirectoryGuard("/srv/shared/root-bin", reader(sticky))).toEqual({ uid: 0, openToOthers: false });
    // The link's own directory gets no sticky exception.
    const stickyLast = { ...base, "/srv/shared/root-bin": { uid: 0, mode: 0o41777 } };
    expect(linkDirectoryGuard("/srv/shared/root-bin", reader(stickyLast))).toEqual({ uid: 0, openToOthers: true });
    // An ancestor another account owns.
    const foreign = { ...base, "/srv": { uid: 1003, mode: 0o40755 } };
    expect(linkDirectoryGuard("/srv/shared/root-bin", reader(foreign))).toEqual({ uid: 1003, openToOthers: false });
    // As written the path is clean, but it resolves through a world-writable directory.
    const viaLink = {
      ...base,
      "/srv/shared/root-bin": { uid: 0, mode: 0o120777, link: true },
      "/opt": { uid: 0, mode: 0o40777 },
      "/opt/bin": rootDir,
    };
    expect(linkDirectoryGuard("/srv/shared/root-bin", reader(viaLink, { "/srv/shared/root-bin": "/opt/bin" }))).toEqual(
      { uid: 0, openToOthers: true },
    );
    // Unreadable: null, which the eligibility refuses for root.
    expect(linkDirectoryGuard("/srv/missing", reader(base))).toBeNull();
  });

  test("the running daemon has IS_SANDBOX=1 and this shell does not: refused, with the value to set", () => {
    expect(firstHopRefusal(asRoot({ env: {} }))).toBe(
      `${head}o Ravi no ar roda com IS_SANDBOX=1, e este terminal não tem. Nada foi mudado. Próximo passo: rode a migração com IS_SANDBOX=1 no ambiente, para o Ravi novo herdar.`,
    );
    expect(firstHopRefusal(asRoot({ env: { IS_SANDBOX: "0" } }))).toBe(
      `${head}o Ravi no ar roda com IS_SANDBOX=1, e este terminal tem IS_SANDBOX=0. Nada foi mudado. Próximo passo: rode a migração com IS_SANDBOX=1 no ambiente, para o Ravi novo herdar.`,
    );
  });

  test("this shell has IS_SANDBOX and the running daemon does not: refused the other way", () => {
    expect(firstHopRefusal(asRoot({ launchEnv: () => ({ HOME: "/root" }) }))).toBe(
      `${head}o Ravi no ar não tem IS_SANDBOX, e este terminal tem. Nada foi mudado. Próximo passo: rode a migração sem IS_SANDBOX no ambiente.`,
    );
  });

  test("when the state's .env sets IS_SANDBOX, both daemons read it from there, so the shell does not matter", () => {
    expect(firstHopRefusal(asRoot({ env: {}, stateEnvSets: (name) => name === "IS_SANDBOX" }))).toBeNull();
  });

  test("the IS_SANDBOX comparison reads the running daemon's own pid", () => {
    const pids: number[] = [];
    firstHopRefusal(
      asRoot({
        launchEnv: (pid) => {
          pids.push(pid);
          return { IS_SANDBOX: "1" };
        },
      }),
    );
    expect(pids).toEqual([10]);
  });
});

describe("host probes for root: owners and the state's .env", () => {
  test("foreignOwned walks a real tree without following links and names a missing path", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-owner-"));
    try {
      mkdirSync(join(dir, "jetstream/stream"), { recursive: true });
      writeFileSync(join(dir, "ravi.db"), "");
      symlinkSync("/etc/passwd", join(dir, "jetstream/stream/link"));
      const uid = process.getuid!();
      expect(foreignOwned(dir, uid)).toBeNull();
      expect(foreignOwned(dir, uid + 1)).toEqual({ path: dir, reason: "owner" });
      expect(foreignOwned(join(dir, "missing"), uid)).toEqual({ path: join(dir, "missing"), reason: "unreadable" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A modeled tree (lstat and readdir injected): uids and modes a test cannot create without root.
  const tree = (entries: Record<string, { uid: number; mode: number; dir?: string[]; link?: true }>) => ({
    lstat: (path: string) => {
      const e = entries[path];
      if (!e) throw new Error("ENOENT");
      return { uid: e.uid, mode: e.mode, isDirectory: () => Boolean(e.dir), isSymbolicLink: () => Boolean(e.link) };
    },
    readdir: (path: string) => {
      const e = entries[path];
      if (!e?.dir) throw new Error("ENOTDIR");
      return e.dir;
    },
  });

  test("foreignOwned descends: a deep file of another uid under a root-owned tree is found by its exact path", () => {
    const fs = tree({
      "/root/.ravi": { uid: 0, mode: 0o40700, dir: ["jetstream", "ravi.db"] },
      "/root/.ravi/ravi.db": { uid: 0, mode: 0o100600 },
      "/root/.ravi/jetstream": { uid: 0, mode: 0o40700, dir: ["stream"] },
      "/root/.ravi/jetstream/stream": { uid: 0, mode: 0o40700, dir: ["msgs.blk"] },
      "/root/.ravi/jetstream/stream/msgs.blk": { uid: 1003, mode: 0o100600 },
    });
    expect(foreignOwned("/root/.ravi", 0, fs)).toEqual({
      path: "/root/.ravi/jetstream/stream/msgs.blk",
      reason: "owner",
    });
  });

  test("for root, a deep entry the group or others can write is refused; a link (always 0777) is not", () => {
    const base = {
      "/root/.ravi": { uid: 0, mode: 0o40700, dir: ["jobs", "current"] },
      "/root/.ravi/current": { uid: 0, mode: 0o120777, link: true as const },
    };
    expect(
      foreignOwned("/root/.ravi", 0, tree({ ...base, "/root/.ravi/jobs": { uid: 0, mode: 0o40700, dir: [] } })),
    ).toBeNull();
    for (const mode of [0o40770, 0o40707, 0o40777])
      expect(foreignOwned("/root/.ravi", 0, tree({ ...base, "/root/.ravi/jobs": { uid: 0, mode, dir: [] } }))).toEqual({
        path: "/root/.ravi/jobs",
        reason: "writable",
      });
    // A regular account keeps the owner rule only (its own group-writable files are its business).
    expect(
      foreignOwned("/home/u/.ravi", 1000, tree({ "/home/u/.ravi": { uid: 1000, mode: 0o40775, dir: [] } })),
    ).toBeNull();
  });

  test("foreignOwned reports a directory it cannot list as unreadable", () => {
    const fs = {
      lstat: () => ({ uid: 0, mode: 0o40700, isDirectory: () => true, isSymbolicLink: () => false }),
      readdir: () => {
        throw new Error("EACCES");
      },
    };
    expect(foreignOwned("/root/.ravi", 0, fs)).toEqual({ path: "/root/.ravi", reason: "unreadable" });
  });

  test("stateEnvSets reads <state>/.env: a set line counts, a comment or another name does not", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-env-"));
    try {
      const sets = (text: string | null) => {
        if (text === null) rmSync(join(dir, ".env"), { force: true });
        else writeFileSync(join(dir, ".env"), text);
        return hostEligibilityProbe(
          dir,
          () => [],
          () => null,
          null,
        ).stateEnvSets("IS_SANDBOX");
      };
      expect(sets("A=1\n  IS_SANDBOX = 1\n")).toBe(true);
      expect(sets("IS_SANDBOX=\n")).toBe(true);
      expect(sets("# IS_SANDBOX=1\nIS_SANDBOX_X=1\nIS_SANDBOX\n")).toBe(false);
      expect(sets(null)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
