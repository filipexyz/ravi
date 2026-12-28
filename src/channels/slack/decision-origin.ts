import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";
import { decisionBlocks, type SlackThreadCardDecision } from "./thread-card.js";
import type { ChatRecord } from "../../router/router-db.js";

type Chat = Pick<ChatRecord, "channel" | "instanceId" | "platformChatId" | "rawProvenance">;

/** Use the bound thread's address, never the delivery receipt or text supplied by the asker. */
export function decisionOriginLink(
  record: Pick<SlackThreadLifecycleRecord, "platformChatId" | "providerThreadId" | "instanceId">,
  thread: Chat,
  root: Chat | null,
) {
  const { platformChatId: channel, providerThreadId: ts } = record;
  if (!/^[CDG][A-Z0-9]{1,31}$/.test(channel) || !ts || !/^\d{6,12}\.\d{1,9}$/.test(ts)) return;
  const teams = new Set<string>();
  const declarations: unknown[] = [];
  for (const [chat, address] of [
    [root, channel],
    [thread, channel + "#" + ts],
  ] as const) {
    if (!chat) continue;
    if (chat.instanceId !== record.instanceId || chat.channel !== "slack" || chat.platformChatId !== address) return;
    const proof = chat.rawProvenance;
    if (!proof) continue;
    const { teamId: team, eventTeamId, payloadTeamId, localTeamId, sourceTeamId, originTeamId } = proof;
    // A user's membership can differ in Slack Connect. A disputed source cannot select a workspace.
    declarations.push(sourceTeamId, originTeamId, localTeamId);
    // Socket Mode can fall back to an account name when neither Slack team field is present.
    if ("eventTeamId" in proof && "payloadTeamId" in proof && eventTeamId == null && payloadTeamId == null) continue;
    if ([eventTeamId, payloadTeamId].some((id) => id != null && id !== team)) return;
    if (team == null) continue;
    if (typeof team !== "string" || !/^T[A-Z0-9]{1,31}$/.test(team)) return;
    teams.add(team);
  }
  if (teams.size !== 1) return;
  const [team] = teams;
  if (declarations.some((id) => id != null && id !== team)) return;
  return `<slack://channel?team=${team}&id=${channel}&thread_ts=${ts}|Abrir thread de origem>`;
}

export function originBlock(link: string) {
  return { type: "section", text: { type: "mrkdwn", text: link, verbatim: true } };
}

export function privateCardLayout(view: SlackThreadCardDecision, id: string, link?: string) {
  const blocks = decisionBlocks([view], id);
  const { options, question } = view;
  if (!options?.length)
    blocks.unshift({
      type: "section",
      text: { type: "plain_text", text: question ?? "Decisão", emoji: false },
    });
  // Both private layouts start with the plain-text question.
  if (link) blocks.splice(1, 0, originBlock(link));
  return blocks;
}
