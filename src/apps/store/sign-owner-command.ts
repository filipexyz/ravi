/**
 * `apps index sign` asked from a turn: the owner approves signing one exact
 * index file with one exact key, and the card shows what the signature
 * vouches for. The private key never leaves the host.
 *
 * Only `index.json` and `blocklist.json` are signable from a turn: `keys.json`
 * is the root of trust (which keys the installation accepts), and rotating it
 * stays in the operator's terminal. The key must live in the Ravi signing-key
 * folder. The approval reads the file once, checks the sha256 of those bytes
 * and signs those same bytes, so a file swapped after the check is never what
 * gets signed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { shown } from "../../permissions/grant-requests/describe-app.js";
import { registerOwnerCommand } from "../../permissions/grant-requests/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../../permissions/grant-requests/types.js";
import { writeFileAtomic } from "./paths.js";
import { ed25519PublicKeyFromPrivatePem, signDetached, verifyDetachedSignature } from "./trust.js";
import { AppStoreError, appBlocklistFileSchema, appIndexFileSchema } from "./types.js";
import { safeRealpathSync } from "../../fs/safe-realpath.js";

export const APPS_INDEX_SIGN_COMMAND = "apps.index.sign";
const SIGNABLE_FROM_TURN = new Set(["index.json", "blocklist.json"]);
/** How many apps or blocklist entries the card lists by name. */
const MAX_LISTED = 15;

/** Where signing keys must live to be used from a turn (`RAVI_APP_SIGNING_KEYS_DIR`, default `~/.ravi-keys`). */
export function appSigningKeysDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.RAVI_APP_SIGNING_KEYS_DIR || join(homedir(), ".ravi-keys"));
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const readBytes = (path: string): Uint8Array => readFileSync(path);

