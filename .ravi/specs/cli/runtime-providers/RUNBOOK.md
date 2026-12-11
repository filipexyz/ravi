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
cópias). Nunca passe o código
como argumento e nunca o cole num chat; se ele foi colado num chat, revogue-o na
Anthropic e use um novo. Antes de começar, leia "Limites conhecidos desta
versão" no fim desta seção.

Onde aparece `'rcred_...'`, troque pelo id que
`ravi runtime credentials list --provider claude --all --limit 500` mostra,
mantendo as aspas.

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
passe outro rótulo, por exemplo `--label 'claude-oauth-equipe'`. Isso cria
outro cadastro sobre a mesma variável; veja "Variável compartilhada".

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

O `select` é uma **prévia local**: roda no seu terminal com o seletor do pool,
não na conversa. Ele sai com código 0 mesmo quando não escolhe nada, então leia
a primeira linha (`Selected ...` ou `No eligible runtime credential selected.`).

O que a prévia **não** mede:

- o agente, o modelo e o perfil de tarefa da sessão de verdade: a prévia usa só
  os que você passar (`--agent`, `--model`, `--task-profile`), e uma lista de
  modelos ou de agentes do cadastro muda o resultado;
- o segredo que o daemon tem: a prévia confere o segredo no ambiente do seu
  terminal. Um valor que só o seu shell tem aparece como disponível, mas o
  daemon não o vê. Um valor novo no `.env` só chega ao daemon depois do restart;
- os cadastros além dos 500 primeiros do Claude, contando os desativados: o
  seletor lê só esses 500, tanto na prévia quanto na conversa.

Na dúvida, use a seção "Restaurar".

### 5. Validação real

A validação de verdade é a primeira conversa que **seleciona o id novo**. Para
isso, o agente precisa usar o Claude (em `ravi agents show main`, a linha
`Provider` deve dizer `claude`; trocar o provider de um agente é uma decisão à
parte, com `ravi agents set main provider claude`) e o id
novo precisa ser o primeiro elegível na prévia. Para uma assinatura, este comando
pergunta à Anthropic pelo uso da janela com o código guardado, sem gastar cota:

```bash
ID='rcred_...'
ravi runtime credentials usage "$ID"
```

Para um código do `setup-token`, a resposta esperada é `unsupported` (o código
foi aceito, mas só serve para inferência). `provider_auth_rejected` quer dizer
código recusado, e `secret_unavailable` quer dizer que a variável não está neste
terminal. O `usage` e o `select` leem primeiro um valor exportado no seu shell e
só depois o `.env`. Rode-os num terminal em que
`env | grep -c -E '^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)='` imprima `0`.

Uma chave com -10 fica atrás de uma assinatura e não é testada enquanto a
assinatura atender. Para forçar o teste da chave, desative a assinatura por
alguns minutos. Nesse intervalo, toda conversa do Claude usa a chave, com
cobrança por uso:

```bash
SUB='rcred_...'
ravi runtime credentials disable "$SUB"
```

Abra uma conversa curta com o agente e confira que ele respondeu. Depois:

```bash
ravi runtime credentials enable "$SUB"
```

### Variável compartilhada

Desativar um id (`disable`) tira só aquele cadastro da escolha. Remover a
variável (`env unset`) apaga o segredo de **todos** os cadastros que apontam para
ela: rodar o `add` duas vezes, ou usar dois rótulos de `configure`, cria
cadastros que quebram juntos. Antes de cada `unset`, conte as referências:

```bash
ravi runtime credentials list --all --limit 500 --json | grep -c 'env:CLAUDE_CODE_'
ravi runtime credentials list --all --limit 500 --json | grep -c 'env:ANTHROPIC_API_'
```

Se o número da variável que você vai remover for maior que 1, outro cadastro
(mesmo desativado) usa o mesmo segredo. Nesse caso não rode o `unset`: o
`disable` já basta para parar de usar o seu id. A contagem é conservadora: nomes
parecidos também contam.

### Desconectar uma assinatura

```bash
ID='rcred_...'
ravi runtime credentials disable "$ID"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
ravi runtime credentials list --all --limit 500 --json | grep -c 'env:CLAUDE_CODE_'
```

Só se o número acima for 1:

```bash
ravi runtime env unset CLAUDE_CODE_OAUTH_TOKEN
ravi daemon restart -m "disconnect Claude credential"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

### Desconectar uma chave de API

```bash
ID='rcred_...'
ravi runtime credentials disable "$ID"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
ravi runtime credentials list --all --limit 500 --json | grep -c 'env:ANTHROPIC_API_'
```

Só se o número acima for 1:

```bash
ravi runtime env unset ANTHROPIC_API_KEY
ravi daemon restart -m "disconnect Claude credential"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

O `disable` vale na hora. O segredo só sai da memória do daemon depois do
restart. Se qualquer `select` destes blocos disser `No eligible runtime credential
selected.`, as conversas do Claude daquele agente não começam até você restaurar.
Um código que sobre no `.env` não entra no lugar: o pool continua configurado,
mesmo só com cadastros desativados.

### Restaurar

Não conecte "de novo do zero". O `configure` reaproveita o cadastro desativado
de mesmo rótulo (`created=false`) e não o reativa, e um segundo `add` cria outro
id. Copie o código e siga, conforme o tipo.

Assinatura:

```bash
ID='rcred_...'
pbpaste | ravi runtime providers claude configure --stdin
pbcopy < /dev/null
ravi runtime credentials enable "$ID"
ravi daemon restart -m "restore Claude credential"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

Se o cadastro tinha outro rótulo, acrescente o mesmo `--label` à primeira linha
do `configure`.

Chave de API:

```bash
ID='rcred_...'
pbpaste | ravi runtime env set ANTHROPIC_API_KEY --stdin
pbcopy < /dev/null
ravi runtime credentials enable "$ID"
ravi daemon restart -m "restore Claude credential"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

### Limites conhecidos desta versão

- **Segredo no ambiente de processos administrativos (em correção no core).** O
  CLI do Ravi carrega o `~/.ravi/.env` no próprio ambiente e o repassa aos
  processos que ele abre. Entre eles estão o PM2 no `daemon restart` e as
  consultas ao PM2. Então o segredo pode ficar no ambiente desses processos e na
  lista que o PM2 salva. Até a correção sair:
  - rode o procedimento num terminal novo, sem essas variáveis exportadas: o
    comando abaixo deve imprimir `0`;

    ```bash
    env | grep -c -E '^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)='
    ```

  - isso evita cópias vindas do seu shell, mas não a herança feita pelo próprio
    CLI;
  - se você suspeita do host, revogue o código na Anthropic e conecte um novo.
- **Interrupção no meio da gravação.** Se um comando que grava o `.env` for
  interrompido (Ctrl-C, queda de energia, processo morto), podem sobrar
  `~/.ravi/.env.lock` e um temporário `~/.ravi/.env.<id>.tmp`, em modo 0600 e com
  os segredos. O sintoma é `ENV_FILE_BUSY` nas tentativas seguintes. Não repita o
  comando às cegas e não apague esses arquivos. Deixe o diretório como está (faça
  uma cópia à parte) e peça ajuda a quem mantém o Ravi: a recuperação assistida é
  um trabalho separado.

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
