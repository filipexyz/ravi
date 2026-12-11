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
autenticação nova: a proteção é você rodá-los no seu terminal. Nunca passe o
código como argumento e nunca o cole num chat; se ele foi colado num chat,
revogue-o na Anthropic e use um novo. Antes de começar, leia "Limites conhecidos
desta versão" no fim desta seção.

Cada bloco tem um comando por linha. Depois de cada um, o texto diz o que deve
aparecer. Se aparecer outra coisa (por exemplo uma linha `code: ...`), **pare** e
não rode o passo seguinte.

### 0. Terminal e arquivo do código

Abra um terminal novo. Os dois comandos abaixo devem mostrar `=[REDACTED]` ou
`is not set`, **sem** `(also set on this process)`. Se essa frase aparecer, a
variável está exportada no seu shell (por exemplo no `~/.zshrc`): tire-a de lá e
abra outro terminal.

```bash
ravi runtime env get CLAUDE_CODE_OAUTH_TOKEN
ravi runtime env get ANTHROPIC_API_KEY
```

O código entra por stdin a partir de um arquivo seu. Crie
`~/codigo-claude.txt` com um editor de texto, cole o código, salve, e apague o
arquivo assim que o comando do passo 1 ou 2 terminar, deu certo ou não.
Enquanto existir, o arquivo é uma cópia do código.

### 1. Assinatura (`sk-ant-oat...`, gerada por `claude setup-token`)

```bash
ravi runtime providers claude configure --stdin < ~/codigo-claude.txt
```

Deve aparecer `Claude OAuth configured. credential=rcred_... created=true`. Isso
grava `CLAUDE_CODE_OAUTH_TOKEN` em `~/.ravi/.env` (modo 0600) e cria o cadastro
`claude-oauth`, com prioridade 0, só para o agente `main`. Com `created=false`, o
cadastro já existia: se ele estava desativado, o código novo foi gravado mas o
cadastro continua desativado, então siga "Restaurar". Depois:

```bash
rm ~/codigo-claude.txt
```

Para liberar outros agentes, troque `suporte` pelo id do agente:

```bash
ravi runtime providers claude configure --stdin --agents 'main,suporte' < ~/codigo-claude.txt
```

`--agents` só vale quando o cadastro é criado. Com `created=false`, a lista de
agentes não muda. Para usar outra lista, passe outro rótulo, por exemplo
`--label 'claude-oauth-equipe'`. Isso cria outro cadastro sobre a mesma
variável, e os dois usam o mesmo segredo.

### 2. Chave de API (`sk-ant-api...`, cobrada por uso)

```bash
ravi runtime env set ANTHROPIC_API_KEY --stdin < ~/codigo-claude.txt
```

Deve aparecer `set ANTHROPIC_API_KEY=[REDACTED]`. Se não aparecer, pare: não
rode o `add`. Depois:

```bash
rm ~/codigo-claude.txt
ravi runtime credentials add --provider claude --label claude-api --upstream anthropic --auth-method api-key --secret-env ANTHROPIC_API_KEY --target-env ANTHROPIC_API_KEY --priority -10
```

O `add` deve mostrar `Added runtime credential rcred_... (claude-api)`. Rode-o uma
vez só: rodá-lo de novo cria outro id sobre a mesma variável. Sem `--agents`, o
cadastro vale para todos os agentes, e tudo que ele atender é cobrado por uso.

### 3. Aplicar

O daemon só lê `~/.ravi/.env` ao iniciar:

```bash
ravi daemon restart -m "connect Claude credential"
```

Deve terminar sem linha `code: ...`. Se aparecer um aviso que cite
`ravi channels restart`, rode esse comando também.

### 4. Prévia da escolha

O pool escolhe pela prioridade (a maior primeiro): uma assinatura com 0 vem antes
de uma chave com -10. Quando o pool do Claude tem qualquer cadastro, um código
que está só no `.env` e não aparece na lista não é usado.

