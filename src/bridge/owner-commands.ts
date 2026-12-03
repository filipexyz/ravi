/**
 * `bridge enroll` and `bridge revoke` asked from a turn: the owner approves the
 * exact enrollment (file sha256, id, issuer, organization, epoch) or the exact
 * revocation (id and current epoch), and the approval re-checks them.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { shown } from "../permissions/grant-requests/describe-app.js";
import { safeId } from "../permissions/grant-requests/labels.js";
import { registerOwnerCommand } from "../permissions/grant-requests/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../permissions/grant-requests/types.js";
import { runtimeIdentity } from "./auth.js";
import { bridgeStateDir, type Enrollment } from "./store.js";
import {
  BridgeEnrollError,
  checkEnrollment,
  currentEnrollment,
  readEnrollmentFile,
  revokeEnrollment,
  writeEnrollment,
} from "./enroll.js";

export const BRIDGE_ENROLL_COMMAND = "bridge.enroll";
export const BRIDGE_INIT_COMMAND = "bridge.init";

/** A short, comparable fingerprint of the authority's public key: sha256 of the key text, first 32 hex. */
export function keyFingerprint(publicKey: string): string {
  return createHash("sha256").update(publicKey.trim()).digest("hex").slice(0, 32);
}
export const BRIDGE_REVOKE_COMMAND = "bridge.revoke";

const text = (plan: OwnerCommandGrantPlan, key: string): string => String(plan.pins[key] ?? "");

/** The plan for enrolling the document at `path`, checked now as the terminal would. */
export function buildBridgeEnrollPlan(path: string): OwnerCommandGrantPlan {
  const { enrollment, sha256 } = readEnrollmentFile(path);
  // The exact document already in place is not a replacement: the plan is built so the core answers
  // "already in place" instead of the epoch rule. Same epoch with any other field stays invalid.
  const stored = currentEnrollment(enrollment.id);
  const { previousEpoch } =
    stored && sameEnrollment(stored, enrollment) ? { previousEpoch: stored.epoch } : checkEnrollment(enrollment);
  return {
    profile: "owner-command",
    command: BRIDGE_ENROLL_COMMAND,
    target: enrollment.id,
    pins: {
      path,
      sha256,
      enrollmentId: enrollment.id,
      orgId: enrollment.orgId,
      issuer: enrollment.issuer,
      issuerKeyId: enrollment.issuerKeyId,
      issuerKeyFingerprint: keyFingerprint(enrollment.issuerPublicKey),
      installationId: enrollment.installationId,
      epoch: enrollment.epoch,
      active: enrollment.active,
      previousEpoch,
    },
  };
}

function sameEnrollment(left: Enrollment, right: Enrollment): boolean {
  const keys = Object.keys(right).sort() as (keyof Enrollment)[];
  return keys.length === Object.keys(left).length && keys.every((key) => left[key] === right[key]);
}

/** The plan for revoking one enrollment, pinned to its current epoch. */
export function buildBridgeRevokePlan(id: string): OwnerCommandGrantPlan {
  const value = currentEnrollment(id);
  if (!value) throw new BridgeEnrollError("NOT_FOUND", "Enrollment not found");
  return {
    profile: "owner-command",
    command: BRIDGE_REVOKE_COMMAND,
    target: value.id,
    pins: {
      enrollmentId: value.id,
      orgId: value.orgId,
      issuer: value.issuer,
      epoch: value.epoch,
      active: value.active,
    },
  };
}

