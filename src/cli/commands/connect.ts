import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { ContractError, CONTRACT_EXIT_USAGE, contractFail } from "../agent-contract.js";
import { readHiddenSecret } from "../secret-input.js";
import { CloudAuthError } from "../../cloud-auth/errors.js";
import { ConnectClaudeError, connectClaude, type ConnectClaudeDeps } from "../../runtime/provider-connect.js";
import { RaviEnvFileError } from "../../runtime/ravi-env-file.js";
import { connectClaudeReturnSchema } from "./operational-return-schemas.js";

const CONNECT_CLAUDE_HELP = `
USE
  Conecta uma credencial do Claude ao Ravi em um passo, no terminal do operador.
  Pede o código sem mostrá-lo na tela, descobre o tipo pelo começo do código,
  confere com a Anthropic ANTES de gravar e deixa a credencial pronta para a
  próxima conversa, sem reiniciar o Ravi.
    sk-ant-oat...  assinatura do Claude (gerado por \`claude setup-token\`)
    sk-ant-api...  chave da API da Anthropic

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
    description: "Connect a Claude credential (sk-ant-oat or sk-ant-api): hidden prompt, verify, ready next turn",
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
        const message = `Não consegui gravar o código no arquivo de configuração do Ravi (${err.code}). Nada foi conectado.`;
        contractFail(op, err.code, message, {
          asJson,
          diagnostic: errorDiagnostic(err, { operation: op }),
        });
      }
      throw err;
    }
  }
}
