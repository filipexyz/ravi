/**
 * Runtime credential secrets kept by Ravi itself, so a model key needs neither the env file nor the daemon's
 * process environment. The value lives in the credential file store (`credentials/file-backend.ts`: 0700/0600 under
 * the Ravi state directory, owned by the host account) under the reserved provider `ravi-runtime`; the runtime
 * credential binding keeps only `ravi-secret:<connection>`. The resolver reads the file on every session start, so a
 * secret written here is used by the next session with no daemon restart.
 *
 * The reference names a connection, never a file: the file is derived inside the `ravi-runtime` namespace, so a
 * binding cannot point at a secret another feature stored in the same directory.
 */

import { createHash } from "node:crypto";
import { fileSecretRef, readFileSecret, writeFileSecret } from "../credentials/file-backend.js";

const RUNTIME_SECRET_PROVIDER = "ravi-runtime";
const RUNTIME_SECRET_REF_PREFIX = "ravi-secret:";
const RUNTIME_SECRET_REF_RE = /^ravi-secret:([a-z0-9][a-z0-9._-]{0,127})$/;

/** The connection that holds the secret of the credential with this label (stable, so a new value rotates in place). */
export function runtimeSecretConnection(runtimeProvider: string, label: string): string {
  const provider = runtimeProvider.toLowerCase().replace(/[^a-z0-9]/g, "") || "runtime";
  return `${provider}-${createHash("sha256").update(label).digest("hex").slice(0, 32)}`;
}

export function isRuntimeSecretRef(secretRef: string): boolean {
  return RUNTIME_SECRET_REF_RE.test(secretRef);
}

/** The connection a `ravi-secret:` reference names, or null for any other reference. */
export function runtimeSecretConnectionFromRef(secretRef: string): string | null {
  return RUNTIME_SECRET_REF_RE.exec(secretRef)?.[1] ?? null;
}

/** Stores `secret` for `connection` and returns the binding reference. Throws only the store's fixed error. */
export function writeRuntimeSecret(connection: string, secret: string): string {
  const ref = `${RUNTIME_SECRET_REF_PREFIX}${connection}`;
  if (!isRuntimeSecretRef(ref)) throw new Error("Invalid runtime secret connection.");
  writeFileSecret({ provider: RUNTIME_SECRET_PROVIDER, connection, secret });
  return ref;
}

/** Reads the secret a `ravi-secret:` reference names. Throws only the store's fixed error. */
export function readRuntimeSecret(secretRef: string): string {
  const match = RUNTIME_SECRET_REF_RE.exec(secretRef);
  if (!match) throw new Error("Invalid runtime secret reference.");
  return readFileSecret(fileSecretRef(RUNTIME_SECRET_PROVIDER, match[1]));
}
