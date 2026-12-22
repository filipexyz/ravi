import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hostReferenceProbe,
  legacyPathReferences,
  readSource,
  SYSTEM_UNIT_DIRS,
  legacyReferencesRefusal,
  legacyReferencesWarning,
  maskedReference,
  type ReferenceProbe,
} from "./legacy-references.js";

const deep = "/home/u/.bun/install/global/node_modules/ravi.bot/bin/ravi";

function probe(
  files: Record<string, string | false>,
  crontab: string | null = null,
  live: Array<Record<string, unknown>> | null = [],
  pm2Home = "/home/u/.pm2",
): ReferenceProbe {
  return {
    home: "/home/u",
    pm2Home,
    jlist: () => live,
    crontab: () => crontab,
    read: (path) => (path in files ? files[path]! : null),
    list: (dir) => {
      const names = new Set<string>();
      for (const path of Object.keys(files)) {
        if (!path.startsWith(dir + "/")) continue;
        names.add(path.slice(dir.length + 1).split("/")[0]!);
      }
      return [...names];
    },
  };
}
const sources = (
  files: Record<string, string | false>,
  crontab: string | null = null,
  live: Array<Record<string, unknown>> | null = [],
  pm2Home?: string,
) => legacyPathReferences(probe(files, crontab, live, pm2Home)).map((ref) => ref.where);

describe("V2/N10: callers of the legacy package by its absolute path, everywhere readable without root", () => {
  test("the user's crontab (comments ignored)", () => {
    expect(sources({}, `# ${deep}\n*/5 * * * * ${deep} sessions list\n0 1 * * * ravi daemon status\n`)).toEqual([
      "crontab:2",
    ]);
  });
  test("/etc/crontab and /etc/cron.d", () => {
    expect(
      sources({
        "/etc/crontab": `SHELL=/bin/sh\n17 * * * * u ${deep} daemon status\n`,
        "/etc/cron.d/backup": `0 2 * * * u ${deep} sessions list\n`,
        "/etc/cron.d/.placeholder": deep,
      }),
    ).toEqual(["/etc/crontab:2", "/etc/cron.d/backup:1"]);
  });
  test("system and user systemd units, and their drop-ins", () => {
    expect(
      sources({
        "/etc/systemd/system/report.service": `[Service]\nExecStart=${deep} daemon status\n`,
        "/etc/systemd/system/other.service.d/override.conf": `[Service]\nExecStart=\nExecStart=${deep} x\n`,
        "/home/u/.config/systemd/user/backup.timer": `[Timer]\n# ${deep}\n`,
        "/home/u/.config/systemd/user/backup.service": `[Service]\nExecStart=${deep} y\n`,
        "/home/u/.config/systemd/user/notes.txt": deep,
      }),
    ).toEqual([
      "/etc/systemd/system/report.service:2",
      "/etc/systemd/system/other.service.d/override.conf:3",
      "/home/u/.config/systemd/user/backup.service:2",
    ]);
  });
  test("PM2 ecosystem files and other PM2 apps; Ravi's own entries are not callers", () => {
    expect(
      sources({
        "/home/u/ecosystem.config.js": `module.exports = { apps: [{ script: "${deep}" }] }`,
        "/home/u/.pm2/dump.pm2": JSON.stringify([
          {
            name: "ravi",
            pm_id: 1,
            pm_exec_path: "/home/u/.bun/install/global/node_modules/ravi.bot/dist/bundle/index.js",
          },
          {
            name: "ravi-channels",
            pm_id: 2,
            args: ["/home/u/.bun/install/global/node_modules/ravi.bot/dist/bundle/index.js"],
          },
          { name: "reporter", pm_id: 7, pm_exec_path: deep, args: ["sessions", "list"] },
          { name: "other", pm_id: 8, pm_exec_path: "/usr/bin/node", args: ["app.js"] },
        ]),
      }),
    ).toEqual(["/home/u/ecosystem.config.js:1", "PM2 dump:app id 7"]);
  });
  test("B16: a shell command in node_args, a PM2 root outside the default, and apps only in the live list", () => {
    const viaShell = {
      name: "job",
      pm_id: 4,
      pm_exec_path: "/bin/sh",
      args: [],
      pm_cwd: "/srv",
      node_args: ["-c", `${deep} daemon start`],
    };
    expect(sources({ "/home/u/.pm2/dump.pm2": JSON.stringify([viaShell]) })).toEqual(["PM2 dump:app id 4"]);
    expect(sources({ "/srv/pm2/dump.pm2": JSON.stringify([viaShell]) }, null, [], "/srv/pm2")).toEqual([
      "PM2 dump:app id 4",
    ]);
    expect(sources({}, null, [{ name: "fresh", pm_id: 9, pm2_env: { pm_exec_path: deep, args: [] } }])).toEqual([
      "PM2 live:app id 9",
    ]);
  });
  test("an unreadable SYSTEM file (needs root) is a warning to the operator, not a refusal", () => {
    const refs = legacyPathReferences(probe({ "/etc/systemd/system/other.service": false }));
    expect(legacyReferencesRefusal(refs)).toBeNull();
    expect(legacyReferencesWarning(refs)).toContain("/etc/systemd/system/other.service");
    expect(legacyReferencesWarning(refs)).toContain("Confira por conta própria");
  });
  test("B16: a source of the user's own that exists but cannot be read whole is a refusal, never 'clean'", () => {
    expect(
      legacyReferencesRefusal(legacyPathReferences(probe({ "/home/u/.config/systemd/user/x.service": false }))),
    ).toContain("não consegui verificar por inteiro");
    expect(sources({ "/home/u/.pm2/dump.pm2": "{not json" })).toEqual(["/home/u/.pm2/dump.pm2"]);
    expect(sources({}, null, null)).toEqual(["pm2 jlist"]);
    expect(legacyReferencesRefusal(legacyPathReferences(probe({ "/home/u/.bashrc": false })))).toContain(
      "não consegui verificar por inteiro",
    );
  });
  test("the user's shell startup files (aliases)", () => {
    expect(
      sources({
        "/home/u/.bashrc": `export PATH=$PATH\nalias rv='${deep}'\n`,
        "/home/u/.zshrc": `alias r=${deep}\n`,
        "/home/u/.profile": "",
        "/home/u/.bash_aliases": `alias x="${deep} daemon status"\n`,
      }),
    ).toEqual(["/home/u/.bashrc:2", "/home/u/.zshrc:1", "/home/u/.bash_aliases:1"]);
  });
  test("nothing calling the legacy path means no refusal", () => {
    expect(legacyReferencesRefusal(legacyPathReferences(probe({}, "0 1 * * * ravi daemon status\n")))).toBeNull();
  });
});

