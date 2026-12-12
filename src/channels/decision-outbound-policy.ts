import { getDb } from "../router/router-db.js";
import type { ChannelOutboundJob } from "./outbound-stream.js";

/**
 * Upgrade boundary for both the durable publisher and messages already in transit.
 * Ownership can change on re-ask. Check the exact delivery's frozen revision, never message text.
 */
export function obsoleteDecisionPublication({ request }: ChannelOutboundJob): boolean {
  const { content, idempotencyKey } = request;
  if (content.type === "chat_action" && content.actionId === "message.edit")
    return Boolean(content.threadCard?.decisions?.length);
  if (content.type !== "text" || !/^decision:[^:]+:question:\d+$/.test(idempotencyKey)) return false;
  const row = getDb()
    .query(
      "SELECT json_extract(h.snapshot_json,'$.ownerType') AS owner FROM decision_deliveries d " +
        "JOIN decision_history h ON h.decision_id=d.decision_id AND h.type='asked' " +
        "AND json_extract(h.snapshot_json,'$.revision')=d.revision WHERE d.id=? AND d.kind='question'",
    )
    .get(idempotencyKey) as { owner: string } | null;
  // Missing provenance cannot authorize an old public notice.
  return row?.owner !== "agent" && row?.owner !== "unassigned";
}
