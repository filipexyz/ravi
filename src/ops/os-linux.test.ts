import { serve, spawnSync, spawn } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const scripts = resolve(import.meta.dir, "../../integrations/os-linux");
const runtimeId = "01234567-0123-4567-8901-0123456789ab";

describe.skipIf(process.platform !== "linux")("Linux installation preview", () => {
  let home: string;
  let root: string;
  beforeEach(() => {
    // Keep Unix socket paths short even when the runner has a long TMPDIR.
    home = mkdtempSync("/tmp/ravi-os-");
    root = join(home, ".local/share/ravi-os");
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function install(options: string) {
    // Stop at the first build. Never use a real Docker daemon or archive the checkout.
    writeFileSync(join(home, "git"), '#!/bin/sh\ncase "$1" in rev-parse) echo HEAD ;; archive) exit 0 ;; esac\n', {
      mode: 0o700,
    });
    writeFileSync(
      join(home, "docker"),
      `#!/bin/sh
echo "$1" >> "$HOME/calls"
case "$1" in
  info) [ "$OPTIONS" != unavailable ] || exit 1; echo "$OPTIONS" ;;
  *) exit 42 ;;
esac
`,
      { mode: 0o700 },
    );
    const result = spawnSync([join(scripts, "os"), "install", "HEAD"], {
      env: { HOME: home, PATH: home + ":/usr/bin:/bin", OPTIONS: options },
    });
    return { code: result.exitCode, error: result.stderr.toString(), calls: readFileSync(join(home, "calls"), "utf8") };
  }

  test("a local Engine with no ID remapping reaches build", () => {
    const result = install("name=seccomp,profile=builtin\nname=cgroupns");
    expect(result.calls).toBe("info\nbuild\n");
    expect(result.code).toBe(42);
  });

  for (const option of ["name=rootless", "name=userns", "userns-remap", "", "unavailable"]) {
    test(`refuses ${option || "empty options"} before state or builds`, () => {
      const result = install(option.startsWith("name=") ? `name=apparmor\n${option}\nname=cgroupns` : option);
      expect(result.calls).toBe("info\n");
      expect(result.code).toBe(1);
      expect(result.error).toContain("UID/GID");
      expect(existsSync(join(home, ".local"))).toBe(false);
    });
  }

  test("smoke requires the requested UI mode and the specific no-UI response", async () => {
    mkdirSync(join(root, "run"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "public.json"), JSON.stringify({ runtimeId }));
    let ui: boolean | undefined;
    let reason = "UI_REQUIRED";
    const server = serve({
      unix: join(root, "run/os.sock"),
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (
          request.headers.get("host") !== "127.0.0.1:17413" ||
          request.headers.has("origin") ||
          request.method !== "GET"
        ) {
          return new Response(null, { status: 403 });
        }
        if (path === "/installation") return Response.json({ runtimeId, ui, chat: false });
        if (path === "/") return ui ? new Response("desktop") : Response.json({ reason }, { status: 503 });
        return new Response(null, { status: 404 });
      },
    });
    const smoke = (...args: string[]) =>
      spawn([join(scripts, "smoke"), ...args], {
        env: { HOME: home, PATH: "/usr/bin:/bin" },
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
    try {
      expect(await smoke()).toBe(2);
      expect(await smoke("--without-ui")).toBe(1);
      ui = false;
      expect(await smoke("--without-ui")).toBe(0);
      expect(await smoke("--with-ui")).toBe(1);
      reason = "OTHER";
      expect(await smoke("--without-ui")).toBe(1);
      ui = true;
      expect(await smoke("--with-ui")).toBe(0);
      expect(await smoke("--without-ui")).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});
