import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { classifyRuntimeCredentialFailure } from "./credential-classifier.js";
import { selectRuntimeCredential } from "./credential-pool.js";
import {
  createRuntimeCredential,
  getRuntimeCredential,
  listRuntimeCredentials,
  getRuntimeCredentialHealth,
  reconcileRuntimeCredentialSecretShapes,
  recordRuntimeCredentialFailure,
  recordRuntimeCredentialLimitPressure,
  recordRuntimeCredentialSuccess,
  RuntimeCredentialLabelError,
  displayRuntimeCredentialLabel,
  serializeRuntimeCredential,
} from "./credential-store.js";
import {
  previewRuntimeCredentialRename,
  renameRuntimeCredential,
  RuntimeCredentialRenameBlockedError,
  shellQuoteLabel,
} from "./credential-rename.js";
import { buildRuntimeCredentialSelectionKey } from "./credential-pool.js";
import type { RuntimeCredentialInput } from "./credential-types.js";

let stateDir: string | null = null;
let previousStateDir: string | undefined;
let previousSecret: string | undefined;

function credentialInput(id: string, label: string, priority: number): RuntimeCredentialInput {
  return {
    id,
    label,
    runtimeProvider: "codex",
    upstreamProvider: "openai",
    authMethod: "api-key",
    priority,
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "OPENAI_API_KEY",
        secretRef: "env:RAVI_TEST_OPENAI_KEY",
        sourceHint: "RAVI_TEST_OPENAI_KEY",
        sensitive: true,
        remoteForward: false,
      },
    ],
  };
}

/**
 * Clone a credential row `count` times with one INSERT ... SELECT (ids `${prefix}000`...), so a
 * pool beyond the 500-entry selection page can be built in milliseconds instead of 500 creates.
 * Bindings and health rows are not needed by the pool's selection.
 */
