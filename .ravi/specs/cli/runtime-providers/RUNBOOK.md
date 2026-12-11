# Runtime provider auth agent-first CLI contract / RUNBOOK

## Claude (token)

```bash
printf '%s' "$TOKEN" | ravi runtime providers claude configure --stdin --json
# Hub:
# POST /api/v1/runtime/providers/claude/configure
# { "token":"...", "json":true, "setProvider":true, "agents":"main" }
```

## Conectar um código do Claude pelo terminal

**Quem faz:** só o dono da instalação, no próprio terminal da máquina onde o Ravi
roda. Nunca por um agente, um chat ou um contato. Estes comandos não pedem
autenticação nova: a proteção é você rodá-los no seu terminal. Nesta receita, o
código não passa por argumento de comando, pelo histórico do shell nem pela
saída do Ravi. Nunca o cole num chat; se ele foi colado num chat, revogue-o na
Anthropic e use um novo. Antes de começar, leia "Não coberto aqui" e "Limites
conhecidos desta versão" no fim desta seção.

Esta receita cobre um caso só: conectar uma credencial **nova**, com um rótulo
**novo**, numa variável que ainda não tem valor, e conferir o cadastro criado.

Cada bloco tem um comando por linha. Depois de cada um, o texto diz o que deve
aparecer. Se aparecer outra coisa (por exemplo uma linha `code: ...`), **pare** e
não rode o passo seguinte.

### 0. Terminal e ponto de partida

Abra um terminal novo. Rode o comando da opção que você vai usar no passo 2
(A para assinatura, B para chave de API):

```bash
ravi runtime env get CLAUDE_CODE_OAUTH_TOKEN
ravi runtime env get ANTHROPIC_API_KEY
```

O da sua opção deve mostrar exatamente `CLAUDE_CODE_OAUTH_TOKEN is not set` (A)
ou `ANTHROPIC_API_KEY is not set` (B). Se mostrar outra coisa, pare:

- `...=[REDACTED]`: a variável já tem um valor no `~/.ravi/.env`, e trocá-lo não
  é coberto aqui;
- `... but it is set on this process` ou `(also set on this process)`: seu shell
  exporta a variável (por exemplo no `~/.zshrc`). Tire-a de lá, abra outro
  terminal e comece de novo.

Escolha um rótulo que ainda não existe. A lista abaixo mostra os cadastros do
Claude, um por bloco, com o id e o rótulo na primeira linha:

```bash
ravi runtime credentials list --provider claude --all --limit 500
```

Ela deve mostrar `Runtime credentials (0 returned of 0):`, ou cadastros com
rótulos diferentes do que você vai usar. Os exemplos abaixo usam
`claude-assinatura` (opção A) e `claude-api` (opção B). Se o rótulo já aparece,
escolha outro.

### 1. Arquivo do código

O código entra por stdin a partir de um arquivo que só você lê. Crie o arquivo
vazio **antes** de colar. Primeiro, confira que o nome ainda não existe; deve
aparecer `No such file or directory`, e se o arquivo já existe, pare e escolha
outro nome:

```bash
ls ~/codigo-claude.txt
```

Crie-o vazio, com acesso só seu (`umask 077`), sem sobrescrever nada (`set -C`):

```bash
(umask 077; set -C; : > ~/codigo-claude.txt)
```

Abra-o num editor de **texto puro** do terminal, como o `nano`, cole o código,
salve e saia. Não use TextEdit, Word ou Pages: eles podem gravar RTF ou outro
formato, e esse conteúdo quebra o código. O editor mostra o código na sua tela
enquanto está aberto; fechá-lo limpa a tela, e o Ravi não grava essa tela.

```bash
nano ~/codigo-claude.txt
```

Confira as permissões. A linha deve começar com `-rw-------`; se começar com
outra coisa, apague o arquivo (`rm ~/codigo-claude.txt`) e pare:

```bash
ls -l ~/codigo-claude.txt
```

Enquanto existir, o arquivo é uma cópia do código. Ele é apagado logo depois do
comando da opção que você escolher, tenha dado certo ou não.

### 2. Escolha uma opção

**Opção A, assinatura** (`sk-ant-oat...`, gerada por `claude setup-token`), só
para o agente `main`:

```bash
ravi runtime providers claude configure --stdin --label 'claude-assinatura' < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

**Opção A com outros agentes:** troque `suporte` pelo id do agente:

```bash
ravi runtime providers claude configure --stdin --agents 'main,suporte' --label 'claude-assinatura' < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

O `configure` deve mostrar
`Claude OAuth configured. credential=rcred_... created=true`. Anote o id
`rcred_...`. Ele gravou `CLAUDE_CODE_OAUTH_TOKEN` em `~/.ravi/.env` e criou o
cadastro com esse rótulo, prioridade 0, para os agentes de `--agents` (só `main`
sem a opção). Se mostrou `created=false`, pare: o rótulo já existia, e esse caso
não é coberto aqui. Se mostrou uma linha `code: ...` (por exemplo
`PAYLOAD_INVALID` com o arquivo vazio), pare.

