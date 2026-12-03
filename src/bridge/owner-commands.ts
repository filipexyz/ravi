/**
 * `bridge enroll` and `bridge revoke` asked from a turn: the owner approves the
 * exact enrollment (file sha256, id, issuer, organization, epoch) or the exact
 * revocation (id and current epoch), and the approval re-checks them.
 */
import { shown } from "../permissions/grant-requests/describe-app.js";
import { safeId } from "../permissions/grant-requests/labels.js";
import { registerOwnerCommand } from "../permissions/grant-requests/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../permissions/grant-requests/types.js";
import {
  BridgeEnrollError,
  checkEnrollment,
  currentEnrollment,
  readEnrollmentFile,
  revokeEnrollment,
  writeEnrollment,
} from "./enroll.js";

export const BRIDGE_ENROLL_COMMAND = "bridge.enroll";
export const BRIDGE_REVOKE_COMMAND = "bridge.revoke";

const text = (plan: OwnerCommandGrantPlan, key: string): string => String(plan.pins[key] ?? "");

/** The plan for enrolling the document at `path`, checked now as the terminal would. */
export function buildBridgeEnrollPlan(path: string): OwnerCommandGrantPlan {
  const { enrollment, sha256 } = readEnrollmentFile(path);
  const { previousEpoch } = checkEnrollment(enrollment);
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
      epoch: enrollment.epoch,
      active: enrollment.active,
      previousEpoch,
    },
  };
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
    return pt
      ? {
          title: "Pedido para ligar a ponte humana do Console",
          lines: [
            `${who} pede para registrar a autoridade do Console ${issuer} (organização ${org}) nesta instalação.`,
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
      value.issuer === plan.pins.issuer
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
