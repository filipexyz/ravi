/**
 * Runtime credential secrets kept by Ravi itself, so a model key needs neither the env file nor the daemon's
 * process environment. The value lives in the credential file store (`credentials/file-backend.ts`: 0700/0600 under
 * the Ravi state directory, owned by the host account) under the provider `ravi-runtime`; the runtime
 * credential binding keeps only `ravi-secret:<connection>`. The resolver reads the file on every session start, so a
 * secret written here is used by the next session with no daemon restart.
 *
 * The reference names a connection, never a file: the file is derived inside the `ravi-runtime` namespace, so a
 * `ravi-secret:` binding cannot point at a secret another feature stored in the same directory. The namespace is a
 * convention between writers: the credential broker does not refuse the `ravi-runtime` provider yet (follow-up).
 */

import { createHash } from "node:crypto";
import { deleteFileSecret, fileSecretRef, readFileSecret, writeFileSecret } from "../credentials/file-backend.js";

const RUNTIME_SECRET_PROVIDER = "ravi-runtime";
const RUNTIME_SECRET_REF_PREFIX = "ravi-secret:";
const RUNTIME_SECRET_REF_RE = /^ravi-secret:([a-z0-9][a-z0-9._-]{0,127})$/;

/**
 * The connection that holds a secret of the credential with this id. Derived from the id, never from the label: a
 * label can be renamed and then reused by a new credential, and two credentials must never share one secret. A
 * rotation passes a fresh `rotationNonce`, so every attempt writes under a reference no one else writes: a stored
 * value never changes under a reference, and two concurrent rotations never touch each other's value. The binding
 * is switched to the new reference in the transaction that moves the revision on.
 */
export function runtimeSecretConnection(runtimeProvider: string, credentialId: string, rotationNonce?: string): string {
  const provider = runtimeProvider.toLowerCase().replace(/[^a-z0-9]/g, "") || "runtime";
  const seed = rotationNonce ? `${credentialId}#${rotationNonce}` : credentialId;
  return `${provider}-${createHash("sha256").update(seed).digest("hex").slice(0, 32)}`;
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

/** Removes the secret a `ravi-secret:` reference names. Best effort: returns false when it was already gone. */
export function deleteRuntimeSecret(secretRef: string): boolean {
  const match = RUNTIME_SECRET_REF_RE.exec(secretRef);
  if (!match) throw new Error("Invalid runtime secret reference.");
  return deleteFileSecret(fileSecretRef(RUNTIME_SECRET_PROVIDER, match[1]));
}
