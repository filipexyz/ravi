/**
 * Hook que reescreve comando de Bash para o wrapper de detach.
 *
 * O agente continua escrevendo o comando que quer; o comando passa a rodar dentro
 * de `ravi-jobs-exec`, que decide **pelo relógio** se ele vira job. A decisão não é
 * mais tomada aqui, por sintaxe — era exatamente isso que deixava `bun test`,
 * `docker build` e deploy presos no turno.
 *
 * Reescrita, não bloqueio: a decisão de rodar é do comando, e a de autorizar é do
 * hook de permissão (que roda antes deste). Aqui só trocamos a forma de execução.
 *
 * `run_in_background` do provider vira job do Ravi destacado na hora
 * (`RAVI_JOBS_DETACH_AFTER_MS` no mínimo do wrapper). O background nativo vive
 * dentro do processo do provider: se a sessão for despejada por inatividade, a
 * notificação de conclusão morre junto e ninguém responde (bug 081dac32). O job
 * do Ravi fica no banco, sobrevive ao despejo e entrega o desfecho pela fila
 * durável de prompts, que acorda a sessão.
 *
 * Modos:
 * - padrão: toda chamada de Bash passa pelo wrapper;
 * - `RAVI_JOBS_WRAP=0`: volta à promoção antiga, por sintaxe (rollback);
 * - `RAVI_JOBS_PROMOTE=0`: não mexe em nada.
 */

import { appToolBeforeHookWants } from "../apps/hooks/tool-before.js";
import type { HookCallbackMatcher } from "../bash/hook.js";
import { resolveDeclaredToolTimeoutMs } from "../runtime/tool-liveness.js";
import { logger } from "../utils/logger.js";
import {
  decideJobPromotion,
  buildPromotedCommand,
  resolveJobPromotionConfig,
  type JobPromotionDecision,
} from "../jobs/promotion.js";
import {
  buildWrappedBashCommand,
  DETACH_AFTER_ENV,
  isTurnBoundCommand,
  MIN_DETACH_AFTER_MS,
  shouldWrapBashCommand,
  TURN_BOUND_TOOL_TIMEOUT_MS,
} from "../jobs/detach.js";
import { ensureDetachScript, resolveDetachScriptPath } from "../jobs/detach-script.js";

const log = logger.child("hooks:jobs-promote");

export interface JobPromotionHookOptions {
  sessionName?: string | null;
  agentId?: string | null;
  cwd?: string | null;
  enabled?: boolean;
  /** Injetável no teste: evita materializar o script no estado real. */
  scriptPath?: string | null;
  /** Run inside the app tool-before hook (runtime/app-tool-before-hook.ts), after the app: never stands down. */
  composedByAppHook?: boolean;
}

