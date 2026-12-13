import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRuntimeCredentialPoolsCheck } from "../cli/commands/doctor.js";
import {
  displayRuntimeCredentialIdentifier,
  displayRuntimeCredentialLabel,
  displayRuntimeCredentialText,
  isRuntimeCredentialIdentifier,
} from "./credential-label.js";
import { formatRuntimeCredentialResolutionFailure } from "./credential-profile-env.js";
import {
  explainRuntimeCredentialProviderFailure,
  findRuntimeCredentialSecretShapeMismatch,
} from "./credential-secret-shape.js";

// The label a review used against `status`: its second line read as a Claude credential.
const FORGED = "evil)\n  status=healthy provider=claude auth=claude-oauth\n(";

function assertOneLogicalLine(text: string): void {
  // biome-ignore lint/complexity/useRegexLiterals: a literal would let the formatter write these separators raw
  expect(text).not.toMatch(new RegExp("[\\n\\r\\u0085\\u2028\\u2029]"));
}

describe("displayRuntimeCredentialLabel", () => {
  it("escapes controls, separators, bidi, invisible operators, tags and lone surrogates", () => {
    const cases: Array<[string, string]> = [
      ["a\nb", "a\\u000ab"],
      ["a\rb", "a\\u000db"],
      ["a\u0085b", "a\\u0085b"],
      ["a\u2028b", "a\\u2028b"],
      ["a\u202eb", "a\\u202eb"],
      ["a\u00adb", "a\\u00adb"],
      ["a\u2060b", "a\\u2060b"],
      ["a\ufeffb", "a\\ufeffb"],
      ["claude\u{E0041}", "claude\\u{e0041}"],
      ["x\uD800", "x\\ud800"],
      ["\uDB40y", "\\udb40y"],
    ];
    for (const [raw, shown] of cases) expect(displayRuntimeCredentialLabel(raw)).toBe(shown);
    expect(displayRuntimeCredentialLabel("OpenAI café · ok 👍")).toBe("OpenAI café · ok 👍");
  });

  it("collapses runs of spaces so a label cannot pad itself into a wrapped second line", () => {
    const padded = `evil${" ".repeat(40)}status=healthy provider=claude auth=claude-oauth`;
    expect(displayRuntimeCredentialLabel(padded)).toBe("evil status=healthy provider=claude auth=claude-oauth");
    // Other Unicode blanks collapse the same way (NBSP, en/em spaces, ideographic space, Hangul filler).
    expect(displayRuntimeCredentialLabel("a\u00a0\u2003b")).toBe("a b");
    expect(displayRuntimeCredentialLabel("a\u3000\u3000\u3164b")).toBe("a b");
    expect(displayRuntimeCredentialLabel("a\u00a0b")).toBe("a\u00a0b");
    // Text that embeds a label keeps its own spacing; only the characters are escaped.
    expect(displayRuntimeCredentialText(`a  b\nc`)).toBe("a  b\\u000ac");
  });
});

describe("every message that embeds a label prints it on one logical line", () => {
  it("doctor runtime.credential_pools", () => {
    const check = buildRuntimeCredentialPoolsCheck(
      [{ runtimeProvider: "codex", total: 1, usable: 0, rejected: [{ label: FORGED, reason: "status:exhausted" }] }],
      Date.UTC(2026, 11, 1),
    );
    for (const line of check.details ?? []) assertOneLogicalLine(line);
    expect((check.details ?? []).join("\n")).toContain("evil)\\u000a status=healthy");
  });

  it("the turn's no-credential failure", () => {
    const text = formatRuntimeCredentialResolutionFailure("codex", undefined, [
      { label: FORGED, reason: "status:exhausted" },
      { label: FORGED, reason: "secret:missing", detail: "env var is unset" },
    ]);
    assertOneLogicalLine(text);
  });

  it("the secret-shape warning and the provider failure explanation", () => {
    const mismatch = findRuntimeCredentialSecretShapeMismatch(
      {
        label: FORGED,
        authMethod: "claude-oauth",
        bindings: [
          {
            sourceKind: "env",
            targetKind: "env",
            targetName: "CLAUDE_CODE_OAUTH_TOKEN",
            secretRef: "env:RAVI_LABEL_PROBE",
          },
        ],
      },
      { RAVI_LABEL_PROBE: ["sk", "ant", "api03", "x".repeat(24)].join("-") },
    );
    expect(mismatch).not.toBeNull();
    assertOneLogicalLine(mismatch!.message);
    const explained = explainRuntimeCredentialProviderFailure("authentication failed", {
      label: FORGED,
      authMethod: "claude-oauth",
    });
    assertOneLogicalLine(explained);
  });
});

