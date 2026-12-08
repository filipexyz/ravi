import { describe, expect, it } from "bun:test";
import { externalOpenCommand, safeExternalUrl } from "./open-external.js";

describe("safeExternalUrl", () => {
  it("keeps https links, normalized", () => {
    expect(safeExternalUrl("https://console.ravi.bot/a?b=1&c=2")).toBe("https://console.ravi.bot/a?b=1&c=2");
  });

  it("allows http only on this machine", () => {
    expect(safeExternalUrl("http://localhost:3000/login")).toBe("http://localhost:3000/login");
    expect(safeExternalUrl("http://127.0.0.1:3000/x")).toBe("http://127.0.0.1:3000/x");
    expect(() => safeExternalUrl("http://console.example.com/login")).toThrow(/scheme http:/);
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
