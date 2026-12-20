import { afterEach, beforeEach, expect, it } from "bun:test";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, utimesSync, chmodSync } from "node:fs";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import {
  createRuntimeCredential,
  getRuntimeCredential,
  getRuntimeCredentialHealth,
  recordRuntimeCredentialFailure,
  recordRuntimeCredentialSuccess,
  resetRuntimeCredentialHealth,
  setRuntimeCredentialEnabled,
} from "./credential-store.js";
import { codexAccountUsage, recoverCodexProfile } from "./codex-profile-recovery.js";
import { refreshForRuntimeStart, previewRuntimeCredentialResolution } from "./credential-resolver.js";
import { RuntimeCredentialWaiter } from "./credential-wait.js";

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

it("checks only a matching profile, resumes once through the real pool and never sends a turn to the account reader", async () => {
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
    let resumes = 0;
    const waiter = new RuntimeCredentialWaiter({
      hasHeldMessages: () => true,
      isSessionBusy: () => false,
      expireHeldMessages: () => undefined,
      isCredentialAvailable: async () => {
        await refreshForRuntimeStart(request);
        return !!previewRuntimeCredentialResolution(request).selected;
      },
      resume: async () => {
        resumes++;
        return "started";
      },
    });
    waiter.arm("one", request);
    try {
      await Promise.all([waiter.check("one"), waiter.check("one"), refreshForRuntimeStart(request)]);
      expect(await waiter.check("one")).toBe("released");
      expect(resumes).toBe(1);
      expect(readFileSync(ops, "utf8")).toBe("initialize\ninitialized\naccount/read\naccount/rateLimits/read\n");
    } finally {
      waiter.stop();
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
