/**
 * Console control credential.
 *
 * The Console is one more client of this installation's gateway, with no authority of its own. The owner turns that on at
 * the host terminal by issuing a gateway credential with the operator's power (`admin system:*`, the same capability as the
 * `admin-bootstrap` key). The key never leaves this installation: it lives in a 0600 file next to the state and only the
 * outbound relay (`relay.ts`) attaches it, to calls that arrive through the connection the installation itself opened.
 * Revoking the context turns control off: the gateway answers the next call with 401 and the relay stops.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  dbCreateAgent,
  dbDeleteAgent,
  dbUpdateAgent,
  dbGetAgent,
  dbListContexts,
  dbRenewConsoleControlContext,
  getDb,
} from "../router/router-db.js";
import { createRuntimeContext, resolveRuntimeContextById, revokeRuntimeContext } from "../runtime/context-registry.js";
import { getRaviStateDir } from "../utils/paths.js";
import { buildAgentRuntimePermissionsDefaults } from "../permissions/agent-default-capabilities-provider.js";
import { CONSOLE_CONTROL_KIND } from "./kind.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { readCloudCredentialsForUser, readSelectedCloudAuthUserIdStrict } from "../cloud-auth/storage.js";
import { acquireKernelLock } from "../cloud-auth/store-lock.js";

export { CONSOLE_CONTROL_KIND };
/**
 * The technical agent the credential acts as. Never `bootstrap`: a turn relayed by the `bootstrap` agent is classified as
 * the owner's own relay (owner speaker, operator-owned crons), which would hand the Console the terminal's power.
 */
export const CONSOLE_CONTROL_AGENT_ID = "console-control";
/**
 * The credential lives 6 hours and the relay renews it while control is live and bound to the same login (when less
 * than half is left). A daemon down for longer, or a relay that stopped, lets it expire: control is off until `on` again.
 */
export const CONSOLE_CONTROL_TTL_MS = 6 * 60 * 60 * 1000;

const bindingSchema = z
  .object({
    consoleUrl: z.string(),
    installationId: z.string(),
    organizationId: z.string().nullable(),
    userId: z.string().nullable(),
    loginId: z.string().nullable(),
  })
  .strict();
/** The Console login the owner consented to. A logout or another login ends control; a renewal of the same login does not. */
export type ConsoleControlBinding = z.infer<typeof bindingSchema>;

const fileSchema = z
  .object({
    version: z.literal(1),
    contextId: z.string().min(1),
    contextKey: z.string().startsWith("rctx_"),
    issuedAt: z.number().int().positive(),
    issuedBy: z.string().min(1),
    expiresAt: z.number().int().positive(),
    binding: bindingSchema,
  })
  .strict();

export function loginBinding(login: CloudCredentials): ConsoleControlBinding {
  return {
    consoleUrl: login.consoleUrl.replace(/\/+$/, ""),
    installationId: login.installationId,
    organizationId: login.organization?.id ?? null,
    userId: login.user?.id ?? null,
    loginId: login.loginId ?? null,
  };
}

export function sameBinding(a: ConsoleControlBinding, b: ConsoleControlBinding): boolean {
  return (
    a.consoleUrl === b.consoleUrl &&
    a.installationId === b.installationId &&
    a.organizationId === b.organizationId &&
    a.userId === b.userId &&
    a.loginId === b.loginId
  );
}
export type ConsoleControlFile = z.infer<typeof fileSchema>;

export interface ConsoleControlState {
  contextId: string;
  contextKey: string;
  issuedAt: number;
  issuedBy: string;
  expiresAt: number;
  binding: ConsoleControlBinding;
}

export function consoleControlPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "console-control.json");
}

/** The technical agent's own folder: created 0700 by this process, refused when something else already sits there. */
function technicalAgentDir(env: NodeJS.ProcessEnv): string {
  const dir = join(getRaviStateDir(env), "console-control-agent");
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()))
    throw new Error(`${dir} is not a folder this Ravi owns; remove it, then turn Console control on`);
  chmodSync(dir, 0o700);
  return dir;
}

function readFile(path: string): ConsoleControlFile | null {
  if (!existsSync(path)) return null;
  try {
    return fileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // no-cause: An unreadable or malformed control file means control is off; `on` rewrites it atomically.
    return null;
  }
}

/**
 * The live control credential, or null. Read on every call: a revoked, expired or missing context is off, even if the
 * file is still on disk.
 */
export function readConsoleControl(env: NodeJS.ProcessEnv = process.env): ConsoleControlState | null {
  const file = readFile(consoleControlPath(env));
  if (!file) return null;
  const record = resolveRuntimeContextById(file.contextId);
  if (!record || record.kind !== CONSOLE_CONTROL_KIND || !record.expiresAt) return null;
  return {
    contextId: file.contextId,
    contextKey: file.contextKey,
    issuedAt: file.issuedAt,
    issuedBy: file.issuedBy,
    expiresAt: record.expiresAt,
    binding: file.binding,
  };
}

