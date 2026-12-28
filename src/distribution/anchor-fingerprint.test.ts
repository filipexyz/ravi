import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicKeyFingerprint } from "./anchor-fingerprint.js";
import {
  ANCHOR_RECOVERY_WARNING,
  anchorFileFingerprint,
  anchorGate,
  anchorNotice,
  anchorPolicyFor,
  operatorAnchorFile,
} from "./anchor-notice.js";

// Test key: the 32 bytes 0x00..0x1f. SHA-256 of those bytes (a public test vector, computed independently).
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
const FINGERPRINT = "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd";
const PLATFORM = "linux-x64-gnu" as const;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function accountHome(anchor: unknown, mode = 0o600) {
  const home = mkdtempSync(join(tmpdir(), "ravi-anchor-"));
  dirs.push(home);
  if (anchor !== undefined)
    writeFileSync(operatorAnchorFile(home, PLATFORM), typeof anchor === "string" ? anchor : JSON.stringify(anchor), {
      mode,
    });
  return home;
}

describe("B2: the trust anchor's fingerprint (format shared with the key generator and the signer)", () => {
  test("SHA-256 of the 32 raw key bytes, lowercase hex, and 8 groups of 8", () => {
    expect(publicKeyFingerprint(KEY)).toEqual({ hex: FINGERPRINT, grouped: FINGERPRINT.match(/.{8}/g)!.join(" ") });
    expect(publicKeyFingerprint(KEY).grouped.split(" ")).toHaveLength(8);
  });

  test("the anchor file of the account gives its fingerprint and epoch; the notice is in Portuguese", () => {
    const home = accountHome({ publicKey: KEY, epoch: 7 });
    expect(anchorFileFingerprint(operatorAnchorFile(home, PLATFORM))).toEqual({
      hex: FINGERPRINT,
      grouped: publicKeyFingerprint(KEY).grouped,
      epoch: 7,
    });
    const notice = anchorNotice(home, PLATFORM);
    expect(notice.ok).toBe(true);
    expect(notice.text).toContain(`Âncora de confiança: impressão digital ${FINGERPRINT}`);
    expect(notice.text).toContain("confira com a que você anotou ao gerar a chave");
    expect(notice.text).toContain(publicKeyFingerprint(KEY).grouped);
    expect(notice.text).toContain("época 7");
  });

  test("an anchor that is missing, unsafe, malformed or without a valid key refuses, with nothing done", () => {
    for (const home of [
      accountHome(undefined),
      accountHome({ publicKey: KEY, epoch: 7 }, 0o644),
      accountHome("{not json"),
      accountHome({ epoch: 7 }),
      accountHome({ publicKey: "zz".repeat(32), epoch: 7 }),
      accountHome({ publicKey: KEY, epoch: 0 }),
      null,
    ]) {
      const notice = anchorNotice(home, PLATFORM);
      expect(notice.ok).toBe(false);
      expect(notice.text).toContain("não consegui ler a âncora de confiança");
      expect(notice.text).toContain("Nada foi mudado");
      expect(notice.text).not.toContain("impressão digital");
    }
  });
});

describe("B2: R's gate: --next and --stable refuse on an unreadable anchor; --recover warns and goes on", () => {
  const gate = (home: string | null, onUnreadable: "refuse" | "warn") => {
    const printed: string[] = [];
    let exited = null as number | null;
    try {
      anchorGate(
        home,
        onUnreadable,
        {
          print: (text) => printed.push(text),
          exit: (code) => {
            exited = code;
            throw new Error("exit");
          },
        },
        PLATFORM,
      );
    } catch (error) {
      if ((error as Error).message !== "exit") throw error;
    }
    return { printed: printed.join("\n"), exited };
  };
  const unreadable = () => [
    accountHome(undefined),
    accountHome("{not json"),
    accountHome({ publicKey: KEY, epoch: 7 }, 0o644),
    accountHome({ epoch: 7 }),
  ];
  test("which entries refuse and which warn", () => {
    expect(anchorPolicyFor("--next")).toBe("refuse");
    expect(anchorPolicyFor("--stable")).toBe("refuse");
    expect(anchorPolicyFor("--recover")).toBe("warn");
  });
  test("a readable anchor: the fingerprint is printed and R goes on, in every entry", () => {
    for (const mode of ["refuse", "warn"] as const) {
      const { printed, exited } = gate(accountHome({ publicKey: KEY, epoch: 7 }), mode);
      expect(printed).toContain(FINGERPRINT);
      expect(exited).toBeNull();
    }
  });
  test("--next/--stable: an unreadable anchor prints the refusal and R exits 1 before anything else", () => {
    for (const home of unreadable()) {
      const { printed, exited } = gate(home, "refuse");
      expect(printed).toContain("não consegui ler a âncora de confiança");
      expect(exited).toBe(1);
    }
  });
  test("--recover: a missing, unreadable or loosely-moded anchor only warns, and the recovery goes on", () => {
    for (const home of unreadable()) {
      const { printed, exited } = gate(home, anchorPolicyFor("--recover"));
      expect(printed).toContain(ANCHOR_RECOVERY_WARNING);
      expect(printed).not.toContain("impressão digital");
      expect(exited).toBeNull();
    }
  });
});
