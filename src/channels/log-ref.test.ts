import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logRef } from "./log-ref.js";
import { shadowHmacKey } from "./shadow.js";

// Fake numbers, LIDs and keys only: the repository is public.
const NUMBER = "5500000000001";
const LID = "100000000000001";
const KEY_A = Buffer.alloc(32, 7);
const KEY_B = Buffer.alloc(32, 9);

describe("logRef: the reference a message-path log line uses for a person or a session", () => {
  it("is stable: the same number, LID, group and session key are the same reference every time", () => {
    for (const value of [NUMBER, `${LID}@lid`, "120363000000000001@g.us", `agent:main:dm:${NUMBER}`]) {
      expect(logRef(value, KEY_A)).toBe(logRef(value, KEY_A));
    }
  });

  it("names a JID and its bare number as one reference, and a device suffix as the same person", () => {
    const bare = logRef(NUMBER, KEY_A);
    expect(logRef(`${NUMBER}@s.whatsapp.net`, KEY_A)).toBe(bare);
    expect(logRef(`${NUMBER}:12@s.whatsapp.net`, KEY_A)).toBe(bare);
    expect(logRef(`+${NUMBER}`, KEY_A)).toBe(bare);
    expect(logRef(`${LID}@lid`, KEY_A)).toBe(logRef(`lid:${LID}`, KEY_A));
  });

  it("tells the kinds apart by prefix, and a LID is not the number", () => {
    expect(logRef(NUMBER, KEY_A)).toMatch(/^pn_[0-9a-f]{10}$/);
    expect(logRef(`${LID}@lid`, KEY_A)).toMatch(/^lid_[0-9a-f]{10}$/);
    expect(logRef("120363000000000001@g.us", KEY_A)).toMatch(/^grp_[0-9a-f]{10}$/);
    expect(logRef(`agent:main:dm:${NUMBER}`, KEY_A)).toMatch(/^sess_[0-9a-f]{10}$/);
    expect(logRef("U0000000001", KEY_A)).toMatch(/^id_[0-9a-f]{10}$/);
    expect(logRef(LID, KEY_A)).not.toBe(logRef(`${LID}@lid`, KEY_A));
    expect(logRef(`agent:main:dm:${NUMBER}`, KEY_A)).not.toBe(logRef(`agent:main:dm:${LID}`, KEY_A));
  });

  it("never prints the value it stands for", () => {
    for (const value of [NUMBER, `${LID}@lid`, `agent:main:dm:${NUMBER}`]) {
      const ref = logRef(value, KEY_A);
      expect(ref).not.toContain(NUMBER);
      expect(ref).not.toContain(LID);
    }
    expect(logRef(null)).toBe("none");
    expect(logRef(undefined)).toBe("none");
    expect(logRef("")).toBe("none");
  });

  it("is keyed: it differs between two keys, and a plain hash of the number does not give it back", () => {
    expect(logRef(NUMBER, KEY_A)).not.toBe(logRef(NUMBER, KEY_B));
    // The whole point of the key: a phone number has a small space, so anyone holding a log could hash every number of a
    // country and read the table. None of the plain digests a reader could try matches the reference.
    const ref = logRef(NUMBER, KEY_A);
    const digits = ref.slice("pn_".length);
    const guesses = [
      NUMBER,
      `${NUMBER}@s.whatsapp.net`,
      `pn\0${NUMBER}`,
      `ravi.logref.v1\0pn\0${NUMBER}`,
      `ravi.logref.v1${NUMBER}`,
    ];
    for (const guess of guesses) {
      for (const algorithm of ["sha256", "sha1", "md5"] as const) {
        expect(createHash(algorithm).update(guess).digest("hex").slice(0, 10)).not.toBe(digits);
      }
    }
  });

  it("reads the installation key from the state directory when none is given, in a 0600 file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-logref-"));
    const previous = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = dir;
    try {
      const first = logRef(NUMBER);
      expect(first).toBe(logRef(NUMBER));
      expect(first).toBe(logRef(NUMBER, shadowHmacKey(dir)));
      const keyFile = join(dir, "channels", "shadow-hmac.key");
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
      // The same file, so the runner and the daemon (two processes) name the same person the same way.
      expect(readFileSync(keyFile).length).toBeGreaterThanOrEqual(32);
    } finally {
      if (previous === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never fails the message path and never falls back to a hash without the key", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-logref-"));
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "x");
    const previous = process.env.RAVI_STATE_DIR;
    // A state directory that cannot be created: the key cannot be read.
    process.env.RAVI_STATE_DIR = join(blocker, "state");
    try {
      expect(logRef(NUMBER)).toBe("ref_unavailable");
    } finally {
      if (previous === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Every log call of the message path, found in the source: the text of the call's arguments, from `log.<level>(` to its
 * closing parenthesis. A site that logs a raw number, JID or session key instead of `logRef(...)` fails here even when the
 * full-loop test never reaches that branch (a closed group, a pairing DM, a subscription jump).
 */
function logCalls(file: string): Array<{ readonly line: number; readonly text: string }> {
  const source = readFileSync(join(import.meta.dir, file), "utf8");
  const calls: Array<{ line: number; text: string }> = [];
  const start = /\blog\.(?:info|warn|error|debug)\(/g;
  for (let match = start.exec(source); match; match = start.exec(source)) {
    let depth = 1;
    let index = match.index + match[0].length;
    for (; index < source.length && depth > 0; index++) {
      const char = source[index];
      if (char === "(") depth++;
      else if (char === ")") depth--;
    }
    calls.push({ line: source.slice(0, match.index).split("\n").length, text: source.slice(match.index, index) });
  }
  return calls;
}

/** A value that is, or is built from, a number, a JID or a session key. */
const RAW_IDENTITY =
  /\b(?:senderPhone|routePhone|chatJid|checkId|landingSessionKey|dbSessionKey)\b|[sS]essionKey|\.session\.key|receipt\.sessionKey/;

describe("the message path logs no raw number, JID or session key", () => {
  for (const file of [
    "whatsapp/semantics/inbound-route.ts",
    "backend.ts",
    "whatsapp/neutral-dispatcher.ts",
    "../runtime/session-launcher.ts",
  ]) {
    it(`${file}: every log call names them through logRef`, () => {
      const offenders: string[] = [];
      for (const call of logCalls(file)) {
        // What is inside `logRef(...)` is the argument of the formatter, not a field the line prints.
        const printed = call.text.replace(/logRef\([^()]*\)/g, "logRef()");
        if (RAW_IDENTITY.test(printed)) offenders.push(`${file}:${call.line}`);
      }
      expect(offenders).toEqual([]);
    });
  }

  it("the runtime logs the length of an answer, never its text", () => {
    const calls = logCalls("../runtime/host-event-loop.ts").filter((call) => call.text.includes('"Assistant message"'));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain("answerChars: messageText.length");
    expect(calls[0]!.text).not.toMatch(/\btext:|\.slice\(/);
  });
});
