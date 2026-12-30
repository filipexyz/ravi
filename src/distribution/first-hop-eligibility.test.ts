import { describe, expect, test } from "bun:test";
import {
  ELIGIBLE_LEGACY_VERSIONS,
  firstHopRefusal,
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
      [{ uid: 0 }, "roda como root"],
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
      [{ readVersion: () => "3.261113.2" }, "é anterior a 3.261113.3"],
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
      { uid: 0 },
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
    expect(refusalOf("3.261113.3")).toBeNull();
    expect(refusalOf("3.261213.13")).toBeNull();
  });

  test("below the range: refused with the exact text, pointing to the 3.261113.3 waypoint", () => {
    expect(refusalOf("3.261113.2")).toBe(
      'ravi: esta instalação não pode migrar por aqui: a versão instalada (3.261113.2) é anterior a 3.261113.3, a primeira que o salto sabe ler. Nada foi mudado. Próximo passo: atualize antes pelo "ravi update" da instalação atual para 3.261113.3, ou chame o suporte do Ravi antes de migrar.',
    );
  });

  test("above the range, or a version the inventory did not read: refused with the exact text", () => {
    const text = (v: string) =>
      `ravi: esta instalação não pode migrar por aqui: a versão instalada (${v}) não está entre as provadas (3.261113.3 a 3.261213.13, as versões cujas tags o inventário leu). Nada foi mudado. Próximo passo: chame o suporte do Ravi antes de migrar.`;
    expect(refusalOf("3.261213.14")).toBe(text("3.261213.14"));
    expect(refusalOf("3.261229.1")).toBe(text("3.261229.1"));
    // inside the range by number, but no tag was read for it
    expect(refusalOf("3.261118.999")).toBe(text("3.261118.999"));
  });
});
