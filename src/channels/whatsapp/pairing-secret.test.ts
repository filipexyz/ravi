import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAllPairingSecrets,
  clearPairingSecret,
  pairingDirFor,
  pairingSecretPathFor,
  readPairingSecret,
  writePairingSecret,
} from "./pairing-secret.js";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ravi-pairing-secret-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe("pairing secret file", () => {
  it("is a 0600 file in a 0700 directory next to the device database", () => {
    writePairingSecret(stateDir, "main", "SECRET-ONE");
    expect(mode(pairingDirFor(stateDir, "main"))).toBe(0o700);
    expect(mode(pairingSecretPathFor(stateDir, "main"))).toBe(0o600);
    expect(pairingSecretPathFor(stateDir, "main")).toBe(
      join(stateDir, "channels", "whatsapp", "main", "pairing", "current"),
    );
    expect(readPairingSecret(stateDir, "main")).toBe("SECRET-ONE");
  });

  it("tightens a directory that already existed with a wider mode", () => {
    mkdirSync(pairingDirFor(stateDir, "main"), { recursive: true, mode: 0o755 });
    writePairingSecret(stateDir, "main", "SECRET-ONE");
    expect(mode(pairingDirFor(stateDir, "main"))).toBe(0o700);
  });

  it("replaces the value whole and leaves no staging file behind", () => {
    writePairingSecret(stateDir, "main", "SECRET-ONE");
    writePairingSecret(stateDir, "main", "SECRET-TWO");
    expect(readPairingSecret(stateDir, "main")).toBe("SECRET-TWO");
    expect(readdirSync(pairingDirFor(stateDir, "main"))).toEqual(["current"]);
    expect(mode(pairingSecretPathFor(stateDir, "main"))).toBe(0o600);
  });

  it("reads nothing when no window is open, and clearing is idempotent", () => {
    expect(readPairingSecret(stateDir, "main")).toBeUndefined();
    clearPairingSecret(stateDir, "main");
    writePairingSecret(stateDir, "main", "SECRET-ONE");
    clearPairingSecret(stateDir, "main");
    clearPairingSecret(stateDir, "main");
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
    expect(readPairingSecret(stateDir, "main")).toBeUndefined();
  });

  it("the boot sweep removes the pairing directory of every instance and nothing else", () => {
    writePairingSecret(stateDir, "main", "SECRET-ONE");
    writePairingSecret(stateDir, "second", "SECRET-TWO");
    const deviceDb = join(stateDir, "channels", "whatsapp", "main", "device.db");
    writeFileSync(deviceDb, "device");
    mkdirSync(join(stateDir, "channels", "whatsapp", "third"), { recursive: true });
    expect(clearAllPairingSecrets(stateDir).sort()).toEqual(["main", "second"]);
    expect(existsSync(pairingDirFor(stateDir, "main"))).toBe(false);
    expect(existsSync(pairingDirFor(stateDir, "second"))).toBe(false);
    expect(existsSync(deviceDb)).toBe(true);
  });

  it("the boot sweep is a no-op when the state dir has no WhatsApp channels", () => {
    expect(clearAllPairingSecrets(stateDir)).toEqual([]);
  });
});