function insideKeysDir(keyPath: string): boolean {
  const dir = appSigningKeysDir();
  if (!existsSync(dir) || !existsSync(keyPath)) return false;
  const real = safeRealpathSync(keyPath);
  const rel = relative(safeRealpathSync(dir), real);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function publicKeyOf(keyPath: string): string {
  let pem: string;
  try {
    pem = readFileSync(keyPath, "utf8");
    return ed25519PublicKeyFromPrivatePem(pem);
  } catch (error) {
    // The message never carries the file's content: only its path.
    throw new AppStoreError(
      "APP_SIGN_KEY_INVALID",
      `${keyPath} is not a readable Ed25519 private key (PKCS#8 PEM).`,
      2,
      { cause: error instanceof Error ? error.name : "unknown" },
    );
  }
}

/** What the signature would vouch for, as one plain summary line per kind of file. */
function summarize(
  kind: string,
  data: Uint8Array,
): { serial: number; count: number; entries: string; contentsDigest: string } {
  let document: unknown;
  try {
    document = JSON.parse(Buffer.from(data).toString("utf8"));
  } catch (error) {
    throw new AppStoreError("APP_SIGN_FILE_INVALID", `The ${kind} file is not valid JSON; nothing was requested.`, 2, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (kind === "index.json") {
    const parsed = appIndexFileSchema.safeParse(document);
    if (!parsed.success) {
      throw new AppStoreError(
        "APP_SIGN_FILE_INVALID",
        "index.json is not a valid app index; nothing was requested.",
        2,
      );
    }
    const apps = Object.entries(parsed.data.apps).map(
      ([id, entry]) => `${id}@${entry.versions.map((version) => version.version).join("/")}`,
    );
    const trees = Object.entries(parsed.data.apps).flatMap(([id, entry]) =>
      entry.versions.map(
        (version) => `${id}@${version.version}:${version.treeHash}:${version.class}:${version.status}`,
      ),
    );
    // The source the index names is part of what the signature vouches for.
    trees.push(`source=${parsed.data.source}`);
    return { serial: parsed.data.serial, count: apps.length, entries: listed(apps), contentsDigest: digestOf(trees) };
  }
  const parsed = appBlocklistFileSchema.safeParse(document);
  if (!parsed.success) {
    throw new AppStoreError(
      "APP_SIGN_FILE_INVALID",
      "blocklist.json is not a valid blocklist; nothing was requested.",
      2,
    );
  }
  const blocked = parsed.data.blocked
    .filter((entry) => entry.id !== "")
    .map((entry) => `${entry.id}${entry.version ? `@${entry.version}` : " (all versions)"}`);
  const canonical = parsed.data.blocked
    .filter((entry) => entry.id !== "")
    .map((entry) => `${entry.id}@${entry.version ?? "*"}:${entry.treeHash ?? "*"}`);
  return {
    serial: parsed.data.serial,
    count: blocked.length,
    entries: listed(blocked),
    contentsDigest: digestOf(canonical),
  };
}

/**
 * A short digest of what the signature covers, entry by entry (`id@version:tree`,
 * sorted): two files with the same names but other trees read differently.
 */
function digestOf(entries: readonly string[]): string {
  return sha256(Buffer.from([...entries].sort().join("\n"))).slice(0, 16);
}

function listed(items: readonly string[]): string {
  const head = items.slice(0, MAX_LISTED).join(", ");
  return items.length > MAX_LISTED ? `${head} (+${items.length - MAX_LISTED})` : head;
}

/** The plan for signing `file` with the key at `keyPath`, both absolute paths on the host. */
export function buildAppsIndexSignPlan(file: string, keyPath: string): OwnerCommandGrantPlan {
  if (!isAbsolute(file) || !isAbsolute(keyPath)) {
    throw new AppStoreError(
      "APP_SIGN_PATH_NOT_ABSOLUTE",
      "From a turn, the file and --key must be absolute paths on the host: the signing runs in the daemon.",
      2,
    );
  }
  const name = basename(file);
  if (!SIGNABLE_FROM_TURN.has(name)) {
    throw new AppStoreError(
      "APP_SIGN_FILE_UNSUPPORTED",
      name === "keys.json"
        ? "keys.json decides which keys this installation trusts; it is signed only from the operator's terminal."
        : `Only index.json and blocklist.json are signed from a turn; got ${name}.`,
      2,
      { suggestedAction: "Ask the operator to run `ravi apps index sign` from a terminal." },
    );
  }
  if (!existsSync(file)) throw new AppStoreError("APP_SIGN_FILE_MISSING", `${file} does not exist.`, 1);
  if (!insideKeysDir(keyPath)) {
    throw new AppStoreError(
      "APP_SIGN_KEY_OUTSIDE_KEYS_DIR",
      `From a turn, --key must be a file inside the Ravi signing-key folder (${appSigningKeysDir()}).`,
      2,
      { suggestedAction: "Put the key in that folder (or set RAVI_APP_SIGNING_KEYS_DIR on the host) and ask again." },
    );
  }
  const resolved = safeRealpathSync(file);
  const data = readBytes(resolved);
  const summary = summarize(name, data);
  return {
    profile: "owner-command",
    command: APPS_INDEX_SIGN_COMMAND,
    target: resolved,
    pins: {
      file: resolved,
      kind: name,
      size: data.byteLength,
      sha256: sha256(data),
      serial: summary.serial,
      count: summary.count,
      entries: summary.entries,
      contentsDigest: summary.contentsDigest,
      keyPath: safeRealpathSync(keyPath),
      publicKey: publicKeyOf(keyPath),
    },
  };
}

const text = (plan: OwnerCommandGrantPlan, key: string): string => String(plan.pins[key] ?? "");

registerOwnerCommand({
  command: APPS_INDEX_SIGN_COMMAND,
  describe(plan, who, language) {
    const pt = language === "pt";
    const file = shown(text(plan, "file"));
    const key = shown(text(plan, "keyPath"));
    const sha = text(plan, "sha256");
    const size = Number(plan.pins.size);
    const publicKey = shown(text(plan, "publicKey"), 60);
    const serial = Number(plan.pins.serial);
    const count = Number(plan.pins.count);
    const entries = shown(text(plan, "entries"), 600);
    const index = plan.pins.kind === "index.json";
    const digest = text(plan, "contentsDigest");
    return pt
      ? {
          title: index ? "Pedido para assinar o índice de apps" : "Pedido para assinar o blocklist de apps",
          lines: [
            `${who} pede para assinar ${file} (${size} bytes, sha256 ${sha}), arquivo informado pelo agente.`,
            index
              ? `Conteúdo, do arquivo informado pelo agente: índice serial ${serial} com ${count} app(s): ${entries || "nenhum"}.`
              : `Conteúdo, do arquivo informado pelo agente: blocklist serial ${serial} com ${count} bloqueio(s): ${entries || "nenhum"}.`,
            ...(digest
              ? [
                  index
                    ? `Resumo das entradas (sha256 da fonte e de id@versão:árvore:classe:estado, 16 hex): ${digest}; muda se qualquer um desses mudar.`
                    : `Resumo das entradas (sha256 de id@versão:árvore, 16 hex): ${digest}; muda se qualquer árvore mudar.`,
                ]
              : []),
            `Chave (na pasta de chaves do Ravi): ${key}, pública ${publicKey}.`,
            index
              ? "Quem confia nessa chave passa a aceitar esses apps e versões como publicados. Se o arquivo ou a chave mudarem antes da aprovação, nada é assinado."
              : "Quem confia nessa chave passa a aceitar esse blocklist. Se o arquivo ou a chave mudarem antes da aprovação, nada é assinado.",
          ],
          scope: `Escopo: assinatura de ${file}`,
          applied: `${file} está assinado com a chave ${publicKey}.`,
        }
      : {
          title: index ? "App index signature requested" : "App blocklist signature requested",
          lines: [
            `${who} asks to sign ${file} (${size} bytes, sha256 ${sha}), a file given by the agent.`,
            index
              ? `Contents, from the file the agent gave: index serial ${serial} with ${count} app(s): ${entries || "none"}.`
              : `Contents, from the file the agent gave: blocklist serial ${serial} with ${count} block(s): ${entries || "none"}.`,
            ...(digest
              ? [
                  index
                    ? `Entries digest (sha256 of the source and id@version:tree:class:status, 16 hex): ${digest}; it changes if any of them changes.`
                    : `Entries digest (sha256 of id@version:tree, 16 hex): ${digest}; it changes if any tree changes.`,
                ]
              : []),
            `Key (in the Ravi signing-key folder): ${key}, public ${publicKey}.`,
            index
              ? "Whoever trusts that key then accepts these apps and versions as published. If the file or the key changes before you approve, nothing is signed."
              : "Whoever trusts that key then accepts this blocklist. If the file or the key changes before you approve, nothing is signed.",
          ],
          scope: `Scope: signature of ${file}`,
          applied: `${file} is signed with key ${publicKey}.`,
        };
  },
  held(plan) {
    const file = text(plan, "file");
    const sig = `${file}.sig`;
    if (!existsSync(file) || !existsSync(sig)) return false;
    const data = readFileSync(file);
    if (sha256(data) !== plan.pins.sha256) return false;
    return verifyDetachedSignature(data, readFileSync(sig, "utf8").trim(), [text(plan, "publicKey")]);
  },
  apply: (plan) => applyAppsIndexSign(plan),
});

/**
 * Sign the approved file. `read` is the one read of the file (tests pass one
 * that swaps the file right after reading it); the bytes it returns are the
 * bytes checked and signed.
 */
export function applyAppsIndexSign(
  plan: OwnerCommandGrantPlan,
  read: (path: string) => Uint8Array = readBytes,
): { readonly changed: boolean } {
  const file = text(plan, "file");
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new AppStoreError("APP_SIGN_FILE_CHANGED", `${file} is gone; nothing was signed. Ask again.`, 1);
  }
  // One read: the bytes whose sha256 the owner approved are the bytes that get signed.
  const data = read(file);
  if (sha256(data) !== plan.pins.sha256) {
    throw new AppStoreError(
      "APP_SIGN_FILE_CHANGED",
      `${file} changed after the request; nothing was signed. Ask again.`,
      1,
    );
  }
  const pem = readFileSync(text(plan, "keyPath"), "utf8");
  if (ed25519PublicKeyFromPrivatePem(pem) !== plan.pins.publicKey) {
    throw new AppStoreError(
      "APP_SIGN_KEY_CHANGED",
      "The signing key changed after the request; nothing was signed. Ask again.",
      1,
    );
  }
  const signature = signDetached(data, pem);
  if (!verifyDetachedSignature(data, signature, [text(plan, "publicKey")])) {
    throw new AppStoreError("APP_SIGNATURE_FAILED", "The signature does not verify with its own key.");
  }
  writeFileAtomic(join(dirname(file), `${basename(file)}.sig`), `${signature}\n`);
  return { changed: true };
}
