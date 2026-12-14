import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { resolveVerifiedSenderOwner } from "../approval/grantor.js";
import { isInstallationOwnerContact } from "../permissions/source/owner-contacts.js";
import { dbGetChannelBackendIngressReceiptByTurnId } from "../router/router-db.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import { applyWorkControl, sessionKeyForWork, workControl } from "./work-pause.js";

export function consumeWorkControl(
  name: string,
  prompt: RuntimeLaunchPrompt,
): (ReturnType<typeof applyWorkControl> & { receipt: string }) | null {
  const { context, source, _workControl: command, _channelBackend: backend } = prompt;
  if (
    !command ||
    workControl(command)._workControl !== command ||
    !context ||
    !source ||
    context.isGroup !== false ||
    context.isEditedMessage ||
    !context.messageId ||
    !context.senderId ||
    !context.contactId ||
    context.actorType !== "contact" ||
    source.actorType !== "contact" ||
    source.contactId !== context.contactId ||
    source.sourceMessageId !== context.messageId ||
    context.accountId !== source.accountId ||
    context.chatId !== source.chatId ||
    prompt._turnOrigin ||
    prompt._slackThreadLifecycle ||
    prompt._decisionDeliveryId ||
    prompt._taskAssignmentId ||
    prompt._taskAssigneeInput ||
    prompt.commands?.length ||
    classifyTurnProvenance({ prompt }).origin !== "human"
  )
    return null;
  const key = sessionKeyForWork(name);
  if (backend) {
    const inbound = dbGetChannelBackendIngressReceiptByTurnId(backend.binding.turnId);
    if (
      !inbound ||
      inbound.sessionKey !== key ||
      inbound.prompt?._workControl !== command ||
      !isDeepStrictEqual(inbound.prompt.context, context) ||
      !isDeepStrictEqual(inbound.prompt.source, source)
    )
      return null;
  }
  const actor = resolveVerifiedSenderOwner({
    channel: source.channel,
    accountId: source.accountId,
    instanceId: source.instanceId,
    senderId: context.senderId,
  });
  const receipt = createHash("sha256")
    .update(
      JSON.stringify([
        source.channel,
        source.accountId,
        source.instanceId,
        source.chatId,
        context.senderId,
        context.messageId,
      ]),
    )
    .digest("hex");
  if (
    actor?.ownerType !== "contact" ||
    actor.ownerId !== context.contactId ||
    !isInstallationOwnerContact(actor.ownerId)
  )
    return { receipt, reply: "Só o responsável verificado pode controlar a pausa." };
  if (!source.chatId) return null;
  const surface = createHash("sha256")
    .update(JSON.stringify([source.channel, source.accountId, source.instanceId, source.chatId, source.threadId]))
    .digest("hex");
  return { ...applyWorkControl(key, actor.ownerId, receipt, command, Date.now(), surface), receipt };
}
