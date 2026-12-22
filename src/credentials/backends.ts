import { spawnSync } from "node:child_process";
import { CredentialBrokerError } from "./errors.js";
import type { CredentialBackend, CredentialSecretDescription } from "./types.js";
import { deleteFileSecret, readFileSecret, writeFileSecret } from "./file-backend.js";

export interface SecretWriteInput {
  backend: CredentialBackend;
  provider: string;
  connection: string;
  secret: string;
  vaultMount?: string;
  vaultPath?: string;
  vaultKey?: string;
}

const DEFAULT_KEYCHAIN_SERVICE = "ravi.credentials";
const SECURITY_INTERACTIVE_LINE_BYTES = 4096;
const SECURITY_WRITE_TIMEOUT_MS = 5_000;

export interface SecretBackendDependencies {
  /** Tests inject a process runner; no test needs to write the user's Keychain. */
  spawnSync?: typeof spawnSync;
}

export async function readSecretFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const secret = Buffer.concat(chunks).toString("utf8").trim();
  if (!secret) throw new Error("No secret received on stdin.");
  return secret;
}

export async function writeSecret(input: SecretWriteInput, deps: SecretBackendDependencies = {}): Promise<string> {
  if (input.backend === "file") return writeFileSecret(input);
  if (input.backend === "keychain") {
    return writeKeychainSecret(input.provider, input.connection, input.secret, deps.spawnSync ?? spawnSync);
  }
  return writeVaultSecret(input);
}

export async function readSecret(secretRef: string, deps: SecretBackendDependencies = {}): Promise<string> {
  if (secretRef.startsWith("file:")) return readFileSecret(secretRef);
  if (secretRef.startsWith("keychain:")) return readKeychainSecret(secretRef, deps.spawnSync ?? spawnSync);
  if (secretRef.startsWith("vault:")) return readVaultSecret(secretRef);
  throw new Error(`Unsupported secret ref: ${redactSecretRef(secretRef)}`);
}

export async function deleteSecret(secretRef: string): Promise<boolean> {
  if (secretRef.startsWith("file:")) return deleteFileSecret(secretRef);
  if (secretRef.startsWith("keychain:")) return deleteKeychainSecret(secretRef);
  if (secretRef.startsWith("vault:")) return deleteVaultSecret(secretRef);
  throw new Error(`Unsupported secret ref: ${redactSecretRef(secretRef)}`);
}

/**
 * Describe a secret WITHOUT reading its value. Vault: KV v2 metadata endpoint
 * (`GET <mount>/metadata/<path>`), which returns versions and times only.
 * Any refusal (no permission, sealed, unreachable) degrades to
 * `available: false` with a fixed reason; it never throws and never falls
 * back to a data read.
 */
export async function describeSecret(
  secretRef: string,
  deps: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number; now?: number } = {},
): Promise<CredentialSecretDescription> {
  if (!secretRef.startsWith("vault:")) return { available: false, reason: "unsupported" };
  let parsed: { mount: string; path: string; key: string };
  try {
    parsed = parseVaultRef(secretRef);
  } catch {
    // no-cause: The parser error quotes the ref; the description carries only the fixed reason.
    return { available: false, reason: "invalid_ref" };
  }
  const env = deps.env ?? process.env;
  const addr = env.VAULT_ADDR?.replace(/\/+$/, "");
  const token = env.VAULT_TOKEN;
  if (!addr || !token) return { available: false, reason: "not_configured" };
  const url = vaultMetadataUrl(addr, parsed.mount, parsed.path);
  if (!url) return { available: false, reason: "invalid_ref" };
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(url, {
      method: "GET",
      headers: { "x-vault-token": token },
      // Never follow: a 3xx could point at the data endpoint or another origin, carrying the token.
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? 5_000),
    });
  } catch {
    // no-cause: Transport errors can carry the Vault URL and path; degrade to the fixed reason, never retry a data read.
    return { available: false, reason: "unreachable" };
  }
  // Fail closed on any redirect (HA standby nodes answer 307): report it, never re-request elsewhere.
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    return { available: false, reason: "redirected" };
  }
  if (response.status === 404) {
    return { available: true, exists: false, version: null, createdAt: null, updatedAt: null, deleted: false };
  }
  if (response.status === 403) return { available: false, reason: "forbidden" };
  if (response.status === 503) return { available: false, reason: "sealed" };
  if (!response.ok) return { available: false, reason: "error" };
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    // no-cause: A malformed metadata body is a backend fault with no secret to report; the item degrades to "error".
    return { available: false, reason: "error" };
  }
  const data = asRecord(asRecord(payload).data);
  const version = typeof data.current_version === "number" ? data.current_version : null;
  const versions = asRecord(data.versions);
  const current = version === null ? {} : asRecord(versions[String(version)]);
  const deletionTime = typeof current.deletion_time === "string" ? current.deletion_time : "";
  return {
    available: true,
    exists: true,
    version,
    createdAt: parseVaultTime(data.created_time),
    updatedAt: parseVaultTime(data.updated_time),
    // A future deletion_time is a scheduled delete (delete_version_after): the version is still readable.
    deleted: current.destroyed === true || isPastVaultTime(deletionTime, deps.now ?? Date.now()),
  };
}

