import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { ContractError, CONTRACT_EXIT_USAGE, contractFail } from "../agent-contract.js";
import { readHiddenSecret } from "../secret-input.js";
import { CloudAuthError } from "../../cloud-auth/errors.js";
import {
  assertConnectOwner,
  ConnectClaudeError,
  connectClaude,
  type ConnectClaudeDeps,
} from "../../runtime/provider-connect.js";
import { RaviEnvFileError } from "../../runtime/ravi-env-file.js";
import { connectClaudeReturnSchema } from "./operational-return-schemas.js";

const CONNECT_CLAUDE_HELP = `
USE
  Conecta uma credencial do Claude ao Ravi em um passo, no terminal do operador.
  Pede o código sem mostrá-lo na tela, descobre o tipo pelo começo do código,
  confere com a Anthropic ANTES de gravar e põe a credencial no pool do Claude,
  sem reiniciar o Ravi. Só o dono da instalação, no terminal do computador onde
  o Ravi roda.
    sk-ant-oat...  assinatura do Claude (gerado por \`claude setup-token\`), prioridade 0
    sk-ant-api...  chave da API da Anthropic (cobrada por uso), prioridade -10
  O Ravi escolhe pela prioridade do pool. Uma credencial usada fora do pool
  (como CLAUDE_CODE_OAUTH_TOKEN) só vale se estiver na lista:
  \`ravi runtime credentials status\`.

DESCONECTAR (vale na hora, sem reiniciar)
  ravi runtime credentials disable <id>
  ravi runtime env unset RAVI_CLAUDE_<12 hex>
  A saída do connect imprime o id, o slot e se ainda resta credencial utilizável.

DO NOT USE
  Não cole o código no chat (Slack, WhatsApp): o Ravi só explica este comando.
  Não passe o código como argumento: ele ficaria no histórico do shell.
  Para ajustes finos do pool (prioridade, modelos, agentes) use
  \`ravi runtime credentials add\`.

EXAMPLES
  ravi connect claude
  ravi connect claude --stdin < arquivo-com-o-codigo
  ravi connect claude --skip-verify      (sem rede; testa no primeiro uso)

ON ERROR
  SECRET_NOT_CLAUDE    → o código não começa com sk-ant-oat nem sk-ant-api
  SECRET_REJECTED      → a Anthropic recusou; nada foi gravado
  INPUT_REQUIRED       → sem terminal interativo: use --stdin
  ENV_FILE_UNAVAILABLE → o arquivo ~/.ravi/.env não pôde ser escrito
  ENV_FILE_BUSY        → outro ravi está gravando; rode de novo em alguns segundos
  ENV_WRITE_UNCERTAIN  → rode de novo com o mesmo código: completa o que faltou
  OWNER_REQUIRED       → só o dono da instalação, no terminal do host

FONTES
  src/cli/commands/connect.ts
  src/runtime/provider-connect.ts
`;

function printPayload(payload: unknown, asJson: boolean, human: () => void): void {
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else human();
}

export type ConnectCommandDeps = ConnectClaudeDeps & {
  readSecret?: typeof readHiddenSecret;
};

@Group({
  name: "connect",
  description: "Connect a model provider credential in one step (operator terminal)",
  scope: "admin",
})
export class ConnectCommands {
  constructor(private readonly deps: ConnectCommandDeps = {}) {}

  @Command({
    name: "claude",
    description:
      "Connect a Claude credential (sk-ant-oat or sk-ant-api) to the pool: hidden prompt, verify, no restart",
    helpAfter: CONNECT_CLAUDE_HELP,
  })
  @CliOnly()
  @CommandAccess({
    kind: "mutate",
    resource: "runtime.providers.claude",
    action: "connect",
    risk: "high",
  })
  @Returns(connectClaudeReturnSchema)
  async claude(
    @Option({ flags: "--stdin", description: "Read the code from redirected stdin instead of the hidden prompt" })
    fromStdin = false,
    @Option({ flags: "--skip-verify", description: "Do not check the code with Anthropic before saving" })
    skipVerify = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const op = "connect claude";
    try {
      // Before the prompt: a caller that is not the installation owner is never asked for the code.
      assertConnectOwner();
    } catch (err) {
      // no-cause: A fixed Portuguese refusal; no code was read.
      const message = err instanceof Error ? err.message : "Recusado.";
      contractFail(op, "OWNER_REQUIRED", message, {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic(message, { operation: op }),
      });
    }
    let secret: string;
    try {
      secret = await (this.deps.readSecret ?? readHiddenSecret)({
        fromStdin,
        prompt: "Cole o código do Claude (sk-ant-...) e tecle Enter; ele não aparece na tela: ",
      });
    } catch (err) {
      // no-cause: The reader's messages are fixed strings; the typed code is never part of them.
      const message =
        err instanceof CloudAuthError && /requires --stdin/.test(err.message)
          ? "Este terminal não é interativo. Rode `ravi connect claude --stdin < arquivo-com-o-codigo`."
          : err instanceof CloudAuthError && /cancelled/.test(err.message)
            ? "Cancelado. Nada foi gravado."
            : "Não consegui ler o código. Nada foi gravado.";
      contractFail(op, "INPUT_REQUIRED", message, {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic(message, { operation: op }),
      });
    }

    try {
      const result = await connectClaude({ secret, verify: !skipVerify }, this.deps);
      if (result.outcome === "rejected") {
        contractFail(op, "SECRET_REJECTED", result.message, {
          asJson,
          details: { retryable: false, suggestedAction: "Gere um código novo e rode ravi connect claude de novo" },
          diagnostic: errorDiagnostic(result.message, { operation: op }),
        });
      }
      printPayload(result, asJson, () => console.log(result.message));
      return result;
    } catch (err) {
      if (err instanceof ContractError) throw err;
      if (err instanceof ConnectClaudeError) {
        contractFail(op, err.code, err.message, {
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          diagnostic: errorDiagnostic(err, { operation: op }),
        });
      }
      if (err instanceof RaviEnvFileError) {
        // The file is written before the pool: only ENV_WRITE_UNCERTAIN may have stored the code, and running
        // the command again completes or repeats it either way.
        const message =
          err.code === "ENV_WRITE_UNCERTAIN"
            ? "A gravação do código pode ter terminado ou não. Rode ravi connect claude de novo com o mesmo código: ele completa o que faltou."
            : err.code === "ENV_FILE_BUSY"
              ? "Outro comando do Ravi está gravando o arquivo de configuração (~/.ravi/.env.lock). Nada foi conectado. Rode de novo em alguns segundos; se continuar ocupado e nenhum ravi estiver rodando, apague ~/.ravi/.env.lock e rode de novo."
              : `Não consegui gravar o código no arquivo de configuração do Ravi (${err.code}). Nada foi conectado.`;
        contractFail(op, err.code, message, {
          asJson,
          diagnostic: errorDiagnostic(err, { operation: op }),
        });
      }
      throw err;
    }
  }
}