export function createJobPromotionHook(options: JobPromotionHookOptions = {}): HookCallbackMatcher {
  const enabled = options.enabled ?? process.env.RAVI_JOBS_PROMOTE !== "0";

  return {
    matcher: "Bash",
    hooks: [
      async (input) => {
        try {
          if (!enabled) return {};
          const toolInput = input.tool_input as
            | { command?: string; timeout?: number; run_in_background?: unknown }
            | undefined;
          const command = toolInput?.command;
          if (!command) return {};
          // While an app's tool-before hook wants Bash for this agent, this rewrite runs inside that hook instead, over
          // the command the app left, so the turn-bound hold and the job wrapper apply to what actually runs
          // (two hooks' rewrites of one call do not compose; spec apps/hooks). It never goes off.
          if (!options.composedByAppHook && options.agentId && appToolBeforeHookWants(options.agentId, "Bash")) {
            return {};
          }
          const runInBackground = toolInput?.run_in_background === true;

          // Preso ao turno (`ravi pr publish`): nem job, nem background do provider.
          // Os dois devolvem a tool antes do fim, e o turno pode acabar com o comando
          // ainda usando o contexto dele. Fica em primeiro plano, com timeout que
          // cobre o prazo do próprio comando.
          if (isTurnBoundCommand(command)) return holdTurnBoundCommand(toolInput as Record<string, unknown>);

          if (process.env.RAVI_JOBS_WRAP === "0") {
            return promoteBySyntax(command, toolInput, options);
          }

          const scriptPath = options.scriptPath ?? resolveDetachScriptPath();
          if (!shouldWrapBashCommand(command, { scriptPath })) return {};
          // O script é gerado no começo de sessão; esta chamada cobre o caso de
          // ele ter sido apagado (limpeza de estado) sem derrubar o turno.
          const resolvedPath = options.scriptPath ?? ensureDetachScript();

          const wrapped = buildWrappedBashCommand({
            scriptPath: resolvedPath,
            command,
            sessionName: options.sessionName ?? null,
            agentId: options.agentId ?? null,
          });

          if (runInBackground && options.sessionName) {
            log.info("Moving provider background Bash to a Ravi job", { sessionName: options.sessionName });
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse" as const,
                updatedInput: {
                  ...(toolInput as Record<string, unknown>),
                  command: `${DETACH_AFTER_ENV}=${MIN_DETACH_AFTER_MS} ${wrapped}`,
                  run_in_background: false,
                },
              },
            };
          }

          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              updatedInput: { ...(toolInput as Record<string, unknown>), command: wrapped },
            },
          };
        } catch (error) {
          // Um hook que quebra a tool call por causa da própria decisão é pior que
          // rodar o comando em foreground.
          log.warn("Long-tool detach hook failed; running the command as-is", { error });
          return {};
        }
      },
    ],
  };
}

/**
 * Mantém um comando preso ao turno dentro da tool: sem background e com timeout de
 * pelo menos `TURN_BOUND_TOOL_TIMEOUT_MS`. Não mexe no que já está certo.
 */
export function holdTurnBoundCommand(toolInput: Record<string, unknown>): Record<string, unknown> {
  const declared = typeof toolInput.timeout === "number" ? toolInput.timeout : 0;
  const background = toolInput.run_in_background === true;
  if (!background && declared >= TURN_BOUND_TOOL_TIMEOUT_MS) return {};
  log.info("Holding a turn-bound command in the turn", { background, declaredTimeoutMs: declared || null });
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      updatedInput: {
        ...toolInput,
        run_in_background: false,
        timeout: Math.max(declared, TURN_BOUND_TOOL_TIMEOUT_MS),
      },
    },
  };
}

/** Rollback: política antiga, decidida antes do comando rodar. */
function promoteBySyntax(
  command: string,
  toolInput: Record<string, unknown>,
  options: JobPromotionHookOptions,
): Record<string, unknown> {
  const config = resolveJobPromotionConfig();
  const decision: JobPromotionDecision = decideJobPromotion(
    { command, declaredTimeoutMs: readDeclaredTimeoutMs(toolInput) },
    config,
  );
  if (!decision.promote) return {};

  const promoted = buildPromotedCommand({
    command,
    sessionName: options.sessionName ?? null,
    agentId: options.agentId ?? null,
    cwd: options.cwd ?? null,
  });

  log.info("Promoting long command to background job", {
    sessionName: options.sessionName ?? null,
    reason: decision.reason,
    detail: decision.detail ?? null,
  });

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      updatedInput: { ...toolInput, command: promoted },
    },
  };
}

/**
 * Timeout declarado pela tool, na semântica canônica (segundos, com margem).
 *
 * Reusa o parser do lease de inatividade em vez de reinterpretar o campo aqui: duas
 * leituras do mesmo campo divergem com o tempo. `null` quando a tool não declarou
 * nada — senão o default do lease promoveria todo comando.
 */
function readDeclaredTimeoutMs(toolInput: Record<string, unknown> | undefined): number | null {
  if (!toolInput || !Object.prototype.hasOwnProperty.call(toolInput, "timeout")) return null;
  const resolved = resolveDeclaredToolTimeoutMs(toolInput);
  return Number.isFinite(resolved) && resolved > 0 ? resolved : null;
}
