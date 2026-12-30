/**
 * Console control credential.
 *
 * The Console is one more client of this installation's gateway, with no authority of its own. The owner turns that on at
 * the host terminal by issuing a gateway credential with the operator's power (`admin system:*`, the same capability as the
 * `admin-bootstrap` key). The key never leaves this installation: it lives in a 0600 file next to the state and only the
 * outbound relay (`relay.ts`) attaches it, to calls that arrive through the connection the installation itself opened.
 * Revoking the context turns control off: the gateway answers the next call with 401 and the relay stops.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dbCreateAgent, dbGetAgent } from "../router/router-db.js";
import {
  ADMIN_BOOTSTRAP_AGENT_ID,
  createRuntimeContext,
  resolveRuntimeContextById,
  revokeRuntimeContext,
} from "../runtime/context-registry.js";
import { getRaviStateDir } from "../utils/paths.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { readCloudCredentials } from "../cloud-auth/storage.js";

export const CONSOLE_CONTROL_KIND = "console-control";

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
  binding: ConsoleControlBinding;
}

export function consoleControlPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "console-control.json");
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
  if (!record || record.kind !== CONSOLE_CONTROL_KIND) return null;
  return {
    contextId: file.contextId,
    contextKey: file.contextKey,
    issuedAt: file.issuedAt,
    issuedBy: file.issuedBy,
    binding: file.binding,
  };
}

/** Issue the control credential. Any previous one is revoked first, so there is one per installation. */
export function issueConsoleControl(
  issuedBy: string,
  binding: ConsoleControlBinding,
  env: NodeJS.ProcessEnv = process.env,
): ConsoleControlState {
  revokeConsoleControl(env);
  if (!dbGetAgent(ADMIN_BOOTSTRAP_AGENT_ID)) {
    dbCreateAgent({ id: ADMIN_BOOTSTRAP_AGENT_ID, cwd: getRaviStateDir(env) });
  }
  const record = createRuntimeContext({
    kind: CONSOLE_CONTROL_KIND,
    agentId: ADMIN_BOOTSTRAP_AGENT_ID,
    capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "config:console-control" }],
    metadata: { label: "console-control", issuedBy },
  });
  const state: ConsoleControlFile = {
    version: 1,
    contextId: record.contextId,
    contextKey: record.contextKey,
    issuedAt: record.createdAt,
    issuedBy,
    binding,
  };
  const path = consoleControlPath(env);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
  return { contextId: state.contextId, contextKey: state.contextKey, issuedAt: state.issuedAt, issuedBy, binding };
}

/**
 * Turn control off: revoke the context with its whole lineage (a child the Console issued from it dies with it), then
 * remove the file. Returns the revoked context id, or null when nothing was on.
 */
export function revokeConsoleControl(env: NodeJS.ProcessEnv = process.env): string | null {
  const path = consoleControlPath(env);
  const file = readFile(path);
  let revoked: string | null = null;
  if (file) {
    const live = resolveRuntimeContextById(file.contextId);
    if (live) {
      revokeRuntimeContext(file.contextId, { cascade: true, reason: "console-control-off" });
      revoked = file.contextId;
    }
  }
  rmSync(path, { force: true });
  return revoked;
}

/**
 * The control credential the relay may use now: live, and still bound to the Console login the owner consented to. A
 * logout or a different login (another account, organization, installation or Console) ends control here, so the
 * owner must run `ravi console control on` again for the new login.
 */
export function liveConsoleControl(
  login: () => CloudCredentials | null = () => readCloudCredentials(),
  env: NodeJS.ProcessEnv = process.env,
): ConsoleControlState | null {
  const control = readConsoleControl(env);
  if (!control) return null;
  const current = login();
  if (current && sameBinding(control.binding, loginBinding(current))) return control;
  revokeConsoleControl(env);
  return null;
}
