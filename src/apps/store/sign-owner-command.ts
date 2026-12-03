/**
 * `apps index sign` asked from a turn: the owner approves signing one exact
 * index file (its sha256) with one exact key (its public key). The private key
 * never leaves the host; the approval re-reads the file and the key.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { shown } from "../../permissions/grant-requests/describe-app.js";
import { registerOwnerCommand } from "../../permissions/grant-requests/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../../permissions/grant-requests/types.js";
import { signFile } from "./index-build.js";
import { ed25519PublicKeyFromPrivatePem, verifyDetachedSignature } from "./trust.js";
import { AppStoreError } from "./types.js";

export const APPS_INDEX_SIGN_COMMAND = "apps.index.sign";
const SIGNABLE = new Set(["keys.json", "index.json", "blocklist.json"]);

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function publicKeyOf(keyPath: string): string {
  return ed25519PublicKeyFromPrivatePem(readFileSync(keyPath, "utf8"));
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
  if (!SIGNABLE.has(basename(file))) {
    throw new AppStoreError(
      "APP_SIGN_FILE_UNSUPPORTED",
      `Only keys.json, index.json and blocklist.json are signed; got ${basename(file)}.`,
      2,
    );
  }
  if (!existsSync(file)) throw new AppStoreError("APP_SIGN_FILE_MISSING", `${file} does not exist.`, 1);
  return {
    profile: "owner-command",
    command: APPS_INDEX_SIGN_COMMAND,
    target: file,
    pins: { file, sha256: fileSha256(file), keyPath, publicKey: publicKeyOf(keyPath) },
  };
}

const text = (plan: OwnerCommandGrantPlan, key: string): string => String(plan.pins[key] ?? "");

registerOwnerCommand({
  command: APPS_INDEX_SIGN_COMMAND,
  describe(plan, who, language) {
    const pt = language === "pt";
    const file = shown(text(plan, "file"));
    const key = shown(text(plan, "keyPath"));
    const sha = text(plan, "sha256").slice(0, 12);
    const publicKey = shown(text(plan, "publicKey"), 60);
    return pt
      ? {
          title: "Pedido para assinar um arquivo do índice de apps",
          lines: [
            `${who} pede para assinar ${file} (sha256 ${sha}), arquivo informado pelo agente.`,
            `Chave (informada pelo agente): ${key}, pública ${publicKey}.`,
            "A assinatura grava o arquivo .sig ao lado; quem confia nessa chave passa a aceitar esse arquivo. Se o arquivo ou a chave mudarem antes da aprovação, nada é aplicado.",
          ],
          scope: `Escopo: assinatura de ${file}`,
          applied: `${file} está assinado com a chave ${publicKey}.`,
        }
      : {
          title: "App index signature requested",
          lines: [
            `${who} asks to sign ${file} (sha256 ${sha}), a file given by the agent.`,
            `Key (given by the agent): ${key}, public ${publicKey}.`,
            "Signing writes the .sig file next to it; whoever trusts that key then accepts this file. If the file or the key changes before you approve, nothing is applied.",
          ],
          scope: `Scope: signature of ${file}`,
          applied: `${file} is signed with key ${publicKey}.`,
        };
  },
  held(plan) {
    const file = text(plan, "file");
    const sig = `${file}.sig`;
    if (!existsSync(file) || !existsSync(sig) || fileSha256(file) !== plan.pins.sha256) return false;
    return verifyDetachedSignature(readFileSync(file), readFileSync(sig, "utf8").trim(), [text(plan, "publicKey")]);
  },
  apply(plan) {
    const file = text(plan, "file");
    if (!existsSync(file) || fileSha256(file) !== plan.pins.sha256) {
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
    signFile(file, pem);
    return { changed: true };
  },
});
