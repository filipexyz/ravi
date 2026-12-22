import { Database } from "bun:sqlite";
import { getDb } from "../router/router-db.js";
import { refreshRuntimeCredential } from "./credential-refresh.js";
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, utimesSync, chmodSync, symlinkSync, lstatSync } from "node:fs";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import {
  createRuntimeCredential,
  getRuntimeCredential,
  getRuntimeCredentialHealth,
  recordRuntimeCredentialFailure,
  recordRuntimeCredentialSuccess,
  recordRuntimeCredentialLimitPressure,
  resetRuntimeCredentialHealth,
  setRuntimeCredentialEnabled,
} from "./credential-store.js";
import { checkCodexAccount, codexAccountUsage, recoverCodexProfile } from "./codex-profile-recovery.js";
import { refreshForRuntimeStart, previewRuntimeCredentialResolution } from "./credential-resolver.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import { getOrCreateSession } from "../router/sessions.js";
import { selectRuntimeCredential } from "./credential-pool.js";

let home: string;
let path: string;
const id = "rcred_synthetic";
const now = Date.now() - 10_000;
const request = { runtimeProvider: "codex" as const, agentId: "agent", model: "allowed", upstreamProvider: "openai" };
const reject = (at = now) =>
  recordRuntimeCredentialFailure(
    id,
    {
      kind: "auth_invalid",
      confidence: "high",
      runtimeProvider: "codex",
      scope: "credential",
      source: "http",
      httpStatus: 401,
    },
    at,
  );
