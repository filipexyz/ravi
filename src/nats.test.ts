import { spawn as bunSpawn } from "bun";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pinFixtureNats } from "./test/nats-fixture.js";
import { createServer } from "node:net";
import { describe, expect, it } from "bun:test";
import { isSessionResponseTopic } from "./nats.js";

describe("isSessionResponseTopic", () => {
  it("matches only session chat response topics", () => {
    expect(isSessionResponseTopic("ravi.session.demo-agent.response")).toBe(true);
    expect(isSessionResponseTopic("ravi.session.demo-group.response")).toBe(true);
  });

  it("does not treat approval or other .response topics as ghost chat emits", () => {
    expect(isSessionResponseTopic("ravi.approval.response")).toBe(false);
    expect(isSessionResponseTopic("ravi.session.demo-agent.runtime")).toBe(false);
    expect(isSessionResponseTopic("ravi.outbound.deliver")).toBe(false);
  });
});

describe("lazy NATS connect failure logging", () => {
  // A fixture listener that deliberately drops the handshake, never a hardcoded local port.
  const natsModule = new URL("./nats.ts", import.meta.url).pathname;

  async function failureLinesFor(script: string): Promise<number> {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const state = mkdtempSync(join(tmpdir(), "ravi-log-nats-"));
    try {
      const url = `nats://127.0.0.1:${(server.address() as { port: number }).port}`;
      pinFixtureNats(state, url);
      const child = bunSpawn(
        [process.execPath, "--no-env-file", "-e", `import * as n from ${JSON.stringify(natsModule)};\n${script}`],
        {
          env: { RAVI_STATE_DIR: state, HOME: state, NATS_URL: url, RAVI_LOG_LEVEL: "info" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code, err).toBe(0);
      return (out + err).split("\n").filter((line) => line.includes("Failed to connect to NATS")).length;
    } finally {
      server.close();
      rmSync(state, { recursive: true, force: true });
    }
  }

  it("stays silent for a best-effort emit such as the CLI audit event", async () => {
    expect(
      await failureLinesFor(`await n.publish("ravi._cli.cli.x.y", {}, { quietConnect: true }).catch(() => {});`),
    ).toBe(0);
  });

  it("still prints one error for callers that need NATS", async () => {
    expect(
      await failureLinesFor(
        `await Promise.all([n.ensureConnected().catch(() => {}), n.ensureConnected().catch(() => {})]);`,
      ),
    ).toBe(1);
  });

  it("prints the error once when a caller that needs NATS joins a quiet attempt", async () => {
    expect(
      await failureLinesFor(
        `await Promise.all([
          n.ensureConnected({ quiet: true }).catch(() => {}),
          n.ensureConnected().catch(() => {}),
          n.ensureConnected().catch(() => {}),
        ]);`,
      ),
    ).toBe(1);
  });
});

describe("redactNatsUrl", () => {
  it("drops credentials and tokens but keeps the server", async () => {
    const { redactNatsUrl } = await import("./nats.js");
    expect(redactNatsUrl("nats://user:secret@127.0.0.1:4222")).toBe("nats://[redacted]@127.0.0.1:4222");
    expect(redactNatsUrl("nats://token@a:4222,nats://b:4222")).toBe("nats://[redacted]@a:4222,nats://b:4222");
    expect(redactNatsUrl("nats://127.0.0.1:4222")).toBe("nats://127.0.0.1:4222");
  });
});

describe("closeNats while the lazy connection is still opening", () => {
  // A CLI command that fires `nats.emit(...)` without awaiting it (settings, agents) reaches its cleanup while the
  // lazy handshake is in flight. The close used to be a no-op there, the handshake finished afterwards, and the
  // open socket kept the process alive. The child runs in its own process and must exit on its own.
  const natsModule = new URL("./nats.ts", import.meta.url).pathname;

  function runChild(natsUrl: string): Promise<{ code: number | null; timedOut: boolean }> {
    const script = `import * as n from ${JSON.stringify(natsModule)};
      n.nats.emit("ravi.config.changed", {}).catch(() => {});
      await n.closeNats();`;
    const state = mkdtempSync(join(tmpdir(), "ravi-close-nats-"));
    pinFixtureNats(state, natsUrl);
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["--no-env-file", "-e", script], {
        env: { HOME: state, RAVI_STATE_DIR: state, NATS_URL: natsUrl, RAVI_LOG_LEVEL: "error" },
        stdio: "ignore",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, 15_000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        rmSync(state, { recursive: true, force: true });
        resolve({ code, timedOut });
      });
    });
  }

  it("closes the connection the pending attempt opens, so the process exits", async () => {
    let accepted = false;
    const server = createServer((socket) => {
      accepted = true;
      socket.write(
        'INFO {"server_id":"fake","server_name":"fake","version":"2.10.0","proto":1,"headers":true,"max_payload":1048576}\r\n',
      );
      socket.on("data", (data) => {
        if (data.toString().includes("PING")) socket.write("PONG\r\n");
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const result = await runChild(`nats://127.0.0.1:${port}`);
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      expect(accepted).toBe(true);
    } finally {
      server.close();
    }
  }, 30_000);

  it("returns when the pending attempt fails, with nothing to close", async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const result = await runChild(`nats://127.0.0.1:${(server.address() as { port: number }).port}`);
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
    } finally {
      server.close();
    }
  }, 30_000);
});