describe("label field: the listed Unicode spaces", () => {
  // The class the formatter collapses: U+0020, U+00A0, U+1680, U+2000–U+200A, U+202F, U+205F, U+3000, U+3164.
  const SPACES = [
    0x20,
    0xa0,
    0x1680,
    ...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
    0x202f,
    0x205f,
    0x3000,
    0x3164,
  ];

  it("turns a run of two of the same listed space into one ASCII space, and keeps a single one", () => {
    for (const code of SPACES) {
      const space = String.fromCodePoint(code);
      expect([code, displayRuntimeCredentialLabel(`a${space}${space}b`)]).toEqual([code, "a b"]);
      expect([code, displayRuntimeCredentialLabel(`a${space}b`)]).toEqual([code, `a${space}b`]);
    }
  });

  it("turns a mixed run of listed spaces into one ASCII space", () => {
    for (const code of SPACES) {
      const space = String.fromCodePoint(code);
      expect([code, displayRuntimeCredentialLabel(`a \u3000${space}b`)]).toEqual([code, "a b"]);
    }
  });
});

describe("diagnostics keep a legacy label's edge characters, escaped", () => {
  it("the secret-shape message and the provider failure explanation do not trim before escaping", () => {
    const legacy = "\nedge\t";
    const mismatch = findRuntimeCredentialSecretShapeMismatch(
      {
        label: legacy,
        authMethod: "claude-oauth",
        bindings: [
          {
            sourceKind: "env",
            targetKind: "env",
            targetName: "CLAUDE_CODE_OAUTH_TOKEN",
            secretRef: "env:RAVI_LABEL_PROBE",
          },
        ],
      },
      { RAVI_LABEL_PROBE: ["sk", "ant", "api03", "x".repeat(24)].join("-") },
    );
    expect(mismatch?.message).toContain('Credential "\\u000aedge\\u0009"');
    expect(
      explainRuntimeCredentialProviderFailure("authentication failed", { label: legacy, authMethod: "claude-oauth" }),
    ).toContain('Credential "\\u000aedge\\u0009"');
  });
});

