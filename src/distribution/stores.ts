import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { applyRaviEnvFile } from "../cli/env-file.js";
import { canonicalStatePath } from "../db/state-boundary.js";
import { runtimeStateDatabasePaths } from "../db/state-paths.js";
import { pm2AllowedEnv } from "../pm2-env-allowlist.js";
import { check } from "./artifact.js";

export function storeHash(paths: readonly string[]) {
  return createHash("sha256").update(JSON.stringify(paths)).digest("hex");
}

export function effectiveStores(state: string, env: NodeJS.ProcessEnv) {
  const credentials = env.RAVI_CREDENTIALS_DB_PATH?.trim();
  check(!credentials || isAbsolute(credentials), "relative credentials database");
  const paths = runtimeStateDatabasePaths({ ...env, RAVI_STATE_DIR: state }).map((p) => canonicalStatePath(p));
  check(new Set(paths).size === paths.length, "overlapping state databases");
  return paths;
}

// Compose the two views independently. Never forward a shell-only database override to PM2.
export function agreedStores(state: string, env: NodeJS.ProcessEnv, expected?: string, snapshot?: string[]) {
  const cli = { ...env, RAVI_STATE_DIR: state };
  const daemon = pm2AllowedEnv(cli);
  applyRaviEnvFile(daemon, join(state, ".env"), true);
  check(daemon.RAVI_STATE_DIR === state, "state directory overridden");
  const hash = storeHash(effectiveStores(state, cli));
  check(hash === storeHash(effectiveStores(state, daemon)), "CLI and daemon databases differ");
  check(expected === undefined || hash === expected, "database binding changed");
  check(!snapshot || storeHash(snapshot) === hash, "snapshot databases differ");
  return hash;
}