function renew(at: number) {
  writeFileSync(path, "synthetic");
  utimesSync(path, at / 1000, at / 1000);
}
function attempt(check: () => Promise<boolean>, at = now + 2000) {
  return recoverCodexProfile(getRuntimeCredential(id)!, getRuntimeCredentialHealth(id), () => at, check) ?? false;
}
beforeEach(async () => {
  home = await createIsolatedRaviState("ravi-login-recovery-");
  path = join(home, "auth.json");
  createRuntimeCredential({
    id,
    label: "native",
    runtimeProvider: "codex",
    authMethod: "codex-profile",
    sourceKind: "provider-profile",
    upstreamProvider: "openai",
    modelAllowlist: ["allowed"],
    authProfileRef: home,
    bindings: [
      {
        targetName: "profile",
        sourceKind: "provider-profile",
        targetKind: "auth-profile",
        secretRef: "file:" + home,
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  reject();
});
afterEach(async () => {
  await cleanupIsolatedRaviState(home);
});

for (const kind of ["symlink", "empty", "equal timestamp"]) {
  it(`rejects an ineligible login revision before probing — ${kind}`, async () => {
    const target = kind === "symlink" ? join(home, "target") : path;
    writeFileSync(target, kind === "empty" ? "" : "synthetic");
    const time = Math.ceil(now / 1000) + 1;
    utimesSync(target, time, time);
    if (kind === "symlink") symlinkSync(target, path);
    if (kind === "equal timestamp") reject(Math.floor(lstatSync(path).mtimeMs));
    let probes = 0;
    const recovered = await attempt(async () => {
      probes++;
      return true;
    }, now + 3000);
    expect(probes).toBe(0);
    expect(recovered).toBe(false);
    expect(getRuntimeCredential(id)?.status).toBe("invalid");
  });
}

it("never probes missing or unchanged profiles and coalesces failed reads with persistent backoff", async () => {
  let reads = 0;
  const fail = async () => {
    reads++;
    throw new Error("unavailable");
  };
  expect(await attempt(fail)).toBe(false);
  renew(now - 1000);
  expect(await attempt(fail)).toBe(false);
  expect(reads).toBe(0);
  renew(now + 1000);
  await Promise.all(Array.from({ length: 27 }, () => attempt(fail)));
  expect(reads).toBe(1);
  expect(await attempt(fail, now + 61000)).toBe(false);
  expect(reads).toBe(1);
  expect(previewRuntimeCredentialResolution(request).selected).toBeNull();
  expect(await attempt(async () => true, now + 303000)).toBe(true);
  expect(previewRuntimeCredentialResolution(request).selected?.id).toBe(id);
});

it("keeps a newer refusal, replacement, disabled slot and late old-handle success fenced", async () => {
  renew(now + 1000);
  recordRuntimeCredentialSuccess(id);
  expect(getRuntimeCredential(id)?.status).toBe("invalid");
  expect(
    await attempt(async () => {
      renew(now + 2000);
      return true;
    }),
  ).toBe(false);
  expect(
    await attempt(async () => {
      reject(now + 3000);
      return true;
    }, now + 34000),
  ).toBe(false);
  renew(now + 4000);
  expect(
    await attempt(async () => {
      setRuntimeCredentialEnabled(id, false);
      return true;
    }, now + 66000),
  ).toBe(false);
  expect(getRuntimeCredential(id)?.status).toBe("disabled");
});

it.each([true, false])("keeps both failures when quota comes first = %s", async (quotaFirst) => {
  if (quotaFirst) resetRuntimeCredentialHealth(id);
  recordRuntimeCredentialFailure(
    id,
    {
      kind: "quota_exhausted",
      scope: "account",
      confidence: "high",
      runtimeProvider: "codex",
      source: "http",
      resetAt: now + 600000,
      retryableByCredential: true,
    },
    now + 1,
  );
  if (quotaFirst) reject(now + 2);
  expect(getRuntimeCredential(id)?.status).toBe("invalid");
  renew(now + 1000);
  let calls = 0;
  expect(
    await attempt(async () => {
      calls++;
      return true;
    }),
  ).toBe(false);
  expect(calls).toBe(0);
  expect(previewRuntimeCredentialResolution(request).selected).toBeNull();
});

it("requires explicit permission and a usable usage window", () => {
  const rateLimits = { primary: { usedPercent: 1 } };
  for (const ordinaryUsageAllowed of [false, undefined, null])
    expect(codexAccountUsage.safeParse({ ordinaryUsageAllowed, rateLimits }).success).toBe(false);
  for (const usedPercent of [100, -1, "12", null])
    expect(
      codexAccountUsage.safeParse({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent } } }).success,
    ).toBe(false);
});

it("keeps an invalid native profile blocked on late limit pressure", () => {
  const before = getRuntimeCredentialHealth(id);
  recordRuntimeCredentialLimitPressure(
    id,
    { runtimeProvider: "codex", kind: "rate_limited", source: "http", confidence: "high", retryAfterMs: 5000 },
    now + 1,
  );
  expect(getRuntimeCredential(id)?.status).toBe("invalid");
  expect(getRuntimeCredentialHealth(id)).toEqual(before);
});

it("default Codex dispatcher normalizes the upstream, checks the renewed profile and resumes once", async () => {
  const old = process.env.PATH;
  const fake = join(home, "codex");
  writeFileSync(
    fake,
    `#!${process.execPath}
 import {appendFileSync} from "node:fs";
 for await(const line of console){
 const m=JSON.parse(line);
 appendFileSync(process.env.CODEX_HOME+"/ops",m.method+"\\n");
 if(m.id===undefined)continue;
 const result=m.id===1?{userAgent:"synthetic"}:m.id===2?{account:{type:"chatgpt"}}:{ordinaryUsageAllowed:true,rateLimits:{primary:{usedPercent:12}}};
 console.log(JSON.stringify({id:m.id,result}));
 }`,
  );
  chmodSync(fake, 0o700);
  const ops = join(home, "ops");
  try {
    process.env.PATH = home;
    renew(now + 1000);
    await refreshForRuntimeStart({ ...request, model: "blocked" });
    expect(existsSync(ops)).toBe(false);
    const other = createRuntimeCredential({
      id: "rcred_ready",
      label: "ready",
      runtimeProvider: "codex",
      sourceKind: "provider-profile",
      authMethod: "codex-profile",
      authProfileRef: home,
      bindings: [
        {
          targetName: "profile",
          sourceKind: "provider-profile",
          targetKind: "auth-profile",
          secretRef: "file:" + home,
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    await refreshForRuntimeStart(request);
    expect(previewRuntimeCredentialResolution(request).selected?.id).toBe(other.id);
    expect(existsSync(ops)).toBe(false);
    setRuntimeCredentialEnabled(other.id, false);
    const { dispatcher, start } = heldCodexDispatcher();
    try {
      const waiter = dispatcher.credentialWaiter;
      // The held request lacks upstreamProvider. Only the normalized request can
      // refresh this profile, which is pinned to openai.
      await Promise.all([waiter.check("one"), waiter.check("one")]);
      expect(getRuntimeCredential(id)?.status).toBe("healthy");
      expect(await waiter.check("one")).toBe("released");
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]?.[1]).toMatchObject({
        _resumeStashedMessages: true,
        prompt: expect.stringContaining("queued"),
      });
      expect(readFileSync(ops, "utf8")).toBe("initialize\ninitialized\naccount/read\naccount/rateLimits/read\n");
    } finally {
      start.mockRestore();
      dispatcher.stopPoolReclaimer();
    }
  } finally {
    process.env.PATH = old;
  }
});

it("counts the changed-file delay from claim acquisition, even after a slow pool refresh", async () => {
  renew(now + 1000);
  let reads = 0;
  const check = async () => {
    reads++;
    return false;
  };
  const claimed = now + 32000;
  await attempt(check, claimed);
  renew(claimed + 9000);
  await attempt(check, claimed + 9000);
  await attempt(check, claimed + 29999);
  expect(reads).toBe(1);
  await attempt(check, claimed + 30000);
  expect(reads).toBe(2);
});

function heldCodexDispatcher() {
  getOrCreateSession("agent:agent:one", "agent", home, { name: "one" });
  const dispatcher = new RuntimeSessionDispatcher({
    instanceId: "test",
    maxConcurrentSessions: 12,
    interactiveReservedSessions: 4,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => request.model,
    crashRecovery: { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator,
    runtimeCredentialRecheckMs: 3600000,
  });
  const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
  dispatcher.stashedMessages.set("one", [
    createQueuedRuntimeUserMessage({ prompt: "queued", _runtimeProviderId: "codex" }),
  ]);
  dispatcher.credentialWaiter.arm("one", { runtimeProvider: "codex", agentId: request.agentId, model: request.model });
  return { dispatcher, start };
}

it("default Codex dispatcher holds a healthy credential with a missing binding", async () => {
  const other = createRuntimeCredential({
    id: "rcred_missing_env",
    label: "unbound",
    runtimeProvider: "codex",
    status: "healthy",
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "OPENAI_API_KEY",
        secretRef: "env:RAVI_SYNTHETIC_MISSING_1503",
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  expect(selectRuntimeCredential(request).credential?.id).toBe(other.id);
  expect(previewRuntimeCredentialResolution(request).selected).toBeNull();
  const { dispatcher, start } = heldCodexDispatcher();
  try {
    expect(await dispatcher.credentialWaiter.check("one")).toBe("waiting");
    expect(dispatcher.stashedMessages.get("one")).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
    dispatcher.stopPoolReclaimer();
  }
});

it.skipIf(process.platform === "win32")(
  "terminates the account wrapper and its busy reader on timeout",
  async () => {
    const previous = process.env.PATH;
    const wrapper = join(home, "codex");
    const reader = join(home, "reader.ts");
    writeFileSync(
      wrapper,
      `#!${process.execPath}
import { spawn } from "node:child_process";
spawn(process.execPath,[process.env.CODEX_HOME+"/reader.ts"],{stdio:"inherit"});
`,
    );
    chmodSync(wrapper, 0o700);
    writeFileSync(
      reader,
      `
import {writeFileSync} from "node:fs";
for await (const line of console) {
  const {id,method}=JSON.parse(line);
  if(method==="account/rateLimits/read"){
    writeFileSync(process.env.CODEX_HOME+"/pids",JSON.stringify([process.ppid,process.pid]));
    // A pending request keeps this process alive even after EOF. Bound the
    // fixture's lifetime independently in case group cleanup regresses.
    setTimeout(()=>process.exit(0),14000);
    break;
  }
  if(id!==undefined) console.log(JSON.stringify({id,result:id===1?{}:{account:{type:"chatgpt"}}}));
}
`,
    );
    try {
      process.env.PATH = home;
      expect(await checkCodexAccount(home)).toBe(false);
      const pids: number[] = JSON.parse(readFileSync(join(home, "pids"), "utf8"));
      const exists = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
          throw error;
        }
      };
      const until = Date.now() + 2000;
      while (pids.some(exists) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(pids.map(exists)).toEqual([false, false]);
    } finally {
      process.env.PATH = previous;
    }
  },
  20000,
);

function quota(until: number, at: number) {
  recordRuntimeCredentialFailure(
    id,
    {
      kind: "quota_exhausted",
      scope: "account",
      confidence: "high",
      runtimeProvider: "codex",
      source: "http",
      resetAt: until,
      retryableByCredential: true,
    },
    at,
  );
}
function activeWindow() {
  return getDb().query("SELECT until_ms, provider_reset FROM runtime_credential_windows WHERE credential_id=?").get(id);
}
it.each(["LSR", "LRS", "SLR", "SRL", "RLS", "RSL"])(
  "keeps the longest quota through refusal in order %s",
  async (order) => {
    resetRuntimeCredentialHealth(id);
    const until = now + 600000;
    for (const [i, event] of [...order].entries()) {
      if (event === "R") reject(now + i);
      else quota(event === "L" ? until : now + 60000, now + i);
    }
    renew(now + 3000);
    let reads = 0;
    const check = async () => {
      reads++;
      return true;
    };
    for (const at of [now + 61000, until - 1]) {
      await refreshRuntimeCredential(id, { now: at });
      await attempt(check, at);
      expect(reads).toBe(0);
      expect(activeWindow()).toEqual({ until_ms: until, provider_reset: until });
      expect(getRuntimeCredential(id)?.status).toBe("invalid");
    }
    const clock = spyOn(Date, "now").mockReturnValue(until);
    try {
      expect(await attempt(check, until)).toBe(true);
      expect(reads).toBe(1);
    } finally {
      clock.mockRestore();
    }
  },
);
it("aligns generic expiry with the longest quota before a refusal", async () => {
  resetRuntimeCredentialHealth(id);
  quota(now + 600000, now);
  quota(now + 60000, now + 1);
  expect(getRuntimeCredentialHealth(id)?.cooldownUntil).toBe(now + 600000);
  expect(getRuntimeCredential(id)?.resetAt).toBe(now + 600000);
  await refreshRuntimeCredential(id, { now: now + 61000 });
  expect(getRuntimeCredential(id)?.status).toBe("exhausted");
  expect((await refreshRuntimeCredential(id, { now: now + 600000 })).action).toBe("recovered");
});
it("rejects a positive account check crossed by an account quota", async () => {
  renew(now + 1000);
  expect(
    await attempt(async () => {
      quota(now + 600000, now + 3000);
      return true;
    }),
  ).toBe(false);
  expect(getRuntimeCredential(id)?.status).toBe("invalid");
  expect(activeWindow()).toEqual({ until_ms: now + 600000, provider_reset: now + 600000 });
});

it.each(["refusal", "longer window"])(
  "fences a stale generic reset after a second writer commits a %s",
  async (change) => {
    resetRuntimeCredentialHealth(id);
    quota(now + 1000, now);
    const db = getDb();
    const { file } = db.query("PRAGMA database_list").get() as { file: string };
    const writer = new Database(file, { create: false, readwrite: true });
    const exec = db.exec.bind(db);
    let injected = false;
    const guard = spyOn(db, "exec").mockImplementation((sql, ...args) => {
      if (!injected && sql === "BEGIN IMMEDIATE") {
        injected = true;
        writer.transaction(() => {
          if (change === "refusal") {
            writer.run(
              "UPDATE runtime_credentials SET status='invalid', last_error_reason='auth_invalid',reset_at=NULL WHERE id=?",
              [id],
            );
            writer.run(
              "UPDATE runtime_credential_health SET last_failure_kind='auth_invalid',request_count=request_count+1,reset_at=NULL,cooldown_until=NULL WHERE credential_id=?",
              [id],
            );
          } else {
            writer.run("UPDATE runtime_credential_windows SET until_ms=?,provider_reset=? WHERE credential_id=?", [
              now + 600000,
              now + 600000,
              id,
            ]);
          }
        })();
      }
      return exec(sql, ...args);
    });
    try {
      const result = await refreshRuntimeCredential(id, { now: now + 2000 });
      expect(injected).toBe(true);
      expect(result.action).toBe("skipped");
      expect(getRuntimeCredential(id)?.status).toBe(change === "refusal" ? "invalid" : "exhausted");
      if (change === "longer window")
        expect(activeWindow()).toEqual({ until_ms: now + 600000, provider_reset: now + 600000 });
      expect(resetRuntimeCredentialHealth(id).credential.status).toBe("healthy");
      expect(activeWindow()).toBeNull();
    } finally {
      guard.mockRestore();
      writer.close();
    }
  },
);

it("rejects a login replaced while waiting for the reset write lock", async () => {
  renew(now + 1000);
  const db = getDb();
  const exec = db.exec.bind(db);
  let verified = false;
  let replaced = false;
  const guard = spyOn(db, "exec").mockImplementation((sql, ...args) => {
    if (verified && !replaced && sql === "BEGIN IMMEDIATE") {
      replaced = true;
      renew(now + 3000);
    }
    return exec(sql, ...args);
  });
  try {
    const recovered = await attempt(async () => {
      verified = true;
      return true;
    });
    expect(replaced).toBe(true);
    expect(recovered).toBe(false);
    expect(getRuntimeCredential(id)?.status).toBe("invalid");
    expect(await attempt(async () => true, now + 33000)).toBe(true);
  } finally {
    guard.mockRestore();
  }
});