**Opção B, chave de API** (`sk-ant-api...`, cobrada por uso):

```bash
ravi runtime env set ANTHROPIC_API_KEY --stdin < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

O `env set` deve ter mostrado `set ANTHROPIC_API_KEY=[REDACTED]`. Se não
mostrou, pare: não rode o `add`. Se mostrou:

```bash
ravi runtime credentials add --provider claude --label claude-api --upstream anthropic --auth-method api-key --secret-env ANTHROPIC_API_KEY --target-env ANTHROPIC_API_KEY --priority -10
```

O `add` deve mostrar
`Added runtime credential rcred_... (claude-api) status=healthy auth=api-key`.
Anote o id. Rode-o uma vez só: rodá-lo de novo cria outro id com o mesmo
rótulo. Sem `--agents`, o cadastro vale para todos os agentes, e tudo que ele
atender é cobrado por uso.

### 3. Aplicar

O daemon só lê `~/.ravi/.env` ao iniciar:

```bash
ravi daemon restart -m "connect Claude credential"
```

Deve terminar sem linha `code: ...`.

### 4. Conferir o cadastro

O `read` espera você digitar o id anotado no passo 2 e Enter. Depois, o `status`
mostra o registro:

```bash
read -r ID
ravi runtime credentials status "$ID"
```

A primeira linha deve ser o id seguido do rótulo entre parênteses
(`rcred_... (claude-assinatura)`), e a segunda, recuada,
`status=healthy provider=claude auth=claude-oauth` na opção A ou
`status=healthy provider=claude auth=api-key` na opção B. Se aparecer outra
coisa, pare e peça ajuda a quem mantém o Ravi.

Se já havia outros cadastros do Claude para os mesmos agentes, o novo entra no
pool ao lado deles. Qual deles atende cada sessão é decisão do pool, e esta
receita não a controla nem a prevê.

### 5. Validação

Este RUNBOOK **não valida o código**. A primeira conversa em que essa credencial
for escolhida é que mostra se a Anthropic o aceita.

### Não coberto aqui

Estas operações são do operador e não têm receita neste documento:

- trocar, desativar, reativar ou remover uma credencial já em uso, incluindo
  gravar um valor novo numa variável que já tem valor;
- usar no `configure` um rótulo que já existe: com o mesmo método, ele mostra
  `created=false` e mantém o cadastro antigo como estava; com outro método (uma
  chave de API, por exemplo), mostra `created=true` e ficam dois cadastros com o
  mesmo rótulo;
- escolher entre cadastros pela prévia (`ravi runtime credentials select`);
- remover um valor do `~/.ravi/.env`.

### Limites conhecidos desta versão

- **Segredo no ambiente de processos administrativos (em correção no core).** O
  CLI do Ravi carrega o `~/.ravi/.env` no próprio ambiente e o repassa aos
  processos que ele abre. Entre eles estão o PM2 no `daemon restart` e as
  consultas ao PM2. Então o segredo pode ficar no ambiente desses processos e na
  lista que o PM2 salva. Até a correção sair:
  - rode o procedimento num terminal novo (passo 0);
  - isso evita cópias vindas do seu shell, mas não a herança feita pelo próprio
    CLI;
  - se você suspeita do host, revogue o código na Anthropic e conecte um novo.
- **Interrupção no meio da gravação.** Se um comando que grava o `.env` for
  interrompido (Ctrl-C, queda de energia, processo morto), podem sobrar dois
  arquivos:
  - `~/.ravi/.env.lock`, vazio, que faz as tentativas seguintes darem
    `ENV_FILE_BUSY`;
  - um temporário `~/.ravi/.env.<id>.tmp`, em modo 0600, com o conteúdo novo do
    `.env`, segredos incluídos.

  Não repita o comando às cegas e não apague esses arquivos. Deixe o diretório
  como está (faça uma cópia à parte) e peça ajuda a quem mantém o Ravi: a
  recuperação assistida é um trabalho separado.

## Codex / Grok (device code)

1. `POST /api/v1/runtime/providers/codex/login/start` `{ "json":true }`
2. Show `login.verificationUrl` + `login.userCode` in Hub UI.
3. Poll `.../login/status` `{ "id":"<login.id>", "json":true }` until
   `authorized` or `failed`.
4. `POST .../login/complete` `{ "id":"<login.id>", "json":true }`.
5. On abandon: `POST .../login/cancel`.

Same paths under `/api/v1/runtime/providers/grok/login/...`.

Default homes: `$RAVI_STATE_DIR/codex` and `$RAVI_STATE_DIR/grok`
(usually `~/.ravi/codex` and `~/.ravi/grok`). Override with `CODEX_HOME` /
`GROK_HOME` via `runtime.env.set`.

## Validation

```bash
bun test src/runtime/provider-device-login.test.ts src/cli/commands/runtime-providers.test.ts
```
