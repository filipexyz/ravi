// The golden of four more decisions that read the marks a turn is issued with, taken from the expressions as they were written
// inline in the consumers (PR 1b-3b of the permission source, after the review that found them outside the ratchet): whether a
// turn is narrowed to a contact's chat grants (bash hook, Omie identity, scope), whether a turn carries a narrowing of its own
// capabilities (bash hook), whether the identity an issued turn ran with still holds now (the runtime lease), and what a derived
// context keeps of its parent's limits (the registry). The fixture is taken before the readers exist and kept byte for byte by
// the change that moves them. A byte of difference is a guard that now reads a mark differently: stop and read it, never edit
// the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "issued-marks-decisions.golden.json");

type Metadata = Record<string, unknown> | null | undefined;

/** The expressions as they were inline in the consumers, copied verbatim (the oracle of the golden). */
const READERS = {
  // bash/hook.ts isUserOverlayTurn; apps/omie-orders/identity.ts contactGoverned; permissions/scope.ts
  isOverlayTurn: (metadata: Metadata) => metadata?.actorAuthorizationMode === "user-overlay",
  // bash/hook.ts hasTurnCapabilityNarrowing
  hasTurnCapabilityNarrowing: (metadata: Metadata) => {
    if (metadata?.relayNarrowing === true) return true;
    const count = metadata?.turnCapabilityCount;
    if (typeof count === "number" && count > 0) return true;
    return Array.isArray(metadata?.turnCapabilities) && (metadata.turnCapabilities as unknown[]).length > 0;
  },
  // runtime/runtime-request-context.ts, the lease: the identity an issued turn ran with, against the one derived now
  issuedIdentityStillHolds: (issued: Metadata, current: Record<string, unknown>) => {
    const identityFields = ["actorPrincipal", "actorResolution", "actorAuthorizationMode", "agentIdentityPrincipal"];
    const liftedSinceIssued = issued?.actorAuthorizationMode === "user-overlay" && current?.userOverlay === "lifted";
    return identityFields.every(
      (field) => current[field] === issued?.[field] || (field === "actorAuthorizationMode" && liftedSinceIssued),
    );
  },
  // runtime/context-registry.ts: what a derived context drops of the limits the caller supplied, before the parent's are put back
  withoutCallerSuppliedTurnLimits: (derived: Record<string, unknown>) => {
    const out = { ...derived };
    for (const key of ["actorBreakGlassWithheld", "relayNarrowing", "relayCallerUnrestricted", "userOverlayChat"])
      delete out[key];
    if (out.actorAuthorizationMode === "user-overlay") delete out.actorAuthorizationMode;
    return out;
  },
};

const MODE = [undefined, "user-overlay", "invoke-only", "console-bridge", 5] as const;
const NARROWING = [undefined, true, false, "true"] as const;
const COUNT = [undefined, 0, 2, "3", Number.NaN] as const;
const CAPS = [undefined, [], [{ permission: "read", objectType: "task", objectId: "t1" }], "x"] as const;

function narrowingTable(): Record<string, Metadata> {
  const rows: Record<string, Metadata> = { null: null, undefined: undefined, empty: {} };
  for (const mode of MODE)
    for (const narrowing of NARROWING)
      for (const count of COUNT)
        for (const caps of CAPS) {
          const metadata: Record<string, unknown> = {
            ...(mode === undefined ? {} : { actorAuthorizationMode: mode }),
            ...(narrowing === undefined ? {} : { relayNarrowing: narrowing }),
            ...(count === undefined ? {} : { turnCapabilityCount: count }),
            ...(caps === undefined ? {} : { turnCapabilities: caps }),
          };
          rows[
            `mode:${String(mode)} relay:${String(narrowing)} count:${String(count)} caps:${caps === undefined ? "-" : JSON.stringify(caps)}`
          ] = metadata;
        }
  return rows;
}

const ISSUED_MODES = [undefined, "user-overlay", "invoke-only"] as const;
const RESOLUTION = ["resolved", "missing_contact"] as const;
const IDENTITY = ["agent-identity:x", "agent-identity:y"] as const;
const LIFT = [undefined, "lifted", "active"] as const;

function identityPairs(): Array<[string, Metadata, Record<string, unknown>]> {
  const states: Array<Record<string, unknown>> = [];
  for (const mode of ISSUED_MODES)
    for (const resolution of RESOLUTION)
      for (const identity of IDENTITY)
        states.push({
          actorPrincipal: "contact:c1",
          actorResolution: resolution,
          agentIdentityPrincipal: identity,
          ...(mode === undefined ? {} : { actorAuthorizationMode: mode }),
        });
  const pairs: Array<[string, Metadata, Record<string, unknown>]> = [];
  for (const [i, issued] of states.entries()) {
    for (const [j, current] of states.entries()) {
      for (const lift of LIFT) {
        pairs.push([
          `issued:${i} current:${j} lift:${String(lift)}`,
          issued,
          { ...current, ...(lift ? { userOverlay: lift } : {}) },
        ]);
      }
    }
  }
  return pairs;
}

function derivedTable(): Record<string, Record<string, unknown>> {
  const rows: Record<string, Record<string, unknown>> = { empty: {} };
  for (const mode of MODE)
    for (const withheld of [undefined, [], ["admin:system:*"]] as const)
      for (const narrowing of NARROWING)
        for (const chat of [undefined, "chat:one"] as const) {
          rows[
            `mode:${String(mode)} withheld:${JSON.stringify(withheld)} relay:${String(narrowing)} chat:${String(chat)}`
          ] = {
            keep: "this",
            ...(mode === undefined ? {} : { actorAuthorizationMode: mode }),
            ...(withheld === undefined ? {} : { actorBreakGlassWithheld: withheld }),
            ...(narrowing === undefined ? {} : { relayNarrowing: narrowing, relayCallerUnrestricted: narrowing }),
            ...(chat === undefined ? {} : { userOverlayChat: chat }),
          };
        }
  return rows;
}

describe("how the issued marks are read by four more decisions (golden)", () => {
  it("matches the golden", () => {
    const results: Record<string, Record<string, unknown>> = {
      overlayTurnAndNarrowing: {},
      issuedIdentityStillHolds: {},
      withoutCallerSuppliedTurnLimits: {},
    };
    for (const [name, metadata] of Object.entries(narrowingTable())) {
      results.overlayTurnAndNarrowing![name] = {
        isOverlayTurn: READERS.isOverlayTurn(metadata),
        hasTurnCapabilityNarrowing: READERS.hasTurnCapabilityNarrowing(metadata),
      };
    }
    for (const [name, issued, current] of identityPairs()) {
      results.issuedIdentityStillHolds![name] = READERS.issuedIdentityStillHolds(issued, current);
    }
    for (const [name, derived] of Object.entries(derivedTable())) {
      results.withoutCallerSuppliedTurnLimits![name] = READERS.withoutCallerSuppliedTurnLimits(derived);
    }
    const text = `${JSON.stringify(results, null, 1)}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_PATH, text);
      return;
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(text).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });
});
