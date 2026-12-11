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
Anthropic e use um novo. Antes de começar, leia "Limites conhecidos
desta versão" no fim desta seção.

Cada bloco tem um comando por linha. Depois de cada um, o texto diz o que deve
aparecer. Se aparecer outra coisa (por exemplo uma linha `code: ...`), **pare** e
não rode o passo seguinte.

### 0. Terminal

Abra um terminal novo. Os dois comandos abaixo devem mostrar `=[REDACTED]` ou
`is not set`, **sem** `(also set on this process)`. Se essa frase aparecer, a
variável está exportada no seu shell (por exemplo no `~/.zshrc`): tire-a de lá e
abra outro terminal.

```bash
ravi runtime env get CLAUDE_CODE_OAUTH_TOKEN
ravi runtime env get ANTHROPIC_API_KEY
```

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
formato, e esse conteúdo quebra o código (e pode substituir um código bom já
gravado). O editor mostra o código na sua tela enquanto está aberto; fechá-lo
limpa a tela, e o Ravi não grava essa tela.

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
ravi runtime providers claude configure --stdin < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

**Opção A com outros agentes:** troque `suporte` pelo id do agente:

```bash
ravi runtime providers claude configure --stdin --agents 'main,suporte' < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

Na opção A, o `configure` deve ter mostrado
`Claude OAuth configured. credential=rcred_...` com `created=true` ou
`created=false`; os dois são sucesso. Se mostrou outra coisa (uma linha
`code: ...`), pare. Ele grava `CLAUDE_CODE_OAUTH_TOKEN` em `~/.ravi/.env` (modo
0600). Com `created=true`, cria o cadastro `claude-oauth`, com prioridade 0. Com
`created=false`, o cadastro já existia:
- o restart do passo 3 recarrega `CLAUDE_CODE_OAUTH_TOKEN`, mas o `configure`
  não muda de onde o cadastro existente lê o segredo: ele continua com a origem
  que já tinha. Se ele foi criado por um `configure` anterior, já lê essa
  variável e passa a entregar o código novo. Se foi criado de outro jeito (por
  exemplo, com `ravi runtime credentials add`), pode continuar entregando o
  segredo antigo, e a saída do terminal não mostra qual. Na dúvida, refaça os
  passos 1 e 2 com um rótulo que ainda não existe (`--label 'claude-oauth-2'`):
  isso cria um cadastro novo que lê `CLAUDE_CODE_OAUTH_TOKEN`. O antigo continua
  no pool; se a prévia do passo 4 escolher o id dele, desconecte-o (veja
  "Desconectar");
- a lista de agentes dele não muda (`--agents` só vale na criação);
- se ele estava desativado, continua desativado: reative-o com
  `ravi runtime credentials enable` e o id dele (veja "Restaurar").

Para usar outra lista de agentes, passe outro rótulo, por exemplo
`--label 'claude-oauth-equipe'`. Se esse rótulo ainda não existe, isso cria
outro cadastro que lê `CLAUDE_CODE_OAUTH_TOKEN`, a mesma variável do
`claude-oauth` criado por esta receita. Se o rótulo já existe, vale o que está
acima para `created=false`.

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

Desconectar aqui é só desativar um id. O `disable` vale para as próximas sessões.
Uma sessão já aberta segue com a credencial que pegou ao começar, até terminar.
Se o código pode ter vazado, revogue-o na Anthropic. O segredo continua no
`.env`. Remover o valor do `.env` é manutenção, e este RUNBOOK ainda não tem
receita para isso.

O `read` espera você digitar o id (de
`ravi runtime credentials list --provider claude --all --limit 500`) e Enter.
Depois, o `status` mostra o registro:

```bash
read -r ID
ravi runtime credentials status "$ID"
```

A primeira linha da saída deve começar com o id completo que você digitou,
seguido de espaço e do rótulo entre parênteses (`<id> (<rótulo>)`), e a segunda,
recuada, `status=<estado> provider=claude auth=claude-oauth` para uma assinatura, ou
`... provider=claude auth=api-key` para uma chave. Com **qualquer** outra saída
(`Runtime credential not found`, outro provider, outro `auth=`, ou uma lista de
cadastros, que é o que aparece quando o id ficou vazio), **pule o `disable` e vá
direto à prévia** abaixo. Se o registro confere:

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
  ficou sem credencial. Se o `status` confirmou um cadastro do Claude, um código
  que sobre no `.env` não entra no lugar, porque o pool continua configurado
  mesmo só com cadastros desativados. Se o pool do Claude está vazio, a prévia
  não diz se um código que está só no `.env` vai atender;
- `Selected ... (claude-api)` depois de desativar uma assinatura: as novas
  sessões de `main`/`sonnet` que usarem essa chave são cobradas por uso. Uma
  sessão já aberta pode seguir na assinatura, e outro agente ou modelo pode
  escolher outra credencial;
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
