// The golden of how the marks a turn is issued with are READ by the code that decides on them (PR 1b-3b of the permission
// source): who carries the owner's authority, whether a relay is narrowed, the state and chat of the contact overlay. For a
// table of metadata, every reader's answer, taken (in the commit before the readers existed) from the expressions as they
// were written inline in the consumers (the bash hook, the cron guard, the org-tag guard, the runtime lease and env, the
// audit-provenance readers), and kept byte for byte by the change that moved them. A byte of difference is a guard that now reads
// a mark differently: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bindableOverlayChat,
  carriesOwnerAuthority,
  isNarrowedRelay,
  isOverlayActive,
  isOverlayLifted,
  narrowedRelayMark,
  overlayChatRef,
  ownerContactOfTurn,
} from "./issued-marks.js";

/** A key part that tells `true` from `"true"` and `undefined` from `"undefined"`: two rows must never share a key. */
const k = (v: unknown): string => (v === undefined ? "undefined" : JSON.stringify(v));

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "issued-marks.golden.json");

type Metadata = Record<string, unknown> | null | undefined;

const READERS = {
  carriesOwnerAuthority,
  ownerContactOfTurn,
  isNarrowedRelay,
  isOverlayLifted,
  isOverlayActive,
  bindableOverlayChat: (metadata: Metadata, includeLifted: boolean) => bindableOverlayChat(metadata, { includeLifted }),
  overlayChatRef,
};

const OWNER = [undefined, "contact:c1", "contact:", "x", 5] as const;
const NARROWING = [undefined, true, false, "true"] as const;
const OVERLAY = [undefined, "active", "lifted", "inactive", 5] as const;
const CHAT = [undefined, "chat:abc", "abc", "", "chat:", 5] as const;
const MODE = [undefined, "user-overlay", "invoke-only"] as const;

function table(): Record<string, Metadata> {
  const rows: Record<string, Metadata> = { null: null, undefined: undefined, empty: {} };
  for (const owner of OWNER)
    for (const narrowing of NARROWING)
      for (const overlay of OVERLAY)
        for (const chat of CHAT)
          for (const mode of MODE) {
            const metadata: Record<string, unknown> = {
              ...(owner === undefined ? {} : { ownerAuthority: owner }),
              ...(narrowing === undefined ? {} : { relayNarrowing: narrowing }),
              ...(overlay === undefined ? {} : { userOverlay: overlay }),
              ...(chat === undefined ? {} : { userOverlayChat: chat }),
              ...(mode === undefined ? {} : { actorAuthorizationMode: mode }),
            };
            rows[`owner:${k(owner)} relay:${k(narrowing)} overlay:${k(overlay)} chat:${k(chat)} mode:${k(mode)}`] =
              metadata;
          }
  return rows;
}

function answers(metadata: Metadata) {
  return {
    carriesOwnerAuthority: READERS.carriesOwnerAuthority(metadata),
    // The label keeps the name the fixture was taken under; the reader is called `ownerContactOfTurn`.
    ownerAuthorityContactId: READERS.ownerContactOfTurn(metadata) ?? null,
    isNarrowedRelay: READERS.isNarrowedRelay(metadata),
    isOverlayLifted: READERS.isOverlayLifted(metadata),
    isOverlayActive: READERS.isOverlayActive(metadata),
    bindableOverlayChat: READERS.bindableOverlayChat(metadata, false) ?? null,
    bindableOverlayChatIncludingLifted: READERS.bindableOverlayChat(metadata, true) ?? null,
    overlayChatRef: READERS.overlayChatRef(metadata) ?? null,
  };
}

describe("how the marks a turn is issued with are read (golden)", () => {
  it("matches the golden for every combination of marks", () => {
    const results: Record<string, unknown> = {};
    for (const [name, metadata] of Object.entries(table())) results[name] = answers(metadata);
    const text = `${JSON.stringify(results, null, 1)}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_PATH, text);
      return;
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(text).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });
});

describe("the writer pairs with its reader", () => {
  it("stamps exactly the mark isNarrowedRelay reads, and nothing else", () => {
    expect(narrowedRelayMark()).toEqual({ relayNarrowing: true });
    expect(isNarrowedRelay(narrowedRelayMark())).toBe(true);
    expect(isNarrowedRelay({})).toBe(false);
  });
});