/**
 * What `status` shows, with no side effect: whether control is live, when it ends or ended, and whether the current
 * Console login is still the one the owner consented to.
 */
export function describeConsoleControl(
  login: CloudCredentials | null,
  env: NodeJS.ProcessEnv = process.env,
): { live: ConsoleControlState | null; file: ConsoleControlFile | null; loginMatches: boolean } {
  const file = readFile(consoleControlPath(env));
  const live = readConsoleControl(env);
  return { live, file, loginMatches: Boolean(file && login && sameBinding(file.binding, loginBinding(login))) };
}

/** Issue the control credential. Any previous one is revoked first, so there is one per installation. */
const LOCK_WAIT_MS = 5_000;

/**
 * One `on` or `off` at a time per installation: overlapping runs would revoke each other's fresh root and leave the
 * file naming a revoked one. The lock is the kernel's (`flock`): it is released when the holder's descriptor closes, a
 * crashed run included, so there is no stale lock to take over and no look-then-act between two waiters.
 */
function withControlLock<T>(env: NodeJS.ProcessEnv, run: () => T): T {
  const lock = acquireKernelLock(`${consoleControlPath(env)}.lock`, LOCK_WAIT_MS);
  if (!lock) throw new Error("Another Console control change is running; try again");
  try {
    return run();
  } finally {
    lock.release();
  }
}

/** Marks the technical agent this feature created, so `off` never deletes an agent the owner made with the same id. */
const TECHNICAL_AGENT_MARK = "consoleControlTechnicalAgent";

function ownsTechnicalAgent(): boolean {
  return dbGetAgent(CONSOLE_CONTROL_AGENT_ID)?.defaults?.[TECHNICAL_AGENT_MARK] === true;
}

/**
 * Delete the technical agent and its data, only when it still carries the mark. The mark is read again inside one write
 * transaction (`BEGIN IMMEDIATE`): the normal agent commands do not take the control lock, so a row replaced between a
 * check and the delete would otherwise go; here no other writer gets in between, and an unmarked agent stays.
 */
function deleteTechnicalAgent(): void {
  getDb()
    .transaction(() => {
      if (ownsTechnicalAgent()) dbDeleteAgent(CONSOLE_CONTROL_AGENT_ID);
    })
    .immediate();
}

export function issueConsoleControl(
  issuedBy: string,
  binding: ConsoleControlBinding,
  env: NodeJS.ProcessEnv = process.env,
): ConsoleControlState {
  return withControlLock(env, () => issueUnlocked(issuedBy, binding, env));
}

function issueUnlocked(issuedBy: string, binding: ConsoleControlBinding, env: NodeJS.ProcessEnv): ConsoleControlState {
  if (dbGetAgent(CONSOLE_CONTROL_AGENT_ID) && !ownsTechnicalAgent()) {
    throw new Error(
      `An agent named ${CONSOLE_CONTROL_AGENT_ID} already exists and was not created by Console control; rename or remove it, then turn control on`,
    );
  }
  revokeUnlocked(env);
  // A technical identity only: no tools (`explicit-only` with nothing granted), created with its mark in one step so a
  // crash never leaves an unmarked agent behind, and a working directory of its own: a folder of the state directory,
  // 0700, never a shared temporary path another local user could prepare first.
  const cwd = technicalAgentDir(env);
  // One write transaction: the row, its mark and its profile land together or not at all, and an agent another command
  // created meanwhile under the same id makes the insert fail and the whole step roll back.
  getDb()
    .transaction(() => {
      dbCreateAgent({ id: CONSOLE_CONTROL_AGENT_ID, cwd });
      dbUpdateAgent(CONSOLE_CONTROL_AGENT_ID, {
        defaults: {
          ...buildAgentRuntimePermissionsDefaults(null, { profile: "explicit-only" }),
          [TECHNICAL_AGENT_MARK]: true,
        },
      });
    })
    .immediate();
  const record = createRuntimeContext({
    kind: CONSOLE_CONTROL_KIND,
    agentId: CONSOLE_CONTROL_AGENT_ID,
    capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "config:console-control" }],
    metadata: { label: "console-control", issuedBy },
    ttlMs: CONSOLE_CONTROL_TTL_MS,
  });
  const state: ConsoleControlFile = {
    version: 1,
    contextId: record.contextId,
    contextKey: record.contextKey,
    issuedAt: record.createdAt,
    issuedBy,
    expiresAt: record.expiresAt ?? record.createdAt + CONSOLE_CONTROL_TTL_MS,
    binding,
  };
  const path = consoleControlPath(env);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch (error) {
    // A root nobody can find through the file must not stay live.
    revokeRuntimeContext(record.contextId, { cascade: true, reason: "console-control-publish-failed" });
    deleteTechnicalAgent();
    try {
      rmSync(temp, { force: true });
    } catch {
      // no-cause: A leftover temporary file holds a revoked key; the publish failure below is what the owner sees.
    }
    throw new Error("Could not write the Console control file; control stays off", { cause: error });
  }
  // A root left by a crashed run, or created outside this lock: only this one stays.
  revokeUnlocked(env, record.contextId);
  return {
    contextId: state.contextId,
    contextKey: state.contextKey,
    issuedAt: state.issuedAt,
    issuedBy,
    expiresAt: state.expiresAt,
    binding,
  };
}

