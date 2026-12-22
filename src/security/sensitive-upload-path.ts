import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve, sep } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { followedSpecialFileKind, safeRealpathSync } from "../fs/safe-realpath.js";

/**
 * Files Ravi never uploads or sends as media to a channel, whoever asks.
 *
 * A send of a file is not approved by anyone: the bot posts what it is told to
 * post. What stops a credential from leaving is this refusal, applied to the
 * file before any byte is read. It is a refusal with a fixed reason, never a
 * question: there is no card and no override.
 *
 * Refused:
 * - anything under the Ravi state directory or `~/.ravi` (state, credentials,
 *   `.env`, `device.db`, keys, the outbound media area);
 * - anything under `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`,
 *   `~/.config/gcloud`, `~/.config/gh`, and the files `~/.netrc`, `~/.npmrc`,
 *   `~/.pgpass`, `~/.git-credentials`;
 * - by name anywhere: `.env` and `.env.<anything>` except `.env.example`,
 *   `.env.sample` and `.env.template`; SSH private keys (`id_rsa`,
 *   `id_ecdsa`, `id_ed25519`, `id_dsa`); `*.pem`, `*.key`, `*.p12`, `*.pfx`,
 *   `*.jks`, `*.keystore`;
 * - a regular file with more than one hard link: `realpath` cannot tell a hard
 *   link from the original, so a hard link to a protected file made elsewhere
 *   would otherwise pass. Copying the file gives it a single link.
 *
 * Both the path as given and its real path are checked, so a symlink into a
 * protected place is refused too.
 */
export type SensitiveUploadReason =
  | "not_found"
  | "unresolvable"
  | "ravi_state"
  | "credential_directory"
  | "credential_file"
  | "secret_file_name"
  | "hard_link"
  | "not_regular_file";

export class SensitiveUploadPathError extends Error {
  constructor(
    readonly reason: SensitiveUploadReason,
    message: string,
  ) {
    super(message);
    this.name = "SensitiveUploadPathError";
  }
}

const HOME_DIRECTORIES = [".ravi", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gcloud", ".config/gh"];
const HOME_FILES = [".netrc", ".npmrc", ".pgpass", ".git-credentials"];
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const PRIVATE_KEY_NAMES = new Set(["id_rsa", "id_ecdsa", "id_ed25519", "id_dsa"]);
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];

const MESSAGES: Record<Exclude<SensitiveUploadReason, "not_found" | "unresolvable">, string> = {
  not_regular_file:
    "A named pipe, socket or device cannot be uploaded or sent as media; send a regular file (reading a pipe would block).",
  ravi_state: "A file inside the Ravi state directory cannot be uploaded or sent as media.",
  credential_directory:
    "A file inside a credentials directory (~/.ssh, ~/.aws, ...) cannot be uploaded or sent as media.",
  credential_file: "A credentials file (~/.netrc, ~/.npmrc, ...) cannot be uploaded or sent as media.",
  secret_file_name: "A secret file (.env, a private key, a certificate key) cannot be uploaded or sent as media.",
  hard_link: "A file with more than one hard link cannot be uploaded or sent as media; send a copy of it.",
};

function variants(path: string): string[] {
  const out = new Set([resolve(path)]);
  try {
    out.add(safeRealpathSync(path));
  } catch {
    // no-cause: a root that does not exist holds no file to protect; the resolved path above still covers it.
  }
  return [...out];
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function secretName(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (name === ".env" || (name.startsWith(".env.") && !ENV_TEMPLATES.has(name))) return true;
  if (PRIVATE_KEY_NAMES.has(name)) return true;
  return SECRET_EXTENSIONS.some((extension) => name.endsWith(extension));
}

/**
 * Why `filePath` must not leave as an upload, or `null` when it may. The real
 * path is checked against every protected place; `home` and `stateDir` are
 * overridable for tests only.
 */
export function sensitiveUploadReason(
  filePath: string,
  options: { home?: string; stateDir?: string } = {},
): SensitiveUploadReason | null {
  const absolute = resolve(filePath);
  let real: string | undefined;
  let missing: "not_found" | "unresolvable" | undefined;
  try {
    real = safeRealpathSync(absolute);
  } catch (error) {
    // no-cause: the answer is a fixed reason; the error text would only echo the path.
    missing = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "not_found" : "unresolvable";
  }
  // Location and name are checked first, so a protected path is refused as
  // such even when it cannot be resolved.
  const home = options.home ?? homedir();
  const paths = real ? [absolute, real] : [absolute];
  const stateRoots = [...variants(options.stateDir ?? getRaviStateDir()), ...variants(resolve(home, ".ravi"))];
  if (paths.some((path) => stateRoots.some((root) => inside(path, root)))) return "ravi_state";
  const credentialRoots = HOME_DIRECTORIES.filter((dir) => dir !== ".ravi").flatMap((dir) =>
    variants(resolve(home, dir)),
  );
  if (paths.some((path) => credentialRoots.some((root) => inside(path, root)))) return "credential_directory";
  const credentialFiles = HOME_FILES.flatMap((file) => variants(resolve(home, file)));
  if (paths.some((path) => credentialFiles.includes(path))) return "credential_file";
  if (paths.some(secretName)) return "secret_file_name";
  if (missing || !real) return missing ?? "unresolvable";
  try {
    const stat = statSync(real);
    if (stat.isFile() && stat.nlink > 1) return "hard_link";
  } catch {
    // no-cause: the answer is a fixed refusal reason; a stat failure on a path that just resolved means the file cannot be sent, and its text would only echo the path.
    return "unresolvable";
  }
  return null;
}

/** True for the reasons that name a protected file; `not_found` and `unresolvable` are not among them. */
function isSensitiveReason(
  reason: SensitiveUploadReason | null,
): reason is Exclude<SensitiveUploadReason, "not_found" | "unresolvable" | "not_regular_file"> {
  return reason !== null && reason !== "not_found" && reason !== "unresolvable" && reason !== "not_regular_file";
}

/**
 * Refuses a protected file, and only that: a path that does not resolve is
 * left to the caller's own read, which reports it. For a reader that already
 * owns the "file is missing" error (automatic delivery reads verified bytes).
 */
export function assertNotSensitiveUploadPath(
  filePath: string,
  options: { home?: string; stateDir?: string } = {},
): void {
  const reason = sensitiveUploadReason(filePath, options);
  if (isSensitiveReason(reason)) throw new SensitiveUploadPathError(reason, MESSAGES[reason]);
}

/** The real path of a file that may leave as an upload, or a `SensitiveUploadPathError` with a fixed message. */
export function assertUploadablePath(filePath: string, options: { home?: string; stateDir?: string } = {}): string {
  const reason = sensitiveUploadReason(filePath, options);
  if (reason === "not_found") {
    throw new SensitiveUploadPathError(reason, `File not found: ${resolve(filePath)}`);
  }
  if (reason === "unresolvable") {
    throw new SensitiveUploadPathError(reason, "The file cannot be resolved.");
  }
  if (reason) throw new SensitiveUploadPathError(reason, MESSAGES[reason]);
  const real = safeRealpathSync(resolve(filePath));
  // A pipe, socket or device passes every refusal above (it is not a protected file) but the reader that follows would
  // park on it: refuse it here, where every uploader already passes, so no caller has to remember to.
  if (followedSpecialFileKind(real)) {
    throw new SensitiveUploadPathError("not_regular_file", MESSAGES.not_regular_file);
  }
  return real;
}