function isPastVaultTime(value: string, now: number): boolean {
  const at = parseVaultTime(value);
  return at !== null && at <= now;
}

function parseVaultTime(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * One mount or path segment of a describable ref: starts with a letter, digit
 * or underscore, then letters, digits, `.`, `_`, `-`. Rejects `""`, `.`, `..`,
 * `%`-encodings, `\`, `?`, `#` and anything a URL parser would reinterpret.
 */
const VAULT_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * The KV v2 metadata URL for a ref, or null when the ref could reach anything
 * else. Two independent checks, both fail closed: every segment passes the
 * allowlist, and the URL as `fetch` will send it (after WHATWG normalization
 * of dot segments and encodings) is exactly `/v1/<mount>/metadata/<path>` on
 * the configured origin.
 */
export function vaultMetadataUrl(addr: string, mount: string, path: string): string | null {
  const segments = path.split("/");
  if (!VAULT_SEGMENT.test(mount) || !segments.every((segment) => VAULT_SEGMENT.test(segment))) return null;
  const url = `${addr}/v1/${mount}/metadata/${segments.join("/")}`;
  return isExactVaultMetadataUrl(url, addr, mount, segments) ? url : null;
}

/** Compares the normalized URL, never the raw string: `..` and encodings collapse before the request leaves. */
export function isExactVaultMetadataUrl(url: string, addr: string, mount: string, segments: string[]): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(url);
    base = new URL(addr);
  } catch {
    // no-cause: An unparsable Vault address or URL only means "do not call"; the caller reports invalid_ref.
    return false;
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  return (
    target.origin === base.origin &&
    target.search === "" &&
    target.hash === "" &&
    target.pathname === `${basePath}/v1/${mount}/metadata/${segments.join("/")}`
  );
}

export function redactSecretRef(secretRef: string): string {
  if (secretRef.startsWith("keychain:")) return secretRef;
  if (secretRef.startsWith("vault:")) {
    const hashIndex = secretRef.indexOf("#");
    return hashIndex === -1 ? secretRef : `${secretRef.slice(0, hashIndex)}#[redacted-key]`;
  }
  const [kind] = secretRef.split(":", 1);
  return kind ? `${kind}:[redacted]` : "[redacted]";
}

function keychainRef(provider: string, connection: string): string {
  const service = process.env.RAVI_CREDENTIALS_KEYCHAIN_SERVICE?.trim() || DEFAULT_KEYCHAIN_SERVICE;
  return `keychain:${service}/${provider}:${connection}`;
}

function parseKeychainRef(secretRef: string): { service: string; account: string } {
  const value = secretRef.slice("keychain:".length);
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) throw new Error(`Invalid keychain secret ref: ${secretRef}`);
  return { service: value.slice(0, slash), account: value.slice(slash + 1) };
}