describe("B1 (3rd security re-read): a source of the user's that is a LINK is followed, never skipped as clean", () => {
  const fixture = () => mkdtempSync(join(tmpdir(), "ravi-refs-"));
  test("a linked ~/.bashrc (dotfiles) is read through the link and refuses", () => {
    const home = fixture();
    try {
      mkdirSync(join(home, "dotfiles"));
      writeFileSync(join(home, "dotfiles/bashrc"), `alias old='${deep}'\n`);
      symlinkSync(join(home, "dotfiles/bashrc"), join(home, ".bashrc"));
      expect(readSource(join(home, ".bashrc"))).toContain(deep);
      const refs = legacyPathReferences({
        home,
        pm2Home: join(home, ".pm2"),
        jlist: () => [],
        crontab: () => null,
        read: (path) => (path.startsWith(home) ? readSource(path) : null),
        list: () => [],
      });
      expect(legacyReferencesRefusal(refs)).toContain(`${home}/.bashrc:1`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  test("a link to a target the user cannot read is unreadable (refuses); dangling, /dev/null and a directory run nothing", () => {
    const home = fixture();
    try {
      writeFileSync(join(home, "secret"), deep);
      chmodSync(join(home, "secret"), 0o000);
      symlinkSync(join(home, "secret"), join(home, "unit.service"));
      // A target behind a directory the user cannot search: the link itself cannot be followed.
      mkdirSync(join(home, "locked"));
      writeFileSync(join(home, "locked/bashrc"), deep);
      chmodSync(join(home, "locked"), 0o000);
      symlinkSync(join(home, "locked/bashrc"), join(home, "locked.service"));
      if (process.getuid?.() !== 0) {
        expect(readSource(join(home, "unit.service"))).toBe(false);
        expect(readSource(join(home, "locked.service"))).toBe(false);
      }
      symlinkSync(join(home, "missing"), join(home, "dangling.service"));
      expect(readSource(join(home, "dangling.service"))).toBeNull();
      symlinkSync("/dev/null", join(home, "masked.service"));
      expect(readSource(join(home, "masked.service"))).toBeNull();
      symlinkSync(tmpdir(), join(home, "dir.service"));
      expect(readSource(join(home, "dir.service"))).toBeNull();
    } finally {
      chmodSync(join(home, "secret"), 0o600);
      chmodSync(join(home, "locked"), 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("B16 (Codex, 3rd re-read): the REAL adapter tells absent, read and failed apart", () => {
  // Stand-ins first in PATH for `crontab` and `pm2`; the rest is this host's real filesystem (read only).
  function host(crontab: string) {
    const home = mkdtempSync(join(tmpdir(), "ravi-refs-host-"));
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin/crontab"), `#!/bin/sh\n${crontab}\n`, { mode: 0o755 });
    writeFileSync(join(home, "bin/pm2"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${join(home, "bin")}:${path}`;
    return {
      home,
      done: () => {
        process.env.PATH = path;
        rmSync(home, { recursive: true, force: true });
      },
    };
  }
  test("crontab: none is absent; a failure, a timeout or output over the limit is NOT absent and refuses", () => {
    const none = host(`echo "no crontab for u" >&2; exit 1`);
    try {
      expect(hostReferenceProbe(none.home).crontab()).toBeNull();
    } finally {
      none.done();
    }
    for (const failing of [`echo "crontab: permission denied" >&2; exit 2`, "head -c 5000000 /dev/zero"]) {
      const h = host(failing);
      try {
        expect(hostReferenceProbe(h.home).crontab()).toBe(false);
        expect(legacyReferencesRefusal(legacyPathReferences(hostReferenceProbe(h.home)))).toContain("crontab");
      } finally {
        h.done();
      }
    }
  });
  test("a user's unit directory that exists but cannot be listed refuses; a missing one is absent", () => {
    const h = host(`echo "no crontab for u" >&2; exit 1`);
    const units = join(h.home, ".config/systemd/user");
    try {
      expect(hostReferenceProbe(h.home).list(units)).toEqual([]);
      mkdirSync(units, { recursive: true });
      writeFileSync(join(units, "x.service"), `ExecStart=${deep}\n`);
      chmodSync(units, 0o000);
      if (process.getuid?.() !== 0) {
        expect(hostReferenceProbe(h.home).list(units)).toBe(false);
        expect(legacyReferencesRefusal(legacyPathReferences(hostReferenceProbe(h.home)))).toContain(units);
      }
    } finally {
      chmodSync(units, 0o700);
      h.done();
    }
  });
  test("a linked ~/.bashrc read through the real adapter refuses", () => {
    const h = host(`echo "no crontab for u" >&2; exit 1`);
    try {
      writeFileSync(join(h.home, "dotfiles-bashrc"), `alias old='${deep}'\n`);
      symlinkSync(join(h.home, "dotfiles-bashrc"), join(h.home, ".bashrc"));
      expect(legacyReferencesRefusal(legacyPathReferences(hostReferenceProbe(h.home)))).toContain(
        `${h.home}/.bashrc:1`,
      );
    } finally {
      h.done();
    }
  });
});

describe("B16 (Codex, 4th re-read): a source's class is its ROOT's, never its path prefix", () => {
  const home = "/usr/local/home/ana";
  const underUsr = (files: Record<string, string | false>, unlistable: string[] = []): ReferenceProbe => ({
    home,
    pm2Home: `${home}/.pm2`,
    jlist: () => [],
    crontab: () => null,
    read: (path) => (path in files ? files[path]! : null),
    list: (dir) => {
      if (unlistable.includes(dir)) return false;
      const names = new Set<string>();
      for (const path of Object.keys(files))
        if (path.startsWith(dir + "/")) names.add(path.slice(dir.length + 1).split("/")[0]!);
      return [...names];
    },
  });
  test("a home under /usr: a ~/.bashrc too big to read, or a units folder that cannot be listed, REFUSES", () => {
    const big = legacyPathReferences(underUsr({ [`${home}/.bashrc`]: false }));
    expect(legacyReferencesRefusal(big)).toContain(`${home}/.bashrc`);
    expect(legacyReferencesWarning(big)).toBeNull();
    const units = `${home}/.config/systemd/user`;
    const unlisted = legacyPathReferences(underUsr({}, [units]));
    expect(legacyReferencesRefusal(unlisted)).toContain(units);
    expect(legacyReferencesWarning(unlisted)).toBeNull();
  });
  test("/usr/lib/systemd/system unreadable is still a warning, in the same scan", () => {
    const refs = legacyPathReferences(
      underUsr({ [`${home}/.bashrc`]: false, "/usr/lib/systemd/system/x.service": false }),
    );
    expect(legacyReferencesWarning(refs)).toContain("/usr/lib/systemd/system/x.service");
    expect(legacyReferencesRefusal(refs)).not.toContain("/usr/lib/systemd/system/x.service");
  });
  test("a system unit directory that IS the user's (same real path) counts as the user's", () => {
    const units = `${home}/.config/systemd/user`;
    // /run/systemd/system is the SAME directory as the user's (a link): listing and reading it reach the user's files.
    const alias = (path: string) =>
      path.startsWith("/run/systemd/system") ? units + path.slice("/run/systemd/system".length) : path;
    const base = underUsr({ [`${units}/x.service`]: false });
    const refs = legacyPathReferences({
      ...base,
      realDir: (dir) => alias(dir),
      list: (dir) => base.list(alias(dir)),
      read: (path) => base.read(alias(path)),
    });
    expect(legacyReferencesRefusal(refs)).toContain(`${units}/x.service`);
    expect(legacyReferencesWarning(refs)).toBeNull();
  });
});

describe("N14: system units outside /etc are read too, and an unreadable one is a warning", () => {
  test("one unit (and a drop-in) in each system unit directory", () => {
    const dirs = SYSTEM_UNIT_DIRS.filter((dir) => dir !== "/lib/systemd/system");
    const files: Record<string, string | false> = {};
    for (const dir of [...dirs, "/lib/systemd/system"]) {
      files[`${dir}/a.service`] = `[Service]\nExecStart=${deep} x\n`;
      files[`${dir}/b.timer.d/override.conf`] = `[Timer]\nUnit=${deep}\n`;
    }
    const expected = [...dirs, "/lib/systemd/system"].flatMap((dir) => [
      `${dir}/a.service:2`,
      `${dir}/b.timer.d/override.conf:2`,
    ]);
    expect(sources(files)).toEqual(expected);
  });
  test("a directory reached twice (/lib -> usr/lib) is scanned once", () => {
    const files = {
      "/usr/lib/systemd/system/a.service": `ExecStart=${deep}\n`,
      "/lib/systemd/system/a.service": `ExecStart=${deep}\n`,
    };
    const refs = legacyPathReferences({
      ...probe(files),
      realDir: (dir) => (dir === "/lib/systemd/system" ? "/usr/lib/systemd/system" : dir),
    });
    expect(refs.map((ref) => ref.where)).toEqual(["/usr/lib/systemd/system/a.service:1"]);
  });
  test("unreadable system units in /usr/lib, /lib and /run warn, they never refuse", () => {
    for (const dir of [
      "/usr/lib/systemd/system",
      "/lib/systemd/system",
      "/run/systemd/system",
      "/usr/local/lib/systemd/system",
    ]) {
      const refs = legacyPathReferences(probe({ [`${dir}/x.service`]: false }));
      expect(legacyReferencesRefusal(refs)).toBeNull();
      expect(legacyReferencesWarning(refs)).toContain(`${dir}/x.service`);
    }
  });
});

describe("N9: a matching line never reaches any output beyond where it is and the deep path", () => {
  test("synthetic secrets in assignments, arguments and PM2 args appear in no output channel", () => {
    // Built at run time: nothing secret-looking is a literal of this file.
    const secret = () => "S" + randomBytes(12).toString("hex");
    const [env, arg, flag, pm2, alias] = [secret(), secret(), secret(), secret(), secret()];
    const refs = legacyPathReferences(
      probe(
        {
          "/home/u/.bashrc": `alias rv="API_KEY=${alias} ${deep}"\n`,
          "/etc/cron.d/job": `0 * * * * u TOKEN=${env} ${deep} agents run ${arg}\n`,
          "/home/u/.pm2/dump.pm2": JSON.stringify([
            { name: `app-${pm2}`, pm_id: 3, pm_exec_path: deep, args: ["--key", pm2] },
          ]),
        },
        `*/5 * * * * ${deep} --token=${flag}\n`,
      ),
    );
    expect(refs.length).toBe(4);
    // Every channel the scan feeds: the refusal (terminal, transcript), and the structured result (logs, receipts).
    const channels = [legacyReferencesRefusal(refs)!, JSON.stringify(refs)];
    for (const text of channels) {
      for (const value of [env, arg, flag, pm2, alias]) expect(text).not.toContain(value);
      expect(text).not.toContain("TOKEN=");
      expect(text).not.toContain("API_KEY");
    }
    for (const ref of refs) {
      expect(ref.path).toStartWith("…/node_modules/ravi.bot/");
      expect(ref.path.length).toBeLessThanOrEqual(100);
    }
  });

  test("the masked form keeps only the deep path, cut at the first space, quote, '=' or ':'", () => {
    expect(maskedReference(`X=1 ${deep} --a=b`)).toBe("…/node_modules/ravi.bot/bin/ravi");
    expect(maskedReference(`"${deep}":{"k":"v"}`)).toBe("…/node_modules/ravi.bot/bin/ravi");
  });
});