registerOwnerCommand({
  command: BRIDGE_ENROLL_COMMAND,
  describe(plan, who, language) {
    const pt = language === "pt";
    const id = safeId(text(plan, "enrollmentId"));
    const org = safeId(text(plan, "orgId"));
    const issuer = shown(text(plan, "issuer"), 80);
    const epoch = Number(plan.pins.epoch);
    const previous = plan.pins.previousEpoch;
    const file = shown(text(plan, "path"));
    const sha = safeId(text(plan, "sha256")).slice(0, 12);
    const keyId = shown(text(plan, "issuerKeyId"), 60);
    const fingerprint = safeId(text(plan, "issuerKeyFingerprint"));
    const installation = safeId(text(plan, "installationId"));
    return pt
      ? {
          title: "Pedido para ligar a ponte humana do Console",
          lines: [
            `${who} pede para registrar a autoridade do Console ${issuer} (organização ${org}) nesta instalação.`,
            `Chave da autoridade, do arquivo informado pelo agente: id ${keyId} (o id que o Console dá à chave; confira com o Console).`,
            `Impressão digital calculada pelo Ravi (sha256 do texto da chave pública, 32 hex): ${fingerprint}. O Console pode não mostrar esse valor; ele serve para comparar este pedido com outro arquivo.`,
            `Instalação ${installation}, do arquivo informado pelo agente (só exibida; o Ravi não guarda o id da própria instalação para conferir).`,
            `Registro ${id}, época ${epoch}${previous === null ? " (novo)" : ` (substitui a época ${previous})`}, ${plan.pins.active ? "ativo" : "inativo"}.`,
            `Arquivo (informado pelo agente): ${file} (sha256 ${sha}).`,
            "Quem essa autoridade aprovar passa a conversar com os agentes desta instalação pelo Console. Se o arquivo mudar antes da aprovação, nada é aplicado.",
          ],
          scope: `Escopo: ponte humana, registro ${id}`,
          applied: `A ponte do Console ${issuer} está registrada (época ${epoch}).`,
        }
      : {
          title: "Console human bridge enrollment requested",
          lines: [
            `${who} asks to pin the Console authority ${issuer} (organization ${org}) on this installation.`,
            `Authority key, from the file the agent gave: id ${keyId} (the id the Console gives the key; compare it with the Console).`,
            `Fingerprint computed by Ravi (sha256 of the public key text, 32 hex): ${fingerprint}. The Console may not show this value; it lets you compare this request with another file.`,
            `Installation ${installation}, from the file the agent gave (shown only; Ravi does not hold its own installation id to check it).`,
            `Enrollment ${id}, epoch ${epoch}${previous === null ? " (new)" : ` (replaces epoch ${previous})`}, ${plan.pins.active ? "active" : "inactive"}.`,
            `File (given by the agent): ${file} (sha256 ${sha}).`,
            "People that authority approves can then talk to this installation's agents from the Console. If the file changes before you approve, nothing is applied.",
          ],
          scope: `Scope: human bridge, enrollment ${id}`,
          applied: `The Console bridge ${issuer} is enrolled (epoch ${epoch}).`,
        };
  },
  held(plan) {
    const value = currentEnrollment(text(plan, "enrollmentId"));
    return (
      value !== null &&
      value.epoch === Number(plan.pins.epoch) &&
      value.active === plan.pins.active &&
      value.issuer === plan.pins.issuer &&
      value.orgId === plan.pins.orgId &&
      value.issuerKeyId === plan.pins.issuerKeyId &&
      keyFingerprint(value.issuerPublicKey) === plan.pins.issuerKeyFingerprint
    );
  },
  apply(plan) {
    const { enrollment, sha256 } = readEnrollmentFile(text(plan, "path"));
    if (sha256 !== plan.pins.sha256) {
      throw new BridgeEnrollError(
        "INVALID_ENROLLMENT",
        "The enrollment file changed after the request; nothing was applied. Ask again.",
      );
    }
    if (
      keyFingerprint(enrollment.issuerPublicKey) !== plan.pins.issuerKeyFingerprint ||
      enrollment.issuerKeyId !== plan.pins.issuerKeyId ||
      enrollment.installationId !== plan.pins.installationId
    ) {
      throw new BridgeEnrollError(
        "INVALID_ENROLLMENT",
        "The authority key in the enrollment changed after the request; nothing was applied. Ask again.",
      );
    }
    const { previousEpoch } = checkEnrollment(enrollment);
    if (previousEpoch !== plan.pins.previousEpoch) {
      throw new BridgeEnrollError(
        "EPOCH_REQUIRED",
        `Enrollment ${enrollment.id} changed after the request (epoch ${previousEpoch ?? "none"}); nothing was applied. Ask again.`,
      );
    }
    writeEnrollment(enrollment);
    return { changed: true };
  },
});

