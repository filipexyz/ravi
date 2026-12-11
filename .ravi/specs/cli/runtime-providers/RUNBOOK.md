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
autenticação nova: a proteção é você rodá-los no seu terminal. O código vai do
clipboard para o comando por stdin (`pbpaste`, no macOS), e `pbcopy < /dev/null`
limpa o clipboard logo depois (gerenciadores de histórico do clipboard guardam
cópias). Nunca passe o código como argumento e nunca o cole num chat; se ele foi
colado num chat, revogue-o na Anthropic e use um novo. Antes de começar, leia
"Limites conhecidos desta versão" no fim desta seção.

Os ids (`rcred_...`) aparecem em
`ravi runtime credentials list --provider claude --all --limit 500`.

### 1. Assinatura (`sk-ant-oat...`, gerada por `claude setup-token`)

```bash
pbpaste | ravi runtime providers claude configure --stdin
pbcopy < /dev/null
```

Grava `CLAUDE_CODE_OAUTH_TOKEN` em `~/.ravi/.env` (modo 0600) e cria o cadastro
`claude-oauth`, com prioridade 0, só para o agente `main`. Para liberar outros
agentes, troque `suporte` pelo id do agente:

```bash
pbpaste | ravi runtime providers claude configure --stdin --agents 'main,suporte'
pbcopy < /dev/null
```

`--agents` só vale quando o cadastro é criado. Se `claude-oauth` já existe (a
saída diz `created=false`), a lista de agentes não muda. Para usar outra lista,
passe outro rótulo, por exemplo `--label 'claude-oauth-equipe'`. Isso cria outro
cadastro sobre a mesma variável, e os dois usam o mesmo segredo.

### 2. Chave de API (`sk-ant-api...`, cobrada por uso)

```bash
pbpaste | ravi runtime env set ANTHROPIC_API_KEY --stdin
pbcopy < /dev/null
ravi runtime credentials add --provider claude --label claude-api --upstream anthropic --auth-method api-key --secret-env ANTHROPIC_API_KEY --target-env ANTHROPIC_API_KEY --priority -10
```

Rode o `add` uma vez só: rodá-lo de novo cria outro id sobre a mesma variável.
Sem `--agents`, o cadastro vale para todos os agentes, e tudo que ele atender é
cobrado por uso.

### 3. Aplicar

O daemon só lê `~/.ravi/.env` ao iniciar:

```bash
ravi daemon restart -m "connect Claude credential"
```

Se aparecer um aviso que cite `ravi channels restart`, rode esse comando também.

### 4. Prévia da escolha

O pool escolhe pela prioridade (a maior primeiro): uma assinatura com 0 vem antes
de uma chave com -10. Quando o pool do Claude tem qualquer cadastro, um código
que está só no `.env` e não aparece na lista não é usado.

```bash
ravi runtime credentials list --provider claude --all --limit 500
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

O `select` é uma **prévia local**, e o que ele mostra vale só para o agente
`main`, o modelo `sonnet` e o upstream `anthropic` desta linha. Outro agente,
modelo, perfil de tarefa ou upstream pode dar outro resultado; para ver outro,
troque `--agent`/`--model` (ou acrescente `--task-profile`). Ele sai com código 0
mesmo sem escolher nada, então leia a primeira linha (`Selected ...` ou
`No eligible runtime credential selected.`). A prévia também não vê:

- o segredo do daemon: ela confere o segredo no seu terminal, e um valor novo no
  `.env` só chega ao daemon depois do restart;
- os cadastros além dos 500 primeiros do Claude, contando os desativados: o
  seletor lê só esses 500.

O `select` e o `usage` leem primeiro um valor exportado no seu shell e só depois
o `.env`. Rode-os num terminal em que
`env | grep -c -E '^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)='` imprima `0`.

### 5. Validação

A validação de verdade é a primeira conversa que seleciona o id novo. Para uma
assinatura, este comando pergunta à Anthropic com o código guardado, sem gastar
cota (digite o id quando ele pedir):

```bash
printf 'id da assinatura: '; read -r ID
ravi runtime credentials usage "$ID"
```

Para um código do `setup-token`, a resposta esperada é `unsupported` (o código
foi aceito, mas só serve para inferência). `provider_auth_rejected` quer dizer
código recusado, e `secret_unavailable` quer dizer que a variável não está neste
terminal.

Uma chave de API **não é testada por este RUNBOOK**: com -10 ela fica atrás de
uma assinatura, e hoje não há comando que mostre qual id atendeu uma conversa.

### Desconectar

Desconectar aqui é só desativar um id. O `disable` vale para as próximas sessões,
sem restart do daemon. Uma sessão que já está aberta segue com a credencial que
pegou ao começar, até terminar. Para cortar na hora, reinicie essa sessão
(`ravi sessions reset <sessão>` mostra o plano, e com `--execute` reinicia) ou o
daemon (`ravi daemon restart -m "..."`). Se o código pode ter vazado, revogue-o
também na Anthropic. O segredo continua no `.env`. Remover o valor do `.env` é manutenção, e este
RUNBOOK ainda não tem receita para isso.

Digite o id quando o comando pedir. A segunda linha só desativa se o id existir e
for do Claude e do tipo certo, e só roda o `select` se o `disable` der certo. Se
aparecer `PARE`, confira com `ravi runtime credentials status "$ID"` se o id ficou
desativado antes de continuar.

Assinatura:

```bash
printf 'id da assinatura a desconectar: '; read -r ID
ravi runtime credentials status "$ID" | grep -q 'provider=claude auth=claude-oauth' && ravi runtime credentials disable "$ID" && ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet || echo "PARE: confira o id com ravi runtime credentials status"
```

Chave de API:

```bash
printf 'id da chave a desconectar: '; read -r ID
ravi runtime credentials status "$ID" | grep -q 'provider=claude auth=api-key' && ravi runtime credentials disable "$ID" && ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet || echo "PARE: confira o id com ravi runtime credentials status"
```

Se o `select` disser `No eligible runtime credential selected.`, a prévia para
`main`/`sonnet`/`anthropic` ficou sem credencial. Um código que sobre no `.env`
não entra no lugar, porque o pool continua configurado mesmo só com cadastros
desativados. Para voltar a usar o id, veja "Restaurar".

### Restaurar

O segredo não saiu do `.env`, então basta reativar o mesmo id:

```bash
printf 'id a reativar: '; read -r ID
ravi runtime credentials enable "$ID" && ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

Se o `select` continuar sem credencial depois do `enable`, pare e peça ajuda a
quem mantém o Ravi. Pode haver mais de 500 cadastros do Claude à frente desse id
(o seletor só lê 500), e nesse caso reativar o mesmo id não basta.

### Limites conhecidos desta versão

- **Segredo no ambiente de processos administrativos (em correção no core).** O
  CLI do Ravi carrega o `~/.ravi/.env` no próprio ambiente e o repassa aos
  processos que ele abre. Entre eles estão o PM2 no `daemon restart` e as
  consultas ao PM2. Então o segredo pode ficar no ambiente desses processos e na
  lista que o PM2 salva. Até a correção sair:
  - rode o procedimento num terminal novo, sem essas variáveis exportadas (a
    checagem `env | grep -c ...` da seção 4 deve imprimir `0`);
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
