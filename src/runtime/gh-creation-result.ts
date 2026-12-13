import { parse as parseShell } from "shell-quote";
import { confirmPendingGhCreation, startGhCreation } from "../hooks/gh-follow-pending.js";
import { logger } from "../utils/logger.js";
import type { RuntimeEvent, RuntimeToolUse } from "./types.js";

const log = logger.child("gh-creation-result");

// Only the final command may supply the URL. A pipeline or a later command
// could print an unrelated URL or turn a failed creation into shell success.
function creationCommand(tool: RuntimeToolUse): string | undefined {
  if (!/^(bash|shell|exec_command)$/i.test(tool.name)) return;
  const input = tool.input as { command?: unknown; cmd?: unknown } | undefined;
  const raw = input?.command ?? input?.cmd;
  if (typeof raw !== "string" || !raw.includes("gh") || !raw.includes("create")) return;
  let command = raw.trim();
  let words = parseShell(command);
  if (
    words.length === 3 &&
    /^(?:\/bin\/)?(?:ba|z)?sh$/.test(String(words[0])) &&
    /^-l?c$/.test(String(words[1])) &&
    typeof words[2] === "string"
  ) {
    command = words[2].trim();
    words = parseShell(command);
  }
  if (/[\r\n]/.test(command)) return;
  let start = 0;
  for (const [index, word] of words.entries()) {
    if (typeof word === "string") continue;
    if (!("op" in word) || word.op !== "&&") return;
    if (
      words[start] !== "cd" &&
      !(words[start] === "git" && ["checkout", "switch", "push"].includes(String(words[start + 1])))
    )
      return;
    start = index + 1;
  }
  if (!/(?:^|\/)gh$/.test(String(words[start])) || words[start + 1] !== "pr" || words[start + 2] !== "create") return;
  return command;
}

function resultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  const blocks = Array.isArray(content) ? content : (content as { content?: unknown })?.content;
  if (!Array.isArray(blocks) || blocks.length !== 1) return;
  const block = blocks[0]?.type === "content" ? blocks[0].content : blocks[0];
  return block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

// Scope the correlation to this runtime session and turn. Retain no command
// bodies. A parallel identical call has no unique pre-execution observation.
export function createGhCreationObserver(sessionKey: string) {
  const calls = new Map<string, ReturnType<typeof startGhCreation>>();
  return (event: RuntimeEvent) => {
    try {
      if (event.type === "turn.complete" || event.type === "turn.failed" || event.type === "turn.interrupted") {
        calls.clear();
      } else if (event.type === "tool.started") {
        const { id } = event.toolUse;
        const command = creationCommand(event.toolUse);
        if (!id || !command) return;
        const started = startGhCreation(sessionKey, id, command);
        for (const call of calls.values()) {
          if (call.hash === started.hash) {
            call.ambiguous = true;
            started.ambiguous = true;
          }
        }
        calls.set(id, started);
      } else if (event.type === "tool.completed" && event.toolUseId) {
        const call = calls.get(event.toolUseId);
        calls.delete(event.toolUseId);
        if (!call || call.ambiguous || event.isError || !sessionKey) return;
        const item = event.rawEvent?.item as { status?: string; exit_code?: number; exitCode?: number } | undefined;
        if ((item?.status && item.status !== "completed") || (item?.exit_code ?? item?.exitCode ?? 0) !== 0) return;
        if (event.isError !== false && item?.status !== "completed" && event.rawEvent?.type !== "user") return;
        const text = resultText(event.content)?.trim();
        // The merged output of a first push may include a /pull/new/<branch> suggestion.
        // Only numbered PR links identify candidates, including links earlier on the same line.
        if (!text || text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi)?.length !== 1) return;
        const match = /(?:^|\n)https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/i.exec(text);
        if (!match || !Number.isSafeInteger(Number(match[2]))) return;
        confirmPendingGhCreation(sessionKey, call, match[1]!, Number(match[2]));
      }
    } catch (error) {
      // Avoid logging command arguments or tool output on parse failure.
      log.warn("Could not confirm pending GitHub creation", { cause: error instanceof Error ? error.name : "unknown" });
    }
  };
}
