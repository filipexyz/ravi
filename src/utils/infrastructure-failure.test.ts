import { describe, expect, it } from "bun:test";
import { classifyInfrastructureFailure } from "./infrastructure-failure.js";

/** The shape nats.js v2 throws (`NatsError`): a stable `code`, the code repeated as message. */
function natsError(code: string): Error {
  return Object.assign(new Error(code), { name: "NatsError", code });
}

describe("classifyInfrastructureFailure", () => {
  it("reads a NATS request timeout as a bus timeout that may have run", () => {
    expect(classifyInfrastructureFailure(natsError("TIMEOUT"))).toEqual({
      kind: "bus_timeout",
      sourceCode: "TIMEOUT",
      mayHaveRun: true,
    });
  });

  it("reads no responders as an undelivered request: nothing ran", () => {
    expect(classifyInfrastructureFailure(natsError("503"))).toEqual({
      kind: "bus_unavailable",
      sourceCode: "503",
      mayHaveRun: false,
    });
    expect(classifyInfrastructureFailure(natsError("CONNECTION_REFUSED"))?.mayHaveRun).toBe(false);
  });

  it("reads a dropped link as unavailable but possibly run", () => {
    expect(classifyInfrastructureFailure(natsError("DISCONNECT"))).toEqual({
      kind: "bus_unavailable",
      sourceCode: "DISCONNECT",
      mayHaveRun: true,
    });
  });

  it("finds the failure behind the command's own wrapper", () => {
    const wrapped = new Error("report delivery failed", {
      cause: new Error("publish failed", { cause: natsError("TIMEOUT") }),
    });
    expect(classifyInfrastructureFailure(wrapped)?.kind).toBe("bus_timeout");
  });

  it("does not guess from a bare TIMEOUT text without the NATS error shape", () => {
    expect(classifyInfrastructureFailure(new Error("TIMEOUT"))).toBeNull();
    expect(classifyInfrastructureFailure(Object.assign(new Error("x"), { code: "TIMEOUT" }))).toBeNull();
  });

  it.each([
    [Object.assign(new Error("SQLITE_FULL: database or disk is full"), { code: "SQLITE_FULL" }), "SQLITE_FULL"],
    [new Error("database or disk is full"), "SQLITE_FULL"],
    [Object.assign(new Error("write failed"), { code: "ENOSPC" }), "ENOSPC"],
    [new Error("ENOSPC: no space left on device, write"), "ENOSPC"],
  ])("reads a full disk: %s", (error, sourceCode) => {
    expect(classifyInfrastructureFailure(error)).toEqual({ kind: "disk_full", sourceCode, mayHaveRun: true });
  });

  it("leaves unrelated failures unclassified", () => {
    expect(classifyInfrastructureFailure(new Error("SQLiteError: out of memory"))).toBeNull();
    expect(classifyInfrastructureFailure(new Error("no such table: x"))).toBeNull();
    expect(classifyInfrastructureFailure("TIMEOUT")).toBeNull();
    expect(classifyInfrastructureFailure(undefined)).toBeNull();
  });

  it("stops on a circular cause chain", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    (a as Error & { cause?: unknown }).cause = b;
    expect(classifyInfrastructureFailure(a)).toBeNull();
  });
});
