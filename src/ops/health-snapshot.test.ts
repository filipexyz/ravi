import { describe, expect, it } from "bun:test";
import { INELIGIBLE_STATUSES } from "../runtime/credential-pool.js";
import type { RuntimeCredentialStatus } from "../runtime/credential-types.js";
import {
  credentialIsUsable,
  isBridgeQueueItem,
  opsHealthAlerts,
  readOpsHealthSnapshot,
  type OpsMachineHealth,
} from "./health-snapshot.js";

const machine = (overrides: Partial<OpsMachineHealth> = {}): OpsMachineHealth => ({
  load1: 1,
  load5: 1,
  load15: 1,
  cores: 8,
  memTotalBytes: 16 * 1024 ** 3,
  memFreeBytes: 4 * 1024 ** 3,
  uptimeSeconds: 3600,
  diskFreeBytes: 100 * 1024 ** 3,
  diskTotalBytes: 500 * 1024 ** 3,
  ...overrides,
});

describe("ops health snapshot", () => {
  it("reports a section that failed as an error, never as an empty or zero value", () => {
    const snapshot = readOpsHealthSnapshot({
      now: () => 1_000,
      readMachine: () => machine(),
      readQueue: () => {
        throw new Error("inbox database is locked");
      },
      readCredentials: () => [],
    });
    expect(snapshot.queue).toBeNull();
    expect(snapshot.errors).toEqual([
      { section: "queue", message: "leitura da fila falhou (detalhe no log do runner)" },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("inbox database is locked");
    expect(snapshot.machine).not.toBeNull();
  });

  it("raises disk, load, queue-age and no-credential alerts from what was measured", () => {
    const alerts = opsHealthAlerts({
      takenAt: 60 * 60_000,
      machine: machine({ diskFreeBytes: 3 * 1024 ** 3, load5: 14 }),
      queue: { waiting: [{ sessionName: "t1", savedAt: 0 }], total: 3, lastCapacity: null },
      credentials: [
        { label: "a", provider: "claude", status: "exhausted", returnsAt: 1 },
        { label: "b", provider: "codex", status: "healthy", returnsAt: null },
      ],
    });
    expect(alerts.some((alert) => alert.startsWith("Disco crítico"))).toBe(true);
    expect(alerts.some((alert) => alert.startsWith("Máquina saturada"))).toBe(true);
    expect(alerts.some((alert) => alert.startsWith("Fila: 3 esperando"))).toBe(true);
    expect(alerts).toContain("Sem credencial disponível para claude");
    expect(alerts.some((alert) => alert.includes("codex"))).toBe(false);
  });

  it("raises an alert for an unmeasured disk, never 'nothing unusual'", () => {
    expect(
      opsHealthAlerts({
        takenAt: 1_000,
        machine: machine({ diskFreeBytes: null }),
        queue: { waiting: [], total: 0, lastCapacity: null },
        credentials: [],
      }),
    ).toEqual(["Disco não medido: diretório de estado indisponível"]);
  });

  it("counts an unknown credential as usable, the selector's own rule", () => {
    expect(
      opsHealthAlerts({
        takenAt: 1_000,
        machine: null,
        queue: null,
        credentials: [{ label: "a", provider: "claude", status: "unknown", returnsAt: null }],
      }),
    ).toEqual([]);
  });

  it("agrees with the credential selector on every status", () => {
    const statuses: RuntimeCredentialStatus[] = [
      "healthy",
      "cooldown",
      "exhausted",
      "invalid",
      "needs_reauth",
      "disabled",
      "unknown",
    ];
    for (const status of statuses) {
      expect(credentialIsUsable(status)).toBe(!INELIGIBLE_STATUSES.has(status));
    }
    expect(credentialIsUsable("unknown")).toBe(true);
    expect(credentialIsUsable("exhausted")).toBe(false);
  });

  it("raises nothing when everything is normal", () => {
    expect(
      opsHealthAlerts({
        takenAt: 1_000,
        machine: machine(),
        queue: { waiting: [], total: 0, lastCapacity: null },
        credentials: [{ label: "a", provider: "claude", status: "healthy", returnsAt: null }],
      }),
    ).toEqual([]);
  });

  it("leaves the reserved human bridge sessions out of the queue, by name or by key", () => {
    const uuid = "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
    expect(isBridgeQueueItem({ sessionName: `console-${uuid}` })).toBe(true);
    expect(isBridgeQueueItem({ sessionName: "main-t-1", sessionKey: `agent:main:console:${uuid}` })).toBe(true);
    expect(isBridgeQueueItem({ sessionName: "main-t-1", sessionKey: "agent:main:main:thread:1" })).toBe(false);
    expect(isBridgeQueueItem({})).toBe(false);
  });
});
