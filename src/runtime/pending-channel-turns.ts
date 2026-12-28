import { projectChannelRuntimeEvent } from "../channels/runtime-events.js";
import { logger } from "../utils/logger.js";
import type { RuntimeUserMessage } from "./host-session.js";

const log = logger.child("runtime:pending-channel-turns");

export async function terminalizePendingChannelMessages(
  sessionName: string,
  messages: RuntimeUserMessage[],
): Promise<void> {
  for (const message of messages) {
    const metadata = message.launchPrompt?._channelBackend;
    if (!metadata) continue;
    try {
      await projectChannelRuntimeEvent({
        metadata,
        event: { type: "turn.interrupted" },
      });
    } catch (error) {
      log.warn("Failed to terminalize pending channel turn", {
        sessionName,
        turnId: metadata.binding.turnId,
        error,
      });
    }
  }
}