```bash
ravi runtime credentials list --provider claude --all --limit 500
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

A primeira linha do `select` é `Selected <id> (<rótulo>)` quando ele escolhe
alguém, ou `No eligible runtime credential selected.` quando a prévia ficou
vazia. Outra saída (uma linha `code: ...`) quer dizer que a prévia falhou e não
mostra nada. O `select` sai com código 0 mesmo quando não escolhe ninguém.

É uma **prévia local**, e vale só para o agente `main`, o modelo `sonnet` e o
upstream `anthropic` desta linha. Outro agente, modelo, perfil de tarefa ou
upstream pode dar outro resultado; para ver outro, troque `--agent`/`--model`
(ou acrescente `--task-profile`). A prévia também não vê:

- o segredo do daemon: ela confere o segredo no seu terminal, e um valor novo no
  `.env` só chega ao daemon depois do restart;
- os cadastros além dos 500 primeiros do Claude, contando os desativados: o
  seletor lê só esses 500.

### 5. Validação

Este RUNBOOK **não valida o código**. A primeira conversa em que essa credencial
for escolhida é que mostra se a Anthropic o aceita. O `ravi runtime credentials
usage` não prova o aceite: ele responde `unsupported` também para um valor que
nem é código de assinatura, sem perguntar à Anthropic. Uma chave de API com -10
fica atrás de uma assinatura, e esta receita não a testa.

### Desconectar

Desconectar aqui é só desativar um id. O `disable` vale para as próximas sessões,
sem restart do daemon. Uma sessão que já está aberta segue com a credencial que
pegou ao começar, até terminar. Para cortar na hora, reinicie essa sessão
(`ravi sessions reset <sessão>` mostra o plano, e com `--execute` reinicia) ou o
daemon (`ravi daemon restart -m "..."`). Se o código pode ter vazado, revogue-o
também na Anthropic. O segredo continua no `.env`. Remover o valor do `.env` é
manutenção, e este RUNBOOK ainda não tem receita para isso.

O `read` espera você digitar o id (de
`ravi runtime credentials list --provider claude --all --limit 500`) e Enter.
Depois, o `status` mostra o registro:

```bash
read -r ID
ravi runtime credentials status "$ID"
```

A segunda linha da saída deve ser `status=<estado> provider=claude auth=claude-oauth`
para uma assinatura, ou `... provider=claude auth=api-key` para uma chave. Se
aparecer `Runtime credential not found`, outro provider ou outro `auth=`, pare.
Senão:

```bash
ravi runtime credentials disable "$ID"
```

Deve aparecer `Disabled runtime credential <id>`. Rode a prévia em todos os
casos, mesmo se o `disable` falhou:

```bash
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

Leia a primeira linha como no passo 4:

- `No eligible runtime credential selected.`: a prévia para `main`/`sonnet`/`anthropic`
  ficou sem credencial. Um código que sobre no `.env` não entra no lugar, porque
  o pool continua configurado mesmo só com cadastros desativados;
- `Selected ... (claude-api)` depois de desativar uma assinatura: as conversas
  passam a ser cobradas por uso;
- uma linha `code: ...`: a prévia falhou e não diz nada. Confira com
  `ravi runtime credentials status "$ID"` se o id ficou desativado.

Para voltar a usar o id, veja "Restaurar".

### Restaurar

O segredo não saiu do `.env`, então basta reativar o mesmo id (o `read` espera o
id e Enter):

```bash
read -r ID
ravi runtime credentials enable "$ID"
ravi runtime credentials select --provider claude --upstream anthropic --agent main --model sonnet
```

O `enable` deve mostrar `Enabled runtime credential <id>`, e o `select`,
`Selected <id> (...)`. Se a prévia continuar vazia, pare e peça ajuda a quem
mantém o Ravi. Pode haver 500 ou mais cadastros do Claude à frente desse id (o
seletor só lê 500), e nesse caso reativar o mesmo id não basta.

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
