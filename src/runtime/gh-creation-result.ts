import { parse as parseShell } from "shell-quote";
import { confirmPendingGhCreation, creationCommandHash, startGhCreation } from "../hooks/gh-follow-pending.js";
import { logger } from "../utils/logger.js";
import type { RuntimeEvent, RuntimeToolUse } from "./types.js";

const log = logger.child("gh-creation-result");

function shellCommand(tool: RuntimeToolUse): string | undefined {
  if (!/^(bash|shell|exec_command)$/i.test(tool.name)) return;
  const input = tool.input as { command?: unknown; cmd?: unknown } | undefined;
  const raw = input?.command ?? input?.cmd;
  return typeof raw === "string" && raw.trim() ? raw : undefined;
}

// Only the final command may supply the URL. A pipeline or a later command
// could print an unrelated URL or turn a failed creation into shell success.
function creationCommand(raw: string): string | undefined {
  if (!raw.includes("gh") || !raw.includes("create")) return;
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
  type Creation = ReturnType<typeof startGhCreation>;
  const calls = new Map<string, { originalHash?: string; creation?: Creation }>();
  function track(id: string, raw: string, originalHash?: string) {
    const command = creationCommand(raw);
    const creation = command ? startGhCreation(sessionKey, id, command) : undefined;
    // An edit arrives after authorization. It must pin the approved revision
    // now, even if the original command wasn't itself a creation.
    if (!originalHash && !creation?.revision) return;
    if (creation) {
      for (const call of calls.values()) {
        if (call.creation?.hash === creation.hash) {
          call.creation.ambiguous = true;
          creation.ambiguous = true;
        }
      }
    }
    calls.set(id, { originalHash, creation });
  }
  return (event: RuntimeEvent) => {
    try {
      if (event.type === "turn.complete" || event.type === "turn.failed" || event.type === "turn.interrupted") {
        calls.clear();
      } else if (event.type === "tool.started") {
        const { id } = event.toolUse;
        const raw = shellCommand(event.toolUse);
        if (!id || !raw) return;
        track(id, raw, creationCommandHash(raw));
      } else if (event.type === "tool.command_rewritten") {
        const { toolUseId, originalCommand, command } = event;
        const prior = calls.get(toolUseId);
        // Consume the original even on mismatch, parse failure or missing row.
        // An edit cannot revive an ambiguous call or replace a pinned revision.
        calls.delete(toolUseId);
        if (
          prior?.originalHash !== creationCommandHash(originalCommand) ||
          prior.creation?.ambiguous ||
          prior.creation?.revision
        )
          return;
        track(toolUseId, command);
      } else if (event.type === "tool.completed" && event.toolUseId) {
        const call = calls.get(event.toolUseId)?.creation;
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