/**
 * Turn control off: revoke every live control context of this installation with its whole lineage (a child issued from
 * one dies with it), then remove the file. It reads neither the Console login nor the file to find them, so a missing or
 * unreadable file, or a broken login, never leaves a root alive. `keep` spares the one just issued. Returns the revoked
 * context ids.
 */
export function revokeConsoleControl(env: NodeJS.ProcessEnv = process.env): string[] {
  return withControlLock(env, () => revokeUnlocked(env));
}

function revokeUnlocked(env: NodeJS.ProcessEnv, keep?: string): string[] {
  const revoked: string[] = [];
  for (const context of dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })) {
    if (context.contextId === keep) continue;
    revokeRuntimeContext(context.contextId, { cascade: true, reason: "console-control-off" });
    revoked.push(context.contextId);
  }
  if (!keep) {
    rmSync(consoleControlPath(env), { force: true });
    // The technical agent exists only while control is on; an agent the owner made with the same id is not ours.
    deleteTechnicalAgent();
  }
  return revoked;
}

/**
 * The Console login as control sees it: the login when it can be read, null only when there is provably none (no saved
 * selection: a logout). A selection that cannot be read, or a selected login the secret store does not give back now (a
 * keychain locked after sleep, a prompt denied, a helper that failed), throws: that is not a logout.
 */
export function readControlLogin(env: NodeJS.ProcessEnv = process.env): CloudCredentials | null {
  const userId = readSelectedCloudAuthUserIdStrict(env);
  if (!userId) return null;
  const credentials = readCloudCredentialsForUser(userId, env);
  if (!credentials) throw new Error("The selected Console login cannot be read now");
  return credentials;
}

/**
 * The control credential the relay may use now: live, and still bound to the Console login the owner consented to. A
 * proven logout or a different login (another account, organization, installation or Console) ends control here, so
 * the owner must run `ravi console control on` again for the new login. A login that cannot be read now is uncertain,
 * not a logout: control stays as it is (not revoked, not renewed) and this round returns null, so the relay tries again.
 */
export function liveConsoleControl(
  login: () => CloudCredentials | null = () => readControlLogin(),
  env: NodeJS.ProcessEnv = process.env,
): ConsoleControlState | null {
  const control = readConsoleControl(env);
  if (!control) {
    // Control that ended by itself (expired or revoked elsewhere) leaves nothing behind: file and technical agent go.
    const file = readFile(consoleControlPath(env));
    if (file) endControlGeneration(env, file.contextId, "console-control-ended");
    return null;
  }
  let current: CloudCredentials | null;
  try {
    current = login();
  } catch {
    // no-cause: A login that cannot be read is uncertain; nothing is revoked and the next round reads it again.
    return null;
  }
  if (current && sameBinding(control.binding, loginBinding(current))) {
    const renewed = renewConsoleControl(control);
    if (!renewed) endControlGeneration(env, control.contextId, "console-control-ended");
    return renewed;
  }
  endControlGeneration(
    env,
    control.contextId,
    current ? "console-control-login-changed" : "console-control-logged-out",
  );
  return null;
}

/**
 * End one control generation: revoke its credential, remove its file and the technical agent. Only the generation
 * observed, under the same lock as `on` and `off`: an `on` that landed meanwhile is not touched, and the file and agent
 * it created stay.
 */
function endControlGeneration(env: NodeJS.ProcessEnv, contextId: string, reason: string): void {
  try {
    withControlLock(env, () => {
      if (readFile(consoleControlPath(env))?.contextId !== contextId) return;
      revokeRuntimeContext(contextId, { cascade: true, reason });
      rmSync(consoleControlPath(env), { force: true });
      deleteTechnicalAgent();
    });
  } catch (error) {
    // no-cause: Another `on` or `off` holds the lock; the next round reads the state it left and acts on it.
    void error;
  }
}

/**
 * Extend a live control by a full TTL when less than half is left; a revoked or expired one is never revived. When the
 * renewal loses (an `off` landed, or another round renewed first), the context is read again: null when it is no longer
 * live, so the relay never starts a wait for a control that ended.
 */
export function renewConsoleControl(control: ConsoleControlState, now = Date.now()): ConsoleControlState | null {
  if (control.expiresAt - now > CONSOLE_CONTROL_TTL_MS / 2) return control;
  const renewed = dbRenewConsoleControlContext(control.contextId, control.expiresAt, CONSOLE_CONTROL_TTL_MS, now);
  if (renewed?.expiresAt) return { ...control, expiresAt: renewed.expiresAt };
  const current = resolveRuntimeContextById(control.contextId);
  if (!current || current.kind !== CONSOLE_CONTROL_KIND || !current.expiresAt || current.expiresAt <= now) return null;
  return { ...control, expiresAt: current.expiresAt };
}