registerOwnerCommand({
  command: BRIDGE_REVOKE_COMMAND,
  describe(plan, who, language) {
    const pt = language === "pt";
    const id = safeId(text(plan, "enrollmentId"));
    const issuer = shown(text(plan, "issuer"), 80);
    const org = safeId(text(plan, "orgId"));
    return pt
      ? {
          title: "Pedido para desligar a ponte humana do Console",
          lines: [
            `${who} pede para desligar o registro ${id} da autoridade ${issuer} (organização ${org}).`,
            "As conversas abertas pelo Console com essa autoridade expiram, e ninguém dela fala com os agentes até um novo registro.",
          ],
          scope: `Escopo: ponte humana, registro ${id}`,
          applied: `O registro ${id} da ponte do Console está desligado.`,
        }
      : {
          title: "Console human bridge revocation requested",
          lines: [
            `${who} asks to disable enrollment ${id} of the authority ${issuer} (organization ${org}).`,
            "The Console conversations of that authority expire, and nobody from it talks to the agents until a new enrollment.",
          ],
          scope: `Scope: human bridge, enrollment ${id}`,
          applied: `Enrollment ${id} of the Console bridge is disabled.`,
        };
  },
  held(plan) {
    const value = currentEnrollment(text(plan, "enrollmentId"));
    return value !== null && value.active === false;
  },
  apply(plan) {
    revokeEnrollment(text(plan, "enrollmentId"), Number(plan.pins.epoch));
    return { changed: true };
  },
});

/** The plan for creating this runtime's bridge identity; refused when one already exists (it is never replaced). */
export function buildBridgeInitPlan(): OwnerCommandGrantPlan {
  return {
    profile: "owner-command",
    command: BRIDGE_INIT_COMMAND,
    target: "identity",
    pins: { dir: bridgeStateDir() },
  };
}

export function bridgeIdentityExists(): boolean {
  return existsSync(join(bridgeStateDir(), "identity.json"));
}

registerOwnerCommand({
  command: BRIDGE_INIT_COMMAND,
  describe(_plan, who, language) {
    return language === "pt"
      ? {
          title: "Pedido para criar a identidade da ponte do Console",
          lines: [
            `${who} pede para criar a identidade desta máquina para a ponte humana do Console (um par de chaves local).`,
            "Ela não confia em ninguém sozinha: só um registro aprovado depois liga a ponte. Uma identidade que já existe nunca é trocada.",
          ],
          scope: "Escopo: ponte humana, identidade desta máquina",
          applied: "A identidade da ponte do Console foi criada.",
        }
      : {
          title: "Console bridge identity requested",
          lines: [
            `${who} asks to create this machine's identity for the Console human bridge (a local key pair).`,
            "It trusts nobody by itself: only an enrollment approved later turns the bridge on. An existing identity is never replaced.",
          ],
          scope: "Scope: human bridge, this machine's identity",
          applied: "The Console bridge identity was created.",
        };
  },
  held: () => bridgeIdentityExists(),
  apply(plan) {
    if (plan.pins.dir !== bridgeStateDir()) {
      throw new BridgeEnrollError(
        "INVALID_ENROLLMENT",
        "The bridge state folder changed after the request; nothing was created.",
      );
    }
    if (bridgeIdentityExists()) return { changed: false };
    mkdirSync(bridgeStateDir(), { recursive: true, mode: 0o700 });
    runtimeIdentity(bridgeStateDir());
    return { changed: true };
  },
});
