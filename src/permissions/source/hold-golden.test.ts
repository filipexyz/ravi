// The golden of "is this turn held below the agent?": for every combination of the marks a turn is issued with, the
// four answers (held below the agent, break-glass limited, relay held, and why automation may not be written), taken
// from the code as it is (PR 1b-1 of the permission source) and kept byte for byte by the change that moves the
// predicates behind the source. A byte of difference is a turn that was held and is not, or the reverse: stop and read
// it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isActorBreakGlassLimitedContext, isRelayHeldBelowAgent, isTurnHeldBelowAgent } from "./hold.js";
import { automationHoldCause } from "../user-overlay-automation.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "hold.golden.json");

type Capability = { permission: string; objectType: string; objectId: string };

const RELAY_NARROWING = [undefined, true] as const;
const RELAY_UNRESTRICTED = [undefined, true] as const;
const WITHHELD = [undefined, [], ["admin:system:*"]] as const;
const MODE = [undefined, "invoke-only", "user-overlay"] as const;
const CAPABILITIES: ReadonlyArray<{ name: string; capabilities: Capability[] | undefined }> = [
  { name: "no-capabilities", capabilities: undefined },
  { name: "deny-admin-system", capabilities: [{ permission: "deny_admin", objectType: "system", objectId: "*" }] },
  {
    name: "deny-execute-executable",
    capabilities: [{ permission: "deny_execute", objectType: "executable", objectId: "*" }],
  },
  { name: "deny-admin-elsewhere", capabilities: [{ permission: "deny_admin", objectType: "system", objectId: "one" }] },
  {
    name: "deny-execute-elsewhere",
    capabilities: [{ permission: "deny_execute", objectType: "executable", objectId: "one" }],
  },
  {
    name: "deny-execute-on-system",
    capabilities: [{ permission: "deny_execute", objectType: "system", objectId: "*" }],
  },
];

function answers(context: Parameters<typeof isTurnHeldBelowAgent>[0]) {
  return {
    held: isTurnHeldBelowAgent(context),
    breakGlassLimited: isActorBreakGlassLimitedContext(context),
    relayHeld: isRelayHeldBelowAgent(context?.metadata),
    automationHold: automationHoldCause(context),
  };
}

describe("is this turn held below the agent (golden)", () => {
  it("matches the golden for every combination of marks", () => {
    const results: Record<string, unknown> = {
      "no-context": answers(null),
      "context-without-metadata": answers({}),
    };
    for (const relayNarrowing of RELAY_NARROWING)
      for (const unrestricted of RELAY_UNRESTRICTED)
        for (const withheld of WITHHELD)
          for (const mode of MODE)
            for (const caps of CAPABILITIES) {
              const metadata: Record<string, unknown> = {
                ...(relayNarrowing === undefined ? {} : { relayNarrowing }),
                ...(unrestricted === undefined ? {} : { relayCallerUnrestricted: unrestricted }),
                ...(withheld === undefined ? {} : { actorBreakGlassWithheld: withheld }),
                ...(mode === undefined ? {} : { actorAuthorizationMode: mode }),
              };
              const name = [
                `relay:${relayNarrowing ?? "-"}`,
                `unrestricted:${unrestricted ?? "-"}`,
                `withheld:${withheld === undefined ? "-" : withheld.join("+") || "empty"}`,
                `mode:${mode ?? "-"}`,
                caps.name,
              ].join(" ");
              results[name] = answers({ metadata, ...(caps.capabilities ? { capabilities: caps.capabilities } : {}) });
            }
    // A relay narrowing that is not the boolean true, and a stamp that is not the boolean true, count as neither.
    results["relay-narrowing-as-string"] = answers({ metadata: { relayNarrowing: "true" } });
    results["unrestricted-as-string"] = answers({
      metadata: { relayNarrowing: true, relayCallerUnrestricted: "true" },
    });

    const text = `${JSON.stringify(results, null, 1)}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_PATH, text);
      return;
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(text).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });
});