function cloneCredentialRows(
  templateId: string,
  options: { prefix: string; count: number; priority: number; updatedAtBase: number },
): void {
  const db = getDb();
  const columns = (db.prepare("PRAGMA table_info(runtime_credentials)").all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
  const select = columns
    .map((name) => {
      if (name === "id") return `'${options.prefix}' || printf('%03d', seq.n)`;
      if (name === "label") return `'${options.prefix} ' || seq.n`;
      if (name === "priority") return String(options.priority);
      if (name === "updated_at") return `${options.updatedAtBase} + seq.n`;
      return `tpl.${name}`;
    })
    .join(", ");
  db.prepare(
    `INSERT INTO runtime_credentials (${columns.join(", ")})
     WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
     SELECT ${select} FROM runtime_credentials tpl, seq WHERE tpl.id = ?`,
  ).run(options.count - 1, templateId);
}

describe("runtime credential store and pool", () => {
  beforeEach(async () => {
    previousStateDir = process.env.RAVI_STATE_DIR;
    previousSecret = process.env.RAVI_TEST_OPENAI_KEY;
    process.env.RAVI_TEST_OPENAI_KEY = "sk-test_actual_secret_value";
    stateDir = await createIsolatedRaviState("ravi-runtime-credential-store-");
  });

  afterEach(async () => {
    if (previousSecret === undefined) delete process.env.RAVI_TEST_OPENAI_KEY;
    else process.env.RAVI_TEST_OPENAI_KEY = previousSecret;
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    if (previousStateDir) process.env.RAVI_STATE_DIR = previousStateDir;
    previousStateDir = undefined;
  });

  it("marks an OAuth credential invalid when the bound secret is an API key", () => {
    const secret = "sk-ant-api03-fake-not-a-real-key";
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = secret;
    const credential = createRuntimeCredential({
      id: "rcred_oauth_api_key",
      label: "claude-oauth",
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      authMethod: "claude-oauth",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
          sourceHint: "CLAUDE_CODE_OAUTH_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    expect(credential.status).toBe("invalid");
    expect(credential.lastErrorCode).toBe("secret_shape_mismatch");
    expect(credential.lastErrorMessageRedacted).toContain('Credential "claude-oauth" (claude-oauth)');
    expect(credential.lastErrorMessageRedacted).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    const dumped = JSON.stringify(getDb().prepare("SELECT * FROM runtime_credentials WHERE id = ?").get(credential.id));
    expect(dumped).not.toContain(secret);
    if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
  });

  it("reconciles a healthy OAuth credential after the bound env becomes an API key", () => {
    const secret = "sk-ant-api03-fake-not-a-real-key";
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    createRuntimeCredential({
      id: "rcred_oauth_later",
      label: "claude-oauth",
      runtimeProvider: "claude",
      authMethod: "claude-oauth",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    expect(getRuntimeCredential("rcred_oauth_later")?.status).toBe("healthy");
    process.env.CLAUDE_CODE_OAUTH_TOKEN = secret;
    expect(reconcileRuntimeCredentialSecretShapes()).toBe(1);
    const reconciled = getRuntimeCredential("rcred_oauth_later");
    expect(reconciled?.status).toBe("invalid");
    expect(reconciled?.lastErrorMessageRedacted).toContain("(claude-oauth)");
    expect(JSON.stringify(reconciled)).not.toContain(secret);
    if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
  });

  it("stores credential metadata without persisting raw secret values", () => {
    const credential = createRuntimeCredential(credentialInput("rcred_secret_safe", "OpenAI primary", 10));
    const serialized = serializeRuntimeCredential(credential, { includeBindings: true });
    const dbDump = JSON.stringify({
      credentials: getDb().prepare("SELECT * FROM runtime_credentials").all(),
      bindings: getDb().prepare("SELECT * FROM runtime_credential_secret_bindings").all(),
    });

    expect(credential.bindings[0]?.secretRef).toBe("env:RAVI_TEST_OPENAI_KEY");
    expect(dbDump).not.toContain("sk-test_actual_secret_value");
    expect(JSON.stringify(serialized)).not.toContain("RAVI_TEST_OPENAI_KEY");
    expect(JSON.stringify(serialized)).not.toContain("sk-test_actual_secret_value");
  });

  it("selects the highest priority healthy same-provider credential and skips cooldown", () => {
    createRuntimeCredential(credentialInput("rcred_low", "OpenAI low", 1));
    createRuntimeCredential(credentialInput("rcred_high", "OpenAI high", 20));

    expect(
      selectRuntimeCredential({
        runtimeProvider: "codex",
        upstreamProvider: "openai",
      }).credential?.id,
    ).toBe("rcred_high");

    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      credentialId: "rcred_high",
      httpStatus: 429,
      headers: { "retry-after": "60" },
    });
    recordRuntimeCredentialFailure("rcred_high", signal, 1_000);

    const selected = selectRuntimeCredential({
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      now: 2_000,
    });
    expect(selected.credential?.id).toBe("rcred_low");
    expect(selected.rejected).toContainEqual({
      credentialId: "rcred_high",
      label: "OpenAI high",
      reason: "status:cooldown",
      detail: "credential health is cooldown",
    });
  });

  it("keeps weekly exhausted Claude credentials ineligible for later inputs", () => {
    createRuntimeCredential({
      ...credentialInput("rcred_weekly", "Claude weekly", 10),
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
    });
    const observed = Date.parse("2026-12-14T21:22:00Z");
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      now: observed,
      providerCode: "rate_limit",
      message: "You've hit your weekly limit · resets 10am (America/Sao_Paulo)",
    });
    const transition = recordRuntimeCredentialFailure("rcred_weekly", signal, observed);
    expect(transition.credential.status).toBe("exhausted");
    // The notice carries its reset, so the cooldown ends at that reset, not at a fixed 24 h.
    expect(signal.resetAt).toBe(Date.parse("2026-12-15T13:00:00Z"));
    expect(getRuntimeCredentialHealth("rcred_weekly")?.cooldownUntil).toBe(signal.resetAt);
    for (const now of [observed + 1_000, observed + 60_001, observed + 3_600_000, signal.resetAt! - 1]) {
      const selected = selectRuntimeCredential({ runtimeProvider: "claude", upstreamProvider: "anthropic", now });
      expect(selected.credential).toBeNull();
      expect(selected.rejected).toContainEqual({
        credentialId: "rcred_weekly",
        label: "Claude weekly",
        reason: "status:exhausted",
        detail: "credential health is exhausted",
      });
    }
  });

  it("records failure against the exact attempted credential only", () => {
    createRuntimeCredential(credentialInput("rcred_failed", "Failed slot", 10));
    createRuntimeCredential(credentialInput("rcred_healthy", "Healthy slot", 10));

    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      credentialId: "rcred_failed",
      httpStatus: 401,
      message: "Invalid API key",
    });
    const transition = recordRuntimeCredentialFailure("rcred_failed", signal, 5_000);

    expect(transition.credential.status).toBe("invalid");
    expect(transition.health.lastFailureKind).toBe("auth_invalid");
    expect(getRuntimeCredential("rcred_failed")?.status).toBe("invalid");
    expect(getRuntimeCredential("rcred_healthy")?.status).toBe("healthy");
    expect(getRuntimeCredentialHealth("rcred_healthy")?.lastFailureKind).toBeUndefined();
  });

  it("clears stale credential error fields after a successful turn", () => {
    createRuntimeCredential(credentialInput("rcred_recovered", "Recovered slot", 10));
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      credentialId: "rcred_recovered",
      httpStatus: 401,
      message: "Invalid API key",
    });
    recordRuntimeCredentialFailure("rcred_recovered", signal, 5_000);

    const failed = getRuntimeCredential("rcred_recovered");
    expect(failed?.status).toBe("invalid");
    expect(failed?.lastErrorReason).toBe("auth_invalid");
    expect(failed?.lastErrorMessageRedacted).toBe("Invalid API key");

    const transition = recordRuntimeCredentialSuccess("rcred_recovered", 10_000);
    const serialized = serializeRuntimeCredential(transition.credential);

    expect(transition.credential.status).toBe("healthy");
    expect(transition.credential.lastErrorCode).toBeUndefined();
    expect(transition.credential.lastErrorReason).toBeUndefined();
    expect(transition.credential.lastErrorMessageRedacted).toBeUndefined();
    expect(serialized.lastErrorCode).toBeNull();
    expect(serialized.lastErrorReason).toBeNull();
    expect(serialized.lastErrorMessageRedacted).toBeNull();
  });

  it("records near-limit pressure without preserving stale hard-failure health", () => {
    createRuntimeCredential(credentialInput("rcred_pressure", "Pressure slot", 10));
    const authFailure = classifyRuntimeCredentialFailure({
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      credentialId: "rcred_pressure",
      httpStatus: 401,
      message: "Invalid API key",
    });
    recordRuntimeCredentialFailure("rcred_pressure", authFailure, 5_000);
    expect(getRuntimeCredentialHealth("rcred_pressure")?.lastFailureKind).toBe("auth_invalid");

    const pressure = classifyRuntimeCredentialFailure({
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      credentialId: "rcred_pressure",
      httpStatus: 429,
      headers: {
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "5",
        "retry-after": "10",
      },
    });
    const transition = recordRuntimeCredentialLimitPressure("rcred_pressure", pressure, 10_000);

    expect(transition.credential.status).toBe("cooldown");
    expect(transition.credential.lastErrorReason).toBe("near_limit");
    expect(transition.health.lastFailureKind).toBeUndefined();
    expect(transition.health.lastFailureConfidence).toBeUndefined();
    expect(transition.health.consecutiveFailures).toBe(0);
  });

  describe("label characters", () => {
    const UNSAFE = [
      "a\nb",
      "a\rb",
      "a\u2028b",
      "a\u2029b",
      "a\u0085b",
      "a\u0001b",
      "a\u001fb",
      "a\u007fb",
      "a\u202eb",
      "a\u2066b",
      "a\u200bb",
      "a\ufeffb",
    ];

    it("refuses a control, separator or bidi character on create, and writes nothing", () => {
      for (const bad of UNSAFE) {
        expect(() => createRuntimeCredential(credentialInput("rcred_bad", bad, 1))).toThrow(
          RuntimeCredentialLabelError,
        );
        expect(() => createRuntimeCredential(credentialInput("rcred_bad", bad, 1))).toThrow(/control characters/);
      }
      // Lone surrogates: SQLite would store an empty or invisible label.
      for (const bad of ["x\uD800", "claude\uDB40A", "\uDC00", "a\u00adb", "a\u2060b", "claude\u{E0041}"]) {
        expect(() => createRuntimeCredential(credentialInput("rcred_bad", bad, 1))).toThrow(
          RuntimeCredentialLabelError,
        );
      }
      expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
      expect(createRuntimeCredential(credentialInput("rcred_ok", "OpenAI café · ok", 1)).label).toBe(
        "OpenAI café · ok",
      );
    });

    it("refuses it through provider setup too, since setup creates by label", async () => {
      const { upsertRuntimeCredential } = await import("./provider-auth-setup.js");
      expect(() => upsertRuntimeCredential(credentialInput("rcred_bad", "setup\nlabel", 1))).toThrow(
        RuntimeCredentialLabelError,
      );
      expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
    });

    it("displays every unsafe character as the escape of that exact code point", () => {
      for (const bad of UNSAFE) {
        const code = bad.codePointAt(1) ?? 0;
        expect(displayRuntimeCredentialLabel(bad)).toBe(`a\\u${code.toString(16).padStart(4, "0")}b`);
      }
      for (let code = 0; code <= 0x9f; code++) {
        if (code > 0x1f && code < 0x7f) continue;
        const char = String.fromCharCode(code);
        expect(displayRuntimeCredentialLabel(`a${char}b`)).toBe(`a\\u${code.toString(16).padStart(4, "0")}b`);
      }
      expect(displayRuntimeCredentialLabel("x\ny\nz")).toBe("x\\u000ay\\u000az");
      expect(displayRuntimeCredentialLabel("OpenAI café · ok")).toBe("OpenAI café · ok");
    });

    it("checks the raw value, so a control at an edge is refused instead of trimmed away", () => {
      const EDGES = ["\nedge", "edge\n", "\tedge", "edge\t", "\ufeffedge", "edge\u2028", "\t", "\n\n"];
      for (const bad of EDGES) {
        expect(() => createRuntimeCredential(credentialInput("rcred_bad", bad, 1))).toThrow(
          RuntimeCredentialLabelError,
        );
      }
      expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
      createRuntimeCredential(credentialInput("rcred_a", "OpenAI a", 1));
      for (const bad of EDGES) {
        expect(() => renameRuntimeCredential("rcred_a", bad)).toThrow(RuntimeCredentialLabelError);
      }
      expect(() => renameRuntimeCredential("rcred_a", "OpenAI a\t")).toThrow(RuntimeCredentialLabelError);
      expect(getRuntimeCredential("rcred_a")?.label).toBe("OpenAI a");
      // Ordinary spaces are still trimmed, and repeating the stored label is still a no-op.
      expect(renameRuntimeCredential("rcred_a", "  OpenAI a  ").rename.changed).toBe(false);
      expect(createRuntimeCredential(credentialInput("rcred_b", "  spaced  ", 1)).label).toBe("spaced");
    });
  });

  describe("renameRuntimeCredential", () => {
    it("changes only the label: id, fingerprint, affinity key, health, bindings and pool selection stay put", () => {
      createRuntimeCredential(credentialInput("rcred_low", "OpenAI low", 1));
      createRuntimeCredential(credentialInput("rcred_high", "OpenAI high", 20));
      const before = getRuntimeCredential("rcred_high");
      if (!before) throw new Error("fixture credential missing");
      const healthBefore = getRuntimeCredentialHealth("rcred_high");
      const selectedBefore = selectRuntimeCredential({ runtimeProvider: "codex", upstreamProvider: "openai" });

      const { credential, rename } = renameRuntimeCredential("rcred_high", "  OpenAI principal  ");

      expect(rename).toEqual({
        credentialId: "rcred_high",
        runtimeProvider: "codex",
        previousLabel: "OpenAI high",
        label: "OpenAI principal",
        changed: true,
      });
      expect(credential.label).toBe("OpenAI principal");
      const { label: _beforeLabel, updatedAt: _beforeUpdated, ...beforeRest } = before;
      const { label: _afterLabel, updatedAt: _afterUpdated, ...afterRest } = credential;
      expect(afterRest).toEqual(beforeRest);
      expect(credential.sessionCompatibilityKey).toEqual(before.sessionCompatibilityKey);
      expect(credential.fingerprint).toEqual(before.fingerprint);
      expect(getRuntimeCredentialHealth("rcred_high")).toEqual(healthBefore);

      const selectedAfter = selectRuntimeCredential({ runtimeProvider: "codex", upstreamProvider: "openai" });
      expect(selectedAfter.credential?.id).toBe(selectedBefore.credential?.id);
      expect(selectedAfter.credential?.sessionCompatibilityKey).toBe(
        selectedBefore.credential?.sessionCompatibilityKey,
      );
    });

    it("never exposes a secret value in the rename result", () => {
      createRuntimeCredential(credentialInput("rcred_a", "OpenAI a", 1));
      const { credential } = renameRuntimeCredential("rcred_a", "OpenAI b");
      const serialized = JSON.stringify(serializeRuntimeCredential(credential, { includeBindings: true }));
      expect(serialized).not.toContain("sk-test_actual_secret_value");
    });

    it("previews without writing", () => {
      createRuntimeCredential(credentialInput("rcred_a", "OpenAI a", 1));
      const preview = previewRuntimeCredentialRename("rcred_a", "OpenAI novo");
      expect(preview).toMatchObject({ previousLabel: "OpenAI a", label: "OpenAI novo", changed: true });
      expect(getRuntimeCredential("rcred_a")?.label).toBe("OpenAI a");
    });

    it("treats the same label as a no-op without bumping updatedAt", () => {
      createRuntimeCredential(credentialInput("rcred_a", "OpenAI a", 1));
      const before = getRuntimeCredential("rcred_a");
      if (!before) throw new Error("fixture credential missing");
      const { rename, credential } = renameRuntimeCredential("rcred_a", "OpenAI a");
      expect(rename.changed).toBe(false);
      expect(credential.updatedAt).toEqual(before.updatedAt);
    });

    it("refuses a label already used by another credential of the same runtime provider, changing nothing", () => {
      createRuntimeCredential(credentialInput("rcred_a", "OpenAI a", 1));
      createRuntimeCredential(credentialInput("rcred_b", "OpenAI b", 2));
      expect(() => renameRuntimeCredential("rcred_b", "OpenAI a")).toThrow(/already used by another credential/);
      expect(() => previewRuntimeCredentialRename("rcred_b", "OpenAI a")).toThrow(/already used by another credential/);
      expect(getRuntimeCredential("rcred_b")?.label).toBe("OpenAI b");
    });

    it("allows the same label under a different runtime provider", () => {
      createRuntimeCredential(credentialInput("rcred_a", "Shared", 1));
      createRuntimeCredential({ ...credentialInput("rcred_p", "Other", 1), runtimeProvider: "pi" });
      expect(renameRuntimeCredential("rcred_p", "Shared").credential.label).toBe("Shared");
    });

    it("rejects empty, too long and control-character labels, and unknown ids", () => {
      createRuntimeCredential(credentialInput("rcred_a", "OpenAI a", 1));
      expect(() => renameRuntimeCredential("rcred_a", "   ")).toThrow(/label is required/);
      expect(() => renameRuntimeCredential("rcred_a", "x".repeat(81))).toThrow(/too long/);
      expect(() => renameRuntimeCredential("rcred_a", "bad\nlabel")).toThrow(/control characters/);
      for (const bad of ["bad\u202Elabel", "a\u2066b", "a\u2069b", "a\u2028b", "a\u2029b", "a\u0085b", "a\u007fb"]) {
        expect(() => renameRuntimeCredential("rcred_a", bad)).toThrow(/control characters/);
      }
      expect(() => renameRuntimeCredential("rcred_a", "x".repeat(81))).toThrow(RuntimeCredentialLabelError);
      expect(() => renameRuntimeCredential("rcred_missing", "ok")).toThrow(/Runtime credential not found/);
    });

    it("documents that provider setup finds a credential by label, so a rename needs --label on reconfigure", async () => {
      const { upsertRuntimeCredential } = await import("./provider-auth-setup.js");
      const input = {
        label: "claude-oauth",
        runtimeProvider: "claude" as const,
        upstreamProvider: "anthropic",
        authMethod: "claude-oauth",
        sourceKind: "env" as const,
        bindings: [
          {
            sourceKind: "env" as const,
            targetKind: "env" as const,
            targetName: "CLAUDE_CODE_OAUTH_TOKEN",
            secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
            sourceHint: "CLAUDE_CODE_OAUTH_TOKEN",
            sensitive: true,
            remoteForward: false,
          },
        ],
      };
      const first = upsertRuntimeCredential(input);
      expect(first.created).toBe(true);
      expect(upsertRuntimeCredential(input).created).toBe(false);

      renameRuntimeCredential(first.record.id, "principal");

      // Reconfiguring with the new label keeps the same credential and affinity key.
      const again = upsertRuntimeCredential({ ...input, label: "principal" });
      expect(again.created).toBe(false);
      expect(again.record.id).toBe(first.record.id);
      expect(again.record.sessionCompatibilityKey).toBe(first.record.sessionCompatibilityKey);
      // The old label no longer resolves to it: that is why the rename result carries a notice.
      expect(upsertRuntimeCredential(input).created).toBe(true);
    });

    it("renames inside a 501-entry same-priority group without moving it in the pool order, and leaves updated_at alone", () => {
      createRuntimeCredential({ ...credentialInput("tpl-template", "template", 5), runtimeProvider: "claude" });
      cloneCredentialRows("tpl-template", { prefix: "demo", count: 501, priority: 5, updatedAtBase: 1_000 });
      getDb().prepare("DELETE FROM runtime_credentials WHERE id = ?").run("tpl-template");
      const order = () =>
        selectRuntimeCredential({ runtimeProvider: "claude", upstreamProvider: "openai" }).candidates.map(
          (candidate) => candidate.id,
        );
      const before = order();
      expect(before[0]).toBe("demo001");

      // demo000 is outside the pool's first page; a new label must not pull it in or reorder anything.
      expect(renameRuntimeCredential("demo000", "pool renamed").credential.label).toBe("pool renamed");
      expect(previewRuntimeCredentialRename("demo001", "zzz first now").changed).toBe(true);
      expect(getRuntimeCredential("demo000")?.updatedAt).toBe(1_000);
      expect(order()).toEqual(before);
    }, 120_000);

    it("refuses a rename that would change the position among same-priority credentials (tripwire for a label-sensitive order)", () => {
      createRuntimeCredential(credentialInput("rcred_1", "alpha", 3));
      createRuntimeCredential(credentialInput("rcred_2", "bravo", 3));
      createRuntimeCredential(credentialInput("rcred_3", "charlie", 3));
      // The real comparator orders by id, never by label, so no real rename can move anything. Inject an
      // order that reads the label to prove the rule fires the way it would if the comparator ever did.
      const labelOrder = {
        keyFor: (credential: { id: string; label: string }, stats: never) => ({
          ...buildRuntimeCredentialSelectionKey(credential as never, stats),
          id: credential.label,
        }),
      };
      // Stays before "bravo": position unchanged, accepted.
      expect(renameRuntimeCredential("rcred_1", "alpine", labelOrder as never).credential.label).toBe("alpine");
      // Would pass over "bravo": refused, nothing written.
      expect(() => renameRuntimeCredential("rcred_1", "zulu", labelOrder as never)).toThrow(
        RuntimeCredentialRenameBlockedError,
      );
      expect(() => previewRuntimeCredentialRename("rcred_1", "zulu", labelOrder as never)).toThrow(
        RuntimeCredentialRenameBlockedError,
      );
      expect(getRuntimeCredential("rcred_1")?.label).toBe("alpine");
      const message = (() => {
        try {
          renameRuntimeCredential("rcred_1", "zulu", labelOrder as never);
          return "";
        } catch (error) {
          return (error as Error).message;
        }
      })();
      expect(message).toContain("posição");
      expect(message).not.toMatch(/bravo|charlie|rcred_/);
      // The real comparator accepts the same rename: the label is not part of the order.
      expect(renameRuntimeCredential("rcred_1", "zulu").credential.label).toBe("zulu");
    });

    it("renames a credential in a priority group and keeps the candidate order", () => {
      createRuntimeCredential({ ...credentialInput("rcred_a", "OpenAI a", 1), runtimeProvider: "claude" });
      createRuntimeCredential({ ...credentialInput("rcred_b", "OpenAI b", 2), runtimeProvider: "claude" });
      createRuntimeCredential({ ...credentialInput("rcred_same", "OpenAI same", 2), runtimeProvider: "claude" });
      const order = () =>
        selectRuntimeCredential({ runtimeProvider: "claude", upstreamProvider: "openai" }).candidates.map(
          (candidate) => candidate.id,
        );
      const before = order();
      const updatedBefore = getRuntimeCredential("rcred_b")?.updatedAt;
      expect(renameRuntimeCredential("rcred_b", "OpenAI b2").credential.label).toBe("OpenAI b2");
      expect(getRuntimeCredential("rcred_b")?.updatedAt).toBe(updatedBefore);
      expect(order()).toEqual(before);
      // A no-op is never refused.
      expect(renameRuntimeCredential("rcred_b", "OpenAI b2").rename.changed).toBe(false);
    });

    it("provider setup finds a credential below the first page of a large pool by its new label", async () => {
      const { upsertRuntimeCredential } = await import("./provider-auth-setup.js");
      const db = getDb();
      const input = {
        label: "claude-oauth",
        runtimeProvider: "claude" as const,
        upstreamProvider: "anthropic",
        authMethod: "claude-oauth",
        sourceKind: "env" as const,
        bindings: [
          {
            sourceKind: "env" as const,
            targetKind: "env" as const,
            targetName: "CLAUDE_CODE_OAUTH_TOKEN",
            secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
            sourceHint: "CLAUDE_CODE_OAUTH_TOKEN",
            sensitive: true,
            remoteForward: false,
          },
        ],
      };
      const target = upsertRuntimeCredential(input);
      db.prepare("UPDATE runtime_credentials SET priority = -10 WHERE id = ?").run(target.record.id);
      createRuntimeCredential({ ...credentialInput("tpl-template", "template", 5), runtimeProvider: "claude" });
      cloneCredentialRows("tpl-template", { prefix: "filler", count: 501, priority: 5, updatedAtBase: 5_000 });
      db.prepare("DELETE FROM runtime_credentials WHERE id = ?").run("tpl-template");
      // The target is now past the first 500 entries ordered by priority.
      expect(
        listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true, limit: 500 }).items.map((c) => c.id),
      ).not.toContain(target.record.id);

      renameRuntimeCredential(target.record.id, "principal");
      const again = upsertRuntimeCredential({ ...input, label: "principal" });
      expect(again.created).toBe(false);
      expect(again.record.id).toBe(target.record.id);
      expect(
        listRuntimeCredentials({ runtimeProvider: "claude", label: "principal", includeDisabled: true }).total,
      ).toBe(1);
    }, 120_000);

    it("quotes labels for the shell byte for byte", () => {
      for (const label of ["Orçamento $5", "it's", 'say "hi"', "back`tick", "back\\slash", "plain"]) {
        const quoted = shellQuoteLabel(label);
        const run = spawnSync("sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" });
        expect(run.stdout).toBe(label);
      }
    });

    it("provider setup applies the whole key before the page limit: 500 higher-priority homonyms with another profile", async () => {
      const { upsertRuntimeCredential } = await import("./provider-auth-setup.js");
      const db = getDb();
      const profileInput = {
        label: "codex-home",
        runtimeProvider: "codex" as const,
        upstreamProvider: "openai",
        authMethod: "codex-profile",
        sourceKind: "provider-profile" as const,
        authProfileRef: "/tmp/ravi-test-codex-home",
        bindings: [
          {
            sourceKind: "provider-profile" as const,
            targetKind: "auth-profile" as const,
            targetName: "profile",
            secretRef: "file:/tmp/ravi-test-codex-home",
            sensitive: false,
            remoteForward: false,
          },
        ],
      };
      const target = upsertRuntimeCredential(profileInput);
      db.prepare("UPDATE runtime_credentials SET priority = -10 WHERE id = ?").run(target.record.id);
      renameRuntimeCredential(target.record.id, "codex-renamed");
      // add/import may later create homonyms (the label is unique only as a rename precondition):
      // 501 of them, higher priority, same label and auth method but another profile.
      createRuntimeCredential({ ...credentialInput("tpl-template", "template", 5), runtimeProvider: "codex" });
      cloneCredentialRows("tpl-template", { prefix: "homonym", count: 501, priority: 5, updatedAtBase: 5_000 });
      db.prepare(
        "UPDATE runtime_credentials SET label = 'codex-renamed', auth_method = 'codex-profile', auth_profile_ref = '/tmp/other-home' WHERE id LIKE 'homonym%'",
      ).run();
      db.prepare("DELETE FROM runtime_credentials WHERE id = ?").run("tpl-template");

      const again = upsertRuntimeCredential({ ...profileInput, label: "codex-renamed" });
      expect(again.created).toBe(false);
      expect(again.record.id).toBe(target.record.id);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM runtime_credentials WHERE label = 'codex-renamed' AND auth_profile_ref = '/tmp/ravi-test-codex-home'",
          )
          .get(),
      ).toEqual({ n: 1 });
    }, 120_000);

    it("the preview reads the ordering inputs once per credential, so concurrent traffic cannot look like a reorder", () => {
      createRuntimeCredential(credentialInput("rcred_x", "x", 3));
      createRuntimeCredential(credentialInput("rcred_y", "y", 3));
      let calls = 0;
      // The first read of rcred_x puts it before rcred_y; any later read would put it after (a request landed).
      const readStats = (id: string) => {
        calls += 1;
        return { activeAttempts: 0, requestCount: id === "rcred_x" ? (calls === 1 ? 0 : 99) : 1, lastSuccessAt: 0 };
      };
      expect(previewRuntimeCredentialRename("rcred_x", "free label", { readStats }).changed).toBe(true);
      expect(calls).toBe(2);
      calls = 0;
      expect(renameRuntimeCredential("rcred_x", "free label", { readStats }).rename.changed).toBe(true);
      expect(calls).toBe(2);
    });

    it("treats the stored label as a no-op even when it is a duplicate or over 80 characters", () => {
      createRuntimeCredential(credentialInput("rcred_1", "dup", 1));
      createRuntimeCredential(credentialInput("rcred_2", "dup", 2));
      const long = "L".repeat(81);
      createRuntimeCredential(credentialInput("rcred_3", long, 3));
      for (const [id, label] of [
        ["rcred_1", "dup"],
        ["rcred_2", "  dup  "],
        ["rcred_3", long],
      ] as const) {
        expect(previewRuntimeCredentialRename(id, label).changed).toBe(false);
        expect(renameRuntimeCredential(id, label).rename.changed).toBe(false);
      }
      // A real change still meets the rules: a clash, and a label over the limit.
      expect(() => renameRuntimeCredential("rcred_3", "dup")).toThrow(/already used by another credential/);
      expect(() => renameRuntimeCredential("rcred_1", "y".repeat(81))).toThrow(/too long/);
    });

    it("renaming among same-priority credentials never changes who the selector picks, with or without an agent scope", () => {
      for (const [id, label] of [
        ["rcred_a", "aaa"],
        ["rcred_m", "mmm"],
        ["rcred_n", "nnn"],
      ] as const) {
        createRuntimeCredential({ ...credentialInput(id, label, 4), agentAllowlist: ["agent-x"] });
      }
      createRuntimeCredential(credentialInput("rcred_open", "ooo", 4));
      const order = (agentId?: string) =>
        selectRuntimeCredential({ runtimeProvider: "codex", upstreamProvider: "openai", agentId }).candidates.map(
          (candidate) => candidate.id,
        );
      const before = [order(), order("agent-x")];
      // aaa -> zzz flips its alphabetical rank against mmm/nnn/ooo; the pool must not notice.
      expect(renameRuntimeCredential("rcred_a", "zzz").rename.changed).toBe(true);
      expect([order(), order("agent-x")]).toEqual(before);
      expect(renameRuntimeCredential("rcred_open", "aab").rename.changed).toBe(true);
      expect([order(), order("agent-x")]).toEqual(before);
    });

    it("provider setup does not reuse a homonym with another auth method or another source", async () => {
      const { upsertRuntimeCredential } = await import("./provider-auth-setup.js");
      const binding = credentialInput("rcred_tpl", "tpl", 1).bindings;
      const profile = upsertRuntimeCredential({
        label: "shared",
        runtimeProvider: "codex",
        upstreamProvider: "openai",
        authMethod: "codex-profile",
        sourceKind: "provider-profile",
        authProfileRef: "/tmp/ravi-shared-home",
        bindings: binding,
      });
      // Same label and profile, another auth method: a different credential.
      const otherMethod = upsertRuntimeCredential({
        label: "shared",
        runtimeProvider: "codex",
        upstreamProvider: "openai",
        authMethod: "api-key",
        sourceKind: "provider-profile",
        authProfileRef: "/tmp/ravi-shared-home",
        bindings: binding,
      });
      expect(otherMethod.created).toBe(true);
      expect(otherMethod.record.id).not.toBe(profile.record.id);
      // Without a profile: same label and method, another source kind.
      const env = upsertRuntimeCredential({
        label: "shared-env",
        runtimeProvider: "claude",
        upstreamProvider: "anthropic",
        authMethod: "claude-oauth",
        sourceKind: "env",
        bindings: binding,
      });
      const otherSource = upsertRuntimeCredential({
        label: "shared-env",
        runtimeProvider: "claude",
        upstreamProvider: "anthropic",
        authMethod: "claude-oauth",
        sourceKind: "provider-profile",
        bindings: binding,
      });
      expect(otherSource.created).toBe(true);
      expect(otherSource.record.id).not.toBe(env.record.id);
      // The exact keys still find their own credential.
      expect(
        upsertRuntimeCredential({
          label: "shared",
          runtimeProvider: "codex",
          upstreamProvider: "openai",
          authMethod: "codex-profile",
          sourceKind: "provider-profile",
          authProfileRef: "/tmp/ravi-shared-home",
          bindings: binding,
        }).record.id,
      ).toBe(profile.record.id);
      expect(
        upsertRuntimeCredential({
          label: "shared-env",
          runtimeProvider: "claude",
          upstreamProvider: "anthropic",
          authMethod: "claude-oauth",
          sourceKind: "env",
          bindings: binding,
        }).record.id,
      ).toBe(env.record.id);
    });

    it("rejects zero-width and bidi marks in a label", () => {
      createRuntimeCredential(credentialInput("rcred_zw", "plain", 1));
      for (const mark of ["\u200b", "\u200e", "\u200f", "؜", "\ufeff"]) {
        expect(() => renameRuntimeCredential("rcred_zw", `a${mark}b`)).toThrow(/control|invalid|character/i);
      }
    });

    it("provider setup treats an absent auth method or source as NULL, never as a wildcard", async () => {
      const { upsertRuntimeCredential } = await import("./provider-auth-setup.js");
      const bindings = credentialInput("rcred_tpl", "tpl", 1).bindings;
      const explicit = upsertRuntimeCredential({
        label: "claude-oauth",
        runtimeProvider: "claude",
        upstreamProvider: "anthropic",
        authMethod: "claude-oauth",
        sourceKind: "env",
        bindings,
      });
      const withoutMethod = upsertRuntimeCredential({
        label: "claude-oauth",
        runtimeProvider: "claude",
        sourceKind: "env",
        bindings,
      });
      expect(withoutMethod.created).toBe(true);
      expect(withoutMethod.record.id).not.toBe(explicit.record.id);
      const withoutSource = upsertRuntimeCredential({
        label: "claude-oauth",
        runtimeProvider: "claude",
        authMethod: "claude-oauth",
        bindings,
      });
      expect(withoutSource.created).toBe(true);
      expect(withoutSource.record.id).not.toBe(explicit.record.id);
    });
  });
});
describe("credential window scope", () => {
  it("keeps non-profile authentication failure handling unchanged", async () => {
    const isolated = await createIsolatedRaviState("ravi-window-scope-");
    try {
      const { id } = createRuntimeCredential(credentialInput("rcred_window_scope", "window", 10));
      const now = Date.now();
      const window = () =>
        getDb().query("SELECT until_ms FROM runtime_credential_windows WHERE credential_id=?").get(id);
      recordRuntimeCredentialFailure(
        id,
        {
          kind: "quota_exhausted",
          runtimeProvider: "codex",
          confidence: "high",
          source: "http",
          scope: "account",
          retryableByCredential: true,
          resetAt: now + 90000,
        },
        now,
      );
      expect(window()).toEqual({ until_ms: now + 90000 });
      recordRuntimeCredentialFailure(
        id,
        {
          kind: "auth_invalid",
          runtimeProvider: "codex",
          confidence: "high",
          source: "http",
          scope: "credential",
          httpStatus: 401,
        },
        now + 1,
      );
      expect(window()).toBeNull();
    } finally {
      await cleanupIsolatedRaviState(isolated);
    }
  });
});