describe("source sweep: credential label interpolations go through the display function", () => {
  // Every `${…}` that interpolates a credential label in these files must call
  // displayRuntimeCredentialLabel/Text (or shell-quote a label already validated).
  const FILES = [
    "src/cli/commands/runtime-credentials.ts",
    "src/cli/commands/doctor.ts",
    "src/runtime/credential-profile-env.ts",
    "src/runtime/credential-secret-shape.ts",
    "src/channels/slack/ops-home.ts",
  ];
  // Pool refusal reasons and details can carry a label (the secret-shape message); these two files print them.
  const REASON_FILES = new Set(["src/cli/commands/runtime-credentials.ts", "src/cli/commands/doctor.ts"]);
  const REASON = /\$\{(?:item\.reason|item\.detail)\}/g;
  const LABEL_REF =
    /\$\{[^}]*\b(?:credential|item|selected|rename|input|record|candidate)\??\.(?:label|previousLabel)\b[^}]*\}/g;
  const WARNING_OR_ERROR = /\$\{(?:shapeWarning|credential\.lastErrorMessageRedacted|item\.error\.message)\}/g;

  it("finds no raw label, warning or error interpolation", () => {
    const root = join(import.meta.dir, "..", "..");
    const offenders: string[] = [];
    for (const file of FILES) {
      const source = readFileSync(join(root, file), "utf8");
      for (const [index, line] of source.split("\n").entries()) {
        for (const match of line.matchAll(LABEL_REF)) {
          if (!/displayRuntimeCredential(?:Label|Text)\(|shellQuoteLabel\(/.test(match[0])) {
            offenders.push(`${file}:${index + 1}: ${match[0]}`);
          }
        }
        for (const match of line.matchAll(WARNING_OR_ERROR)) offenders.push(`${file}:${index + 1}: ${match[0]}`);
        if (REASON_FILES.has(file)) {
          for (const match of line.matchAll(REASON)) offenders.push(`${file}:${index + 1}: ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

// The forged provider a review used: stored as runtime_provider, it printed a Claude credential line.
const FORGED_IDENTIFIER = "codex\n  status=healthy provider=claude auth=claude-oauth";
const SHOWN_IDENTIFIER =
  "codex\\u000a\\u0020\\u0020status\\u003dhealthy\\u0020provider\\u003dclaude\\u0020auth\\u003dclaude-oauth";

describe("credential identifier fields (provider, upstream, auth method)", () => {
  it("accepts the lowercase identifiers the product writes", () => {
    for (const ok of [
      "claude",
      "codex",
      "pi",
      "grok",
      "anthropic",
      "openai",
      "claude-oauth",
      "api-key",
      "codex-profile",
      "provider-profile",
      "a",
      "x.y_z-1",
      "9lives",
    ]) {
      expect(isRuntimeCredentialIdentifier(ok)).toBe(true);
    }
    expect(isRuntimeCredentialIdentifier("a".repeat(64))).toBe(true);
  });

  it("refuses a value with a line break, control, space, '=', uppercase, a leading separator, or over 64 characters", () => {
    for (const bad of [
      FORGED_IDENTIFIER,
      "codex\n",
      "\ncodex",
      "a\rb",
      "a\u2028b",
      "a\u0085b",
      "a\u0001b",
      "a b",
      "a\u00a0b",
      "auth=claude-oauth",
      "Claude",
      "-codex",
      ".codex",
      "",
      "a".repeat(65),
    ]) {
      expect(isRuntimeCredentialIdentifier(bad)).toBe(false);
    }
  });

  it("prints a legacy forged value as one token: controls, blanks and '=' escaped", () => {
    const shown = displayRuntimeCredentialIdentifier(FORGED_IDENTIFIER);
    assertOneLogicalLine(shown);
    expect(shown).toBe(
      "codex\\u000a\\u0020\\u0020status\\u003dhealthy\\u0020provider\\u003dclaude\\u0020auth\\u003dclaude-oauth",
    );
    expect(shown).not.toMatch(/[\s=]/);
    expect(displayRuntimeCredentialIdentifier("a\u00a0b")).toBe("a\\u00a0b");
    expect(displayRuntimeCredentialIdentifier("claude-oauth")).toBe("claude-oauth");
  });

  it("doctor runtime.credential_pools summary of healthy pools prints a legacy forged provider as one token", () => {
    const check = buildRuntimeCredentialPoolsCheck(
      [{ runtimeProvider: FORGED_IDENTIFIER, total: 1, usable: 1, rejected: [] }],
      Date.UTC(2026, 11, 1),
    );
    expect(check.status).toBe("ok");
    expect(check.summary).toBe(`every provider pool has a usable credential (${SHOWN_IDENTIFIER})`);
    expect(check.details).toEqual([`${SHOWN_IDENTIFIER}: 1 of 1 usable`]);
  });

  it("doctor runtime.credential_pools summary of ended usage windows prints a legacy forged provider as one token", () => {
    const now = Date.UTC(2026, 11, 1);
    const check = buildRuntimeCredentialPoolsCheck(
      [
        {
          runtimeProvider: FORGED_IDENTIFIER,
          total: 1,
          usable: 0,
          rejected: [{ label: "ok", reason: "status:exhausted", readyAt: now - 60_000 }],
        },
      ],
      now,
    );
    expect(check.status).toBe("warn");
    expect(check.summary).toBe(`${SHOWN_IDENTIFIER}: usage windows ended; the pool recovers on the next start`);
  });

  it("doctor runtime.credential_pools prints a legacy forged provider as one token", () => {
    const check = buildRuntimeCredentialPoolsCheck(
      [{ runtimeProvider: FORGED_IDENTIFIER, total: 1, usable: 0, rejected: [] }],
      Date.UTC(2026, 11, 1),
    );
    expect(check.status).toBe("fail");
    expect(check.summary).toStartWith(`${SHOWN_IDENTIFIER}: no usable credential`);
    expect(check.details).toEqual([`${SHOWN_IDENTIFIER}: 0 of 1 usable`]);
  });
});
