/**
 * The deterministic agent of the full-loop suite: a runtime provider registered under its own id, so the real session
 * dispatcher, request builder, host loop and response path run around it; only the model is replaced.
 *
 * It records every prompt it receives (what the agent "sees") and answers each one with a text that names the
 * message it answered (`eco <n>: <first line>`). A test can also hand it a step to run before answering (for example,
 * sending media the way an agent's tool would), keyed by a marker in the prompt.
 */
import { registerRuntimeProvider, unregisterRuntimeProvider } from "../runtime/provider-registry.js";
import type {
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimePromptMessage,
  RuntimeStartRequest,
  SessionRuntimeProvider,
} from "../runtime/types.js";

export const FULL_LOOP_PROVIDER_ID = "full-loop-test";
export const FULL_LOOP_MODEL = "full-loop-model";

const capabilities: RuntimeCapabilities = {
  runtimeControl: { supported: false, operations: [] },
  dynamicTools: { mode: "none" },
  execution: { mode: "sdk" },
  sessionState: { mode: "provider-session-id" },
  usage: { semantics: "terminal-event" },
  tools: { permissionMode: "ravi-host", accessRequirement: "tool_and_executable", supportsParallelCalls: false },
  systemPrompt: { mode: "append" },
  terminalEvents: { guarantee: "adapter" },
  skillVisibility: { availability: "none", loadedState: "none" },
  supportsSessionResume: false,
  supportsSessionFork: false,
  supportsPartialText: false,
  supportsToolHooks: false,
  supportsHostSessionHooks: false,
  supportsPlugins: false,
  supportsMcpServers: false,
  supportsRemoteSpawn: false,
};

export interface SeenPrompt {
  readonly agentId: string | undefined;
  readonly content: string;
  readonly env: Record<string, string>;
}

/** A tool call the agent makes before it answers: the loop sees `tool.started` and `tool.completed` for it. */
export interface AgentToolCall {
  readonly name: string;
  readonly input: unknown;
  readonly output: string;
  readonly isError?: boolean;
}

/** A step a prompt that contains `marker` runs before the agent answers; its return replaces the answer text. */
export interface AgentStep {
  readonly marker: string;
  readonly run: (prompt: SeenPrompt) => Promise<string | undefined>;
  /** Tool calls the agent makes (in order) before it answers, as a real provider reports them. */
  readonly tools?: readonly AgentToolCall[];
}

export class TestAgent {
  readonly seen: SeenPrompt[] = [];
  readonly steps: AgentStep[] = [];
  private answered = 0;

  register(): void {
    const provider: SessionRuntimeProvider = {
      id: FULL_LOOP_PROVIDER_ID,
      getCapabilities: () => capabilities,
      startSession: (request) => ({
        provider: FULL_LOOP_PROVIDER_ID,
        async interrupt() {},
        events: this.run(request),
      }),
    };
    registerRuntimeProvider(FULL_LOOP_PROVIDER_ID, () => provider);
  }

  unregister(): void {
    unregisterRuntimeProvider(FULL_LOOP_PROVIDER_ID);
  }

  private async *run(request: RuntimeStartRequest): AsyncGenerator<RuntimeEvent> {
    for await (const message of request.prompt as AsyncGenerator<RuntimePromptMessage>) {
      if (request.abortController.signal.aborted) return;
      const seen: SeenPrompt = {
        agentId: request.agentId,
        content: String(message.message.content),
        env: { ...(request.env ?? {}) },
      };
      this.seen.push(seen);
      // A real provider reports it is working before it answers (Claude's `system/status`, Codex's status items).
      yield { type: "status", status: "thinking" } as RuntimeEvent;
      const answer = ++this.answered;
      let text = `eco ${answer}: ${firstLine(seen.content)}`;
      for (const step of this.steps) {
        if (!seen.content.includes(step.marker)) continue;
        for (const [index, tool] of (step.tools ?? []).entries()) {
          const toolUseId = `toolu_${answer}_${index}`;
          yield {
            type: "tool.started",
            toolUse: { id: toolUseId, name: tool.name, input: tool.input },
          } as RuntimeEvent;
          yield {
            type: "tool.completed",
            toolUseId,
            toolName: tool.name,
            content: tool.output,
            isError: tool.isError ?? false,
          } as RuntimeEvent;
          // A real provider reports the result reached it; the host loop clears its tool barrier on this event.
          yield { type: "tool.result_delivered", toolCallId: toolUseId } as RuntimeEvent;
        }
        const replaced = await step.run(seen);
        if (replaced !== undefined) text = replaced;
      }
      yield {
        type: "assistant.message",
        text,
        metadata: { item: { id: `answer-${answer}`, phase: "final_answer" } },
      } as RuntimeEvent;
      yield { type: "turn.complete", usage: { inputTokens: 1, outputTokens: 1 } } as RuntimeEvent;
    }
  }
}

function firstLine(content: string): string {
  // The prompt carries an envelope before the message text; the answer quotes the last non-empty line, which is
  // the text the sender typed.
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  // Keep the end: the envelope comes first on that line and the typed text, which carries the test's marker, last.
  return (lines.at(-1) ?? "").slice(-160);
}
