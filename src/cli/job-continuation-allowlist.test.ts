import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { addContactTag, createContact } from "../contacts.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import { JOB_CONTINUATION_ALLOWED_READS, JOB_CONTINUATION_OWN_JOB_COMMANDS } from "../runtime/job-continuation-meta.js";
import {
  cleanupIsolatedRaviState,
  createIsolatedRaviState,
  RAVI_RUNTIME_CONTEXT_ENV_KEYS,
} from "../test/ravi-state.js";
import { ContactsCommands } from "./commands/contacts.js";
import { DaemonCommands } from "./commands/daemon.js";
import { SelfCommands } from "./commands/self.js";
import { getRegistry } from "./registry-snapshot.js";

/**
 * Per allowlisted command, a call that exercises it. A new entry in
 * `JOB_CONTINUATION_ALLOWED_READS` without a probe here fails the suite: the
 * label alone (`kind: "read"`) is never the proof.
 */
const PROBES: Record<string, () => unknown> = {
  "contacts find": () => {
    new ContactsCommands().find("permission-owner", true, true);
    new ContactsCommands().find("Ana", false, true);
  },
  "daemon status": () => new DaemonCommands().status(true),
  "self whoami": () => new SelfCommands().whoami(true),
};

/** Bookkeeping a read may write: resolving a key stamps when it was last used. */
const IGNORED_COLUMNS: Record<string, ReadonlySet<string>> = { contexts: new Set(["last_used_at"]) };

let stateDir: string | null = null;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-job-continuation-allowlist-");
  for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

/** Every row of every table of every SQLite file in the state dir, hashed. */
function stateDigest(dir: string): Record<string, string> {
  const digest: Record<string, string> = {};
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".db"))) {
    const db = new Database(join(dir, file), { readonly: true });
    try {
      const tables = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      for (const { name } of tables) {
        const ignored = IGNORED_COLUMNS[name] ?? new Set<string>();
        const rows = db.query(`SELECT * FROM "${name}" ORDER BY rowid`).all() as Array<Record<string, unknown>>;
        const kept = rows.map((row) => Object.entries(row).filter(([column]) => !ignored.has(column)));
        digest[`${file}:${name}`] = createHash("sha256").update(JSON.stringify(kept)).digest("hex");
      }
    } finally {
      db.close();
    }
  }
  return digest;
}

function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

describe("job continuation allowlist", () => {
  it("names only commands the CLI registry declares as reads", () => {
    const registry = getRegistry().commands;
    for (const entry of JOB_CONTINUATION_ALLOWED_READS) {
      const command = registry.find((c) => c.groupPath === entry.group && c.command === entry.command);
      expect(command, `${entry.group} ${entry.command}`).toBeDefined();
      expect(command?.access?.kind, `${entry.group} ${entry.command}`).toBe("read");
    }
  });

  it("names job commands that take the job id the gate checks", () => {
    const registry = getRegistry().commands;
    for (const name of JOB_CONTINUATION_OWN_JOB_COMMANDS) {
      const command = registry.find((c) => c.groupPath === "jobs" && c.command === name);
      expect(command, `jobs ${name}`).toBeDefined();
      const takesId =
        command?.args.some((arg) => arg.name === "id") || command?.options.some((opt) => opt.name === "id");
      expect(takesId, `jobs ${name}`).toBe(true);
    }
  });

  it("has a behavioural probe for every allowlisted command", () => {
    const names = JOB_CONTINUATION_ALLOWED_READS.map((entry) => `${entry.group} ${entry.command}`).sort();
    expect(Object.keys(PROBES).sort()).toEqual(names);
  });

  it("each allowlisted command leaves the state exactly as it found it", async () => {
    const contact = createContact({ phone: "5511900000042", name: "Ana", status: "allowed" });
    addContactTag(contact.phone, "permission-owner");
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionName: "main",
      capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
      metadata: { authorityMode: "agent-identity" },
      ttlMs: 60_000,
    });
    process.env.RAVI_CONTEXT_KEY = context.contextKey;

    for (const entry of JOB_CONTINUATION_ALLOWED_READS) {
      const name = `${entry.group} ${entry.command}`;
      const before = stateDigest(stateDir!);
      await quietly(() => PROBES[name]!());
      expect(stateDigest(stateDir!), name).toEqual(before);
    }
  });
});
