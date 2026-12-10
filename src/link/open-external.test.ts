import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { externalOpenCommand, openExternal, safeExternalUrl } from "./open-external.js";

describe("safeExternalUrl", () => {
  it("keeps https links, normalized", () => {
    expect(safeExternalUrl("https://console.ravi.bot/a?b=1&c=2")).toBe("https://console.ravi.bot/a?b=1&c=2");
  });

  it("allows http only on this machine", () => {
    expect(safeExternalUrl("http://localhost:3000/login")).toBe("http://localhost:3000/login");
    expect(safeExternalUrl("http://127.0.0.1:3000/x")).toBe("http://127.0.0.1:3000/x");
    expect(safeExternalUrl("http://[::1]:3000/x")).toBe("http://[::1]:3000/x");
    expect(safeExternalUrl("http://[0:0:0:0:0:0:0:1]/x")).toBe("http://[::1]/x");
    expect(() => safeExternalUrl("http://console.example.com/login")).toThrow(/scheme http:/);
    expect(() => safeExternalUrl("http://[::2]/x")).toThrow(/scheme http:/);
  });

  // The opener receives the parsed form, never the raw text: spaces, quotes
  // and control characters are encoded or dropped before a program sees them.
  it("hands over the normalized link, not the raw text", () => {
    expect(safeExternalUrl('  https://x.com/a b"c')).toBe("https://x.com/a%20b%22c");
    expect(safeExternalUrl("ht\ttps://x.com")).toBe("https://x.com/");
    expect(safeExternalUrl("HTTPS://X.COM/Path")).toBe("https://x.com/Path");
  });

  it("refuses anything that is not a web page", () => {
    for (const raw of [
      "file:///Applications/Calculator.app",
      "/Applications/Calculator.app",
      "-a Calculator",
      "javascript:alert(1)",
      "smb://host/share",
      "vscode://file/x",
      "",
    ]) {
      expect(() => safeExternalUrl(raw)).toThrow(/Refusing to open/);
    }
  });
});

describe("externalOpenCommand", () => {
  const url = "https://console.ravi.bot/approve?id=1&next=2";

  it("never goes through a shell on Windows", () => {
    const { command, args } = externalOpenCommand(url, "win32");
    expect(command).toBe("rundll32");
    expect(args).toEqual(["url.dll,FileProtocolHandler", url]);
  });

  it("passes the link as the only argument elsewhere", () => {
    expect(externalOpenCommand(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(externalOpenCommand(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
  });

  it("refuses before choosing a program", () => {
    expect(() => externalOpenCommand("file:///etc/passwd", "darwin")).toThrow(/Refusing to open/);
  });
});

describe("openExternal", () => {
  function fakeSpawn() {
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawn = ((command: string, args: string[]) => {
      calls.push({ command, args });
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => {};
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }) as unknown as NonNullable<Parameters<typeof openExternal>[1]>["spawn"];
    return { spawn, calls };
  }

  it("refuses a link that is not a web page without starting any program", async () => {
    const { spawn, calls } = fakeSpawn();
    for (const raw of ["file:///Applications/Calculator.app", "/Applications/Calculator.app", "-a Calculator"]) {
      await expect(openExternal(raw, { spawn, platform: "darwin" })).rejects.toThrow(/Refusing to open/);
    }
    expect(calls).toEqual([]);
  });

  it("starts the opener with the normalized link as its only argument", async () => {
    const { spawn, calls } = fakeSpawn();
    await openExternal('  https://x.com/a b"c', { spawn, platform: "darwin" });
    await openExternal("https://x.com/?a&calc", { spawn, platform: "win32" });
    expect(calls).toEqual([
      { command: "open", args: ["https://x.com/a%20b%22c"] },
      { command: "rundll32", args: ["url.dll,FileProtocolHandler", "https://x.com/?a&calc"] },
    ]);
  });
});

// A second opener would skip the check above, so the CLI keeps exactly one.
describe("one browser opener", () => {
  it("starts xdg-open only from src/link/open-external.ts", () => {
    const root = join(import.meta.dir, "..");
    const openers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          if (readFileSync(path, "utf8").includes("xdg-open")) openers.push(relative(root, path));
        }
      }
    };
    walk(root);
    expect(openers).toEqual(["link/open-external.ts"]);
  });
});
