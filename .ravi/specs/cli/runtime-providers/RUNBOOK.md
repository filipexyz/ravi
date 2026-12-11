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
Anthropic e use um novo.

**Vale só para uma instalação sem nenhum cadastro de credencial** (de nenhum
provider) e sem segredo da Anthropic no `~/.ravi/.env`. O passo 0 confere isso.
Em qualquer outro caso, pare: veja "Não coberto aqui" no fim desta seção. Leia
também "Limites conhecidos desta versão".

Cada bloco tem um comando por linha. Depois de cada um, o texto diz o que deve
aparecer. Se aparecer outra coisa (por exemplo uma linha `code: ...`), **pare** e
não rode o passo seguinte.

### 0. Terminal e ponto de partida

Abra um terminal novo. A lista abaixo conta todos os cadastros, de todos os
providers, inclusive os desativados:

```bash
ravi runtime credentials list --all
```

Ela deve mostrar `Runtime credentials (0 returned of 0):`. O segundo número é o
total. Se for qualquer outro, pare e chame quem mantém o Ravi: esta receita não
cobre instalação que já tem cadastro.

Os três comandos abaixo devem mostrar exatamente
`CLAUDE_CODE_OAUTH_TOKEN is not set`, `ANTHROPIC_API_KEY is not set` e
`ANTHROPIC_AUTH_TOKEN is not set`:

```bash
ravi runtime env get CLAUDE_CODE_OAUTH_TOKEN
ravi runtime env get ANTHROPIC_API_KEY
ravi runtime env get ANTHROPIC_AUTH_TOKEN
```

Se algum mostrar outra coisa, pare:

- `...=[REDACTED]`: já existe um segredo da Anthropic no `~/.ravi/.env`, e esta
  receita não cobre esse caso;
- `... but it is set on this process` ou `(also set on this process)`: seu shell
  exporta a variável (por exemplo no `~/.zshrc`). Tire-a de lá, abra outro
  terminal e comece de novo.

Daqui até o passo 4, não rode nenhum outro comando que cadastre credencial ou
grave o `.env`, nem peça isso a um agente. O passo 4 confere o resultado.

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

**Opção A, assinatura** (`sk-ant-oat...`, gerada por `claude setup-token`):

```bash
ravi runtime env set CLAUDE_CODE_OAUTH_TOKEN --stdin < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

O `env set` deve ter mostrado `set CLAUDE_CODE_OAUTH_TOKEN=[REDACTED]`. Se não
mostrou (por exemplo `PAYLOAD_INVALID` com o arquivo vazio), pare: não rode o
`add`. Se mostrou:

```bash
ravi runtime credentials add --provider claude --label claude-assinatura --upstream anthropic --auth-method claude-oauth --secret-env CLAUDE_CODE_OAUTH_TOKEN --target-env CLAUDE_CODE_OAUTH_TOKEN
```

O `add` deve mostrar
`Added runtime credential rcred_... (claude-assinatura) status=healthy auth=claude-oauth`.

**Opção B, chave de API** (`sk-ant-api...`, cobrada por uso):

```bash
ravi runtime env set ANTHROPIC_API_KEY --stdin < ~/codigo-claude.txt
rm ~/codigo-claude.txt
```

O `env set` deve ter mostrado `set ANTHROPIC_API_KEY=[REDACTED]`. Se não
mostrou, pare: não rode o `add`. Se mostrou:

```bash
ravi runtime credentials add --provider claude --label claude-api --upstream anthropic --auth-method api-key --secret-env ANTHROPIC_API_KEY --target-env ANTHROPIC_API_KEY
```

O `add` deve mostrar
`Added runtime credential rcred_... (claude-api) status=healthy auth=api-key`.
Na opção B, tudo que esse cadastro atender é cobrado por uso.

Nas duas opções, anote o id `rcred_...` e rode o `add` uma vez só: rodá-lo de
novo cria outro id com o mesmo rótulo. Sem `--agents`, o cadastro atende todos
os agentes. A partir dele, o Claude passa a usar o pool: uma sessão do Claude
que nenhum cadastro atende não inicia. Isso inclui um modelo com prefixo de
outro upstream (`outro/modelo`), porque o cadastro vale só para `anthropic`.

### 3. Aplicar

O daemon só lê `~/.ravi/.env` ao iniciar:

```bash
ravi daemon restart -m "connect Claude credential"
```

Deve terminar sem linha `code: ...`.

### 4. Conferir o cadastro

```bash
ravi runtime credentials list --all
```

Deve mostrar `Runtime credentials (1 returned of 1):` e, logo abaixo, o id
anotado e o rótulo. Se o total não for 1, pare e chame quem mantém o Ravi.

O `read` espera você digitar o id anotado e Enter. Depois, o `status` mostra o
registro:

```bash
read -r ID
ravi runtime credentials status "$ID"
```

A primeira linha deve ser o id seguido do rótulo entre parênteses
(`rcred_... (claude-assinatura)`), e a segunda, recuada,
`status=healthy provider=claude auth=claude-oauth` na opção A ou
`status=healthy provider=claude auth=api-key` na opção B. Se aparecer outra
coisa, pare e chame quem mantém o Ravi.

### 5. Validação

Este RUNBOOK **não valida o código**. A primeira conversa em que essa credencial
for escolhida é que mostra se a Anthropic o aceita.

### Não coberto aqui

Estas operações são de quem mantém o Ravi e não têm receita neste documento:

- conectar um código numa instalação que já tem qualquer cadastro de credencial
  ou um segredo da Anthropic no `~/.ravi/.env`;
- trocar, desativar, reativar ou remover uma credencial;
- restringir um cadastro a alguns agentes, modelos ou upstreams;
- usar no `configure` ou no `add` um rótulo que já existe, inclusive com outro
  método ou origem;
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
  - se você suspeita do host, revogue o código na Anthropic e chame quem mantém
    o Ravi: trocar a credencial não é coberto aqui.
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