function writeKeychainSecret(provider: string, connection: string, secret: string, spawn: typeof spawnSync): string {
  const secretRef = keychainRef(provider, connection);
  const { service, account } = parseKeychainRef(secretRef);
  if (!secret || secret.includes("\u0000") || Buffer.from(secret, "utf8").toString("utf8") !== secret) {
    throw new CredentialBrokerError("secret_unavailable", "The Keychain secret is empty or cannot be encoded.");
  }
  // Apple SecurityTool's split_line/readline parses one command per line, with
  // a 4096-byte buffer. -X accepts hex bytes: the secret never participates in
  // that grammar, including JSON quotes, backslashes and line breaks. Do not
  // append another command: its exit code could hide the write's failure.
  // https://github.com/apple-oss-distributions/Security/blob/main/SecurityTool/macOS/security.c
  const command = `add-generic-password -a ${quoteSecurityArgument(account)} -s ${quoteSecurityArgument(service)} -X ${Buffer.from(secret, "utf8").toString("hex")} -U\n`;
  if (Buffer.byteLength(command, "utf8") >= SECURITY_INTERACTIVE_LINE_BYTES) {
    throw new CredentialBrokerError("secret_unavailable", "The secret exceeds the Keychain intake limit; use Vault.");
  }
  try {
    const result = spawn("/usr/bin/security", ["-i", "-q"], {
      input: command,
      encoding: "utf8",
      // Never inherit a TTY or forward tool output: even a backend diagnostic
      // could echo stdin. Only the exit status is used, never stdout/stderr.
      stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      timeout: SECURITY_WRITE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (result.error || result.signal || result.status !== 0) {
      throw new Error("Keychain write failed");
    }
  } catch {
    // no-cause: Process errors may echo secret stdin or arguments; only the fixed Keychain failure may escape.
    throw new CredentialBrokerError("backend_unavailable", "The Keychain write failed or timed out.");
  }
  return secretRef;
}

function quoteSecurityArgument(value: string): string {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CredentialBrokerError("secret_unavailable", "Invalid Keychain destination.");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Read with `-g`, never `-w`. With `-w`, macOS prints the password as bare hex
 * when it holds a line break or another non-printable byte, and the same output
 * is indistinguishable from a password that is itself made of hex digits (a
 * multi-line Slack secret came back as hex and failed to parse). With `-g`, the
 * `password:` line on stderr is unambiguous: `0x<HEX>` for bytes, `"<text>"`
 * for printable text, nothing for an empty value. This reads items written
 * before this change the same way: the stored bytes never changed, only how
 * they are read back. stderr is never logged or put into an error: on success
 * it carries the password.
 */
function readKeychainSecret(secretRef: string, spawn: typeof spawnSync): string {
  const { service, account } = parseKeychainRef(secretRef);
  const result = spawn("/usr/bin/security", ["find-generic-password", "-a", account, "-s", service, "-g"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new CredentialBrokerError(
      "backend_unavailable",
      "The keychain backend needs the macOS `security` CLI, which is not on PATH.",
    );
  }
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (result.error || result.signal) {
    // no-cause: a process error can carry the captured output; only the fixed failure may escape.
    throw new CredentialBrokerError("backend_unavailable", "The Keychain read failed or timed out.");
  }
  if (result.status === SECURITY_ITEM_NOT_FOUND_STATUS) {
    throw new CredentialBrokerError("secret_unavailable", "The Keychain item for this connection was not found.");
  }
  if (result.status !== 0) {
    // no-cause: stderr of a find can carry the item; only the fixed failure and the exit status may escape.
    throw new CredentialBrokerError(
      "backend_unavailable",
      `The Keychain read failed (exit ${result.status ?? "none"}).`,
    );
  }
  const secret = parseSecurityPasswordLine(stderr);
  if (secret === undefined) {
    throw new CredentialBrokerError(
      "secret_unavailable",
      "The Keychain read returned a password output this backend does not recognize; refusing to guess the secret.",
    );
  }
  // Byte for byte what was stored: no trim, no line-ending change. A caller
  // that wants trimmed input trims it before writing.
  return secret;
}

/** `security` exits 44 (errSecItemNotFound) when the item does not exist, whatever the locale of its message. */
const SECURITY_ITEM_NOT_FOUND_STATUS = 44;

/**
 * The `password:` line of `security find-generic-password -g`, in the exact
 * shape Apple's SecurityTool prints (`print_buffer`, keychain_utilities.c):
 *   - empty value: `password: `
 *   - only printable bytes (0x20-0x7e, no backslash): `password: "<text>"`
 *   - otherwise: `password: 0x<UPPER HEX> ` followed, when at least one byte
 *     is printable, by ` "<render>"`, where each byte is itself if printable
 *     and not a backslash, else `\ooo` (3-digit octal).
 * Anything else (no line, more than one line, an unknown suffix, an empty or
 * odd hex marker, an annotation that does not match the hex, non-UTF-8 bytes)
 * returns undefined so the read fails closed instead of guessing.
 */
export function parseSecurityPasswordLine(stderr: string): string | undefined {
  const lines = stderr.split("\n").filter((candidate) => candidate.startsWith("password:"));
  if (lines.length !== 1) return undefined;
  const rest = (lines[0] as string).slice("password:".length);
  if (!rest.startsWith(" ")) return rest === "" ? "" : undefined;
  const value = rest.slice(1);
  if (value === "") return "";
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) return undefined;
    const text = value.slice(1, -1);
    // Apple quotes only all-printable values without a backslash; anything else would have come as hex.
    for (const char of text) if (!isSecurityPrintable(char.charCodeAt(0))) return undefined;
    return text;
  }
  const hex = /^0x([0-9A-F]+)( .*)$/.exec(value);
  if (!hex) return undefined;
  const digits = hex[1] as string;
  if (digits.length % 2 !== 0) return undefined;
  const bytes = Buffer.from(digits, "hex");
  const hasPrintable = bytes.some((byte) => isSecurityPrintable(byte));
  const expectedSuffix = hasPrintable ? `  "${renderSecurityBytes(bytes)}"` : " ";
  if (hex[2] !== expectedSuffix) return undefined;
  const text = bytes.toString("utf8");
  // The writer only stores valid UTF-8; anything else is not a secret this backend wrote.
  if (Buffer.from(text, "utf8").compare(bytes) !== 0) return undefined;
  return text;
}

function isSecurityPrintable(byte: number): boolean {
  return byte >= 0x20 && byte < 0x7f && byte !== 0x5c;
}

function renderSecurityBytes(bytes: Buffer): string {
  let out = "";
  for (const byte of bytes) {
    out += isSecurityPrintable(byte) ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, "0")}`;
  }
  return out;
}

function deleteKeychainSecret(secretRef: string): boolean {
  const { service, account } = parseKeychainRef(secretRef);
  const result = spawnSync("security", ["delete-generic-password", "-a", account, "-s", service], {
    encoding: "utf8",
  });
  if (result.status === 0) return true;
  if ((result.stderr ?? "").includes("could not be found")) return false;
  throw new Error(`security failed: ${redactSecurityError(result.stderr || result.stdout)}`);
}

function redactSecurityError(value: string): string {
  return value.replace(/(-w\s+)\S+/g, "$1[redacted]").trim();
}

function vaultRef(input: Pick<SecretWriteInput, "provider" | "connection" | "vaultMount" | "vaultPath" | "vaultKey">) {
  const mount = input.vaultMount?.trim() || "secret";
  const path = input.vaultPath?.trim() || `ravi/credentials/${input.provider}/${input.connection}`;
  const key = input.vaultKey?.trim() || "token";
  return `vault:${mount}/${path}#${key}`;
}

function parseVaultRef(secretRef: string): { mount: string; path: string; key: string } {
  const value = secretRef.slice("vault:".length);
  const hash = value.lastIndexOf("#");
  if (hash <= 0 || hash === value.length - 1)
    throw new Error(`Invalid vault secret ref: ${redactSecretRef(secretRef)}`);
  const pathPart = value.slice(0, hash);
  const slash = pathPart.indexOf("/");
  if (slash <= 0 || slash === pathPart.length - 1) {
    throw new Error(`Invalid vault secret ref: ${redactSecretRef(secretRef)}`);
  }
  return { mount: pathPart.slice(0, slash), path: pathPart.slice(slash + 1), key: value.slice(hash + 1) };
}

async function writeVaultSecret(input: SecretWriteInput): Promise<string> {
  const secretRef = vaultRef(input);
  const parsed = parseVaultRef(secretRef);
  const existing = (await readVaultData(parsed, { allowNotFound: true })) ?? {};
  await writeVaultData(parsed, { ...existing, [parsed.key]: input.secret });
  return secretRef;
}

async function readVaultSecret(secretRef: string): Promise<string> {
  const parsed = parseVaultRef(secretRef);
  const data = await readVaultData(parsed, { allowNotFound: false });
  if (!data) throw new Error(`Vault secret key not found: ${redactSecretRef(secretRef)}`);
  const value = data[parsed.key];
  if (typeof value !== "string" || !value) {
    throw new Error(`Vault secret key not found: ${redactSecretRef(secretRef)}`);
  }
  return value;
}

async function deleteVaultSecret(secretRef: string): Promise<boolean> {
  const parsed = parseVaultRef(secretRef);
  const existing = await readVaultData(parsed, { allowNotFound: true });
  if (!existing || !(parsed.key in existing)) return false;
  const next = { ...existing };
  delete next[parsed.key];
  if (Object.keys(next).length === 0) {
    await vaultRequest("DELETE", parsed);
    return true;
  }
  await writeVaultData(parsed, next);
  return true;
}

async function readVaultData(
  ref: { mount: string; path: string },
  options: { allowNotFound: boolean },
): Promise<Record<string, unknown> | null> {
  const payload = await vaultRequest("GET", ref, undefined, options);
  if (!payload) return null;
  const envelope = asRecord(payload);
  const outerData = asRecord(envelope.data);
  return asRecord(outerData.data);
}

async function writeVaultData(ref: { mount: string; path: string }, data: Record<string, unknown>): Promise<void> {
  await vaultRequest("POST", ref, { data });
}

async function vaultRequest(
  method: string,
  ref: { mount: string; path: string },
  body?: unknown,
  options: { allowNotFound?: boolean } = {},
): Promise<unknown | null> {
  const addr = process.env.VAULT_ADDR?.replace(/\/+$/, "");
  const token = process.env.VAULT_TOKEN;
  if (!addr || !token) {
    throw new CredentialBrokerError(
      "backend_unavailable",
      "VAULT_ADDR and VAULT_TOKEN are required for the vault backend.",
    );
  }
  const url = `${addr}/v1/${encodeURIComponent(ref.mount)}/data/${ref.path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const response = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      "x-vault-token": token,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 404 && options.allowNotFound) return null;
  if (!response.ok) {
    throw new Error(`Vault request failed (${response.status}) for ${ref.mount}/${ref.path}`);
  }
  if (response.status === 204) return {};
  return response.json();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
