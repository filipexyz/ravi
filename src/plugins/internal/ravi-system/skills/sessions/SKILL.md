---
name: sessions
description: |
  Gerencia sessões do sistema Ravi. Use quando o usuário quiser:
  - Listar, ver detalhes ou renomear sessões
  - Resetar ou deletar sessões
  - Configurar modelo ou thinking level por sessão
  - Limpar sessões inativas com dry-run e filtros explícitos
  - Criar sessões efêmeras com TTL
  - Estender, manter ou excluir sessões efêmeras
  - Enviar prompts, perguntas ou comandos entre sessões
  - Ler histórico de mensagens de uma sessão
  - Inspecionar trace SQLite de uma sessão para incidentes de runtime/canal
  - Atachar um chat como output target de uma sessão
  - Atachar múltiplos chats numa mesma sessão sem fork de histórico
---

# Sessions Manager

> Verbos: AGIR (mandar a chat ou sessão; thread = unidade de trabalho delegado) · RELATAR (followups). Compõe com: tasks (trabalho com dono e estado), decisions (pergunta numa thread), bases e pages (resultado da thread), triggers, whatsapp.
> Solução com mais de uma peça? `ravi skills show solucoes` primeiro.

Sessões são conversas persistentes entre agents e usuários. Cada sessão tem um nome único, um agent associado, e pode ter canal de saída (WhatsApp, Matrix, etc).

Sessões são a superfície de comunicação do Ravi. Não são o task runtime. Se o trabalho precisa de dono, progresso e estado terminal, use `ravi tasks ...`. Se a pergunta é medir regressão ou comparar comportamento, use `ravi eval ...`.

## Contrato Do CLI

Rode com `--json` sempre que for decidir programaticamente. Com `--json`, falha sai em envelope `{success:false, op, error:{code, message, retryable, suggestedAction, acceptedFlags?}}`.

Taxonomia de saída:

- `0` sucesso.
- `1` erro de execução (ex.: `SESSION_NOT_FOUND`, `MESSAGE_NOT_FOUND`). `SESSION_NOT_FOUND` NÃO traz `suggestions` de propósito: o isolamento de escopo mascara sessão não-autorizada como not-found, e sugerir nomes reais vazaria sessões de outros escopos. Liste as visíveis com `ravi sessions list --json`.
- `2` erro de uso (flag/argumento inválido). O envelope traz `acceptedFlags`: corrija a chamada, não insista na mesma sintaxe.
- `3` freio de escrita — não é erro. Nada foi gravado; o envelope traz `dryRun:true` e `plan`. Revise e repita com `--execute`.

Onde o freio existe hoje: `reset` (contexto é irrecuperável), `delete` (permanente), `delete-message`, `edit-message` (mutação irreversível no canal) e runtime `follow-up`/`rollback`/`fork` (disparam trabalho ou alteram histórico) são dry-run por default e exigem `--execute`. `prune` já era dry-run nativo com `--execute` e mantém seu payload rico de candidatos (exit 0 no preview). Mensagens rotineiras, configurações reversíveis e runtime `interrupt`/`steer` continuam imediatos; o stop de emergência não ganha uma confirmação que aumentaria o dano.

Compact mode: `sessions list` aceita `--fields a,b,c` (ex.: `--fields name,agentId,updatedAt`).

Checklist antes de responder sobre sessões:

- Tratei exit 3 como freio (revisei o `plan`) e não como falha?
- Chequei `ravi sessions list --json` antes de declarar que uma sessão não existe?

## Tipos de Sessão

- **Permanent** (padrão): Sessão normal, sem expiração.
- **Ephemeral**: Sessão com TTL (time-to-live). Expira automaticamente após o tempo definido. 10 minutos antes de expirar, o agent recebe um aviso com comandos CLI para estender, manter ou excluir.

## Comandos

### Listagem e Info

```bash
# Listar todas as sessões (mostra tipo e data de expiração)
ravi sessions list

# Filtrar por agent
ravi sessions list --agent <id>

# Listar só efêmeras
ravi sessions list --ephemeral

# Ver detalhes de uma sessão
ravi sessions info <name>

# Ler histórico durável da sessão (normalizado, sem tool calls; atravessa restarts/resets de provider)
ravi sessions read <name> [-n count]

# Recap computado e limitado de uma sessão (identidade, goal, cauda recente; sem MEMORY.md)
ravi sessions recap <name> [--json]

# Inspecionar timeline operacional persistida em SQLite
ravi sessions trace <name> --since 2h --explain
```

### Gerenciamento

```bash
# Renomear o nome canonico da sessao (sessions.name)
ravi sessions rename <name> <novo-nome-canonico>

# Definir label humano/display-only
ravi sessions set-display <name> "Novo Nome Humano"

# Definir modelo override (vence agent/global/env no próximo turno)
ravi sessions set-model <name> <model>

# Definir provider override (eixo independente do model)
ravi sessions set-provider <name> <provider|clear>

# Defaults globais do próximo turno (sem restart; env fica só fallback)
# ravi settings set runtime.defaultProvider claude
# ravi settings set runtime.defaultModel opus

# Definir thinking level
ravi sessions set-thinking <name> <level>

# Atualizar provider/model/effort/thinking de uma vez, com prova de vida e rollback.
# Antes de gravar, recusa valor inválido de provider/effort/thinking e modelo que o provider não
# roda, nomeando os válidos. A validação de modelo depende do provider:
# - todos: formato do id (sem espaço; só letras, dígitos e . _ : / -) e família contra o provider
#   (ex.: modelo gpt com provider claude);
# - claude/grok: por família, não por versão; versão desconhecida de família conhecida
#   (ex.: um sonnet que ainda não existe) é gravada, e quem decide é a prova de vida;
# - codex: com o cache de modelos da conta, exige o slug exato do cache; sem o cache, não confere o id;
# - pi: depois do formato e da família, confere só a forma do seletor (provider/modelo; um id de
#   provider sozinho é recusado). Não há catálogo de ids: qualquer modelo bem formado é gravado.
# Depois aplica (as gravações dos eixos entram numa transação só: ou todas ou nenhuma), roda um turno
# real de prova e, se a prova falhar ou lançar, restaura o estado anterior.
# Prova que RETORNA falha e restauração que também falha: sai RUNTIME_PROBE_FAILED, e a causa da
# restauração e o que está gravado vêm em error.runtimeUpdate (rollbackError, superseded,
# storedStateKnown, before = valores anteriores, stored = o que está gravado agora). A restauração
# é um UPDATE condicional que pode falhar antes de checar a posse, então o CLI relê o gravado:
# ainda é a configuração não provada (suggestedAction manda conferir antes com ravi sessions info
# <name> --json e só então restaurar, com o comando exato e --skip-probe, para a restauração explícita
# não cair de novo na prova que falhou; uma atualização concorrente pode ter entrado depois da releitura),
# já é a de uma atualização mais nova (nada a restaurar), já são os valores anteriores (a restauração
# lançou depois de gravar: nada a restaurar) ou não deu para ler (storedStateKnown=false: rode
# ravi sessions info <name> --json antes de qualquer coisa). Se um valor anterior não é representável
# (id legado fora do formato aceito), o envelope mantém as flags com before/stored = null e o
# suggestedAction não traz comando: inspecione com ravi sessions info e restaure à mão.
# Prova que LANÇA exceção: o erro original sai intacto e uma restauração que falha só vai para o log
# do daemon, sem RUNTIME_PROBE_FAILED nem error.runtimeUpdate; confira ravi sessions info <name> --json.
ravi sessions update <name> --provider claude --model sonnet --effort ultra --thinking off
# Ressalva: no Pi o id do modelo não é conferido, e Codex sem o cache de modelos também não.
# Nesses dois casos só a prova de vida protege; não use --skip-probe.
# Eixos são opcionais ('clear' limpa o override); --skip-probe aplica sem prova (sem rollback).
# Limite: '--provider clear' com --skip-probe pode rematerializar a sessão para o provider do agent
# quando o provider nativo dela estava velho; não é cópia exata do estado anterior.
# --probe-timeout <s> limita a prova inteira: credencial, turno e encerramento (default 120s;
# provider que ignora a interrupção ganha no máximo mais 5s para parar e 5s para fechar). Erro de uso sai com exit 2 e USAGE_ERROR, também em --json.

# Resetar sessão (limpa conversa, mantém config; sem --execute é dry-run, exit 3)
ravi sessions reset <name> --execute

# Deletar sessão permanentemente (abort + delete; sem --execute é dry-run, exit 3)
ravi sessions delete <name> --execute

# Preview de limpeza por inatividade (não apaga nada)
ravi sessions prune --inactive-for 2d --json

# Deletar sessões inativas há mais de 2 dias
ravi sessions prune --inactive-for 2d --execute
```

`prune` usa `updated_at`/última atividade da sessão, não `created_at`.
Isso evita apagar uma sessão antiga que teve atividade recente.

Filtros úteis:

```bash
ravi sessions prune --inactive-for 1d --agent dev
ravi sessions prune --inactive-for 2d --name-prefix task-
ravi sessions prune --inactive-for 12h --ephemeral
```

Sem `--execute`, `prune` é sempre dry-run. Use o dry-run antes de apagar em lote.

### Attach (multiple chats, one history)

**Diferença chave vs routes:** `routes` decide qual *agent* atende um chat; `attach` decide quais chats alimentam uma sessão. Cada inbound responde automaticamente no próprio chat ou thread. O default só é usado por turnos sem origem inbound.

**Regra crítica:** `sessions attach` NÃO cria, corrige nem troca a route do chat. Use attach apenas quando a route já resolve para o agent correto, ou depois de criar uma route explícita para esse agent. Para chat novo/rota errada, configure a rota primeiro; se quiser forçar a mesma sessão já na route, use `ravi instances routes add <instance> <pattern> <agent> --session <session>`.

Ver spec `sessions/attach` pro modelo completo.

```bash
# Listar chats atachados e qual é o output default
ravi sessions subscriptions <session>

# Atachar um chat e selecioná-lo como output default da sessão
ravi sessions attach <session> --chat <chat-id> [--reason "..."]

# Desatachar subscription/output
ravi sessions detach <session> --chat <chat-id>
```

**Receitas operacionais (validadas em produção):**

1. **Responder em outro grupo com a mesma sessão.** Caso típico: você está falando com `dev` no grupo de teste, mas quer que o resultado apareça no grupo principal.
   - `sessions attach dev --chat <chat-id-do-grupo-principal>`
   - Inbounds continuam respondendo no próprio chat. O grupo principal vira o default apenas para turnos sem inbound.
   - O comando imprime o hint de detach para desligar esse output depois.

2. **Unificar histórico de N grupos numa sessão.** Caso: dev atende o grupo `ravi - dev` e você quer que o mesmo dev também receba inbound de `ravi - dev - test`.
   - Primeiro garanta que a route do grupo novo aponta para o agent `dev`: `ravi instances routes add <instance> "group:<id>" dev --priority 10`.
   - Se a intenção é fixar a sessão canônica já na route, prefira: `ravi instances routes add <instance> "group:<id>" dev --session dev --priority 10`.
   - Se o grupo novo já criou uma sessão paralela (`dev-2`, vazia), apague a paralela (`sessions delete dev-2 --execute`) antes de consolidar.
   - Depois use `sessions attach dev --chat <chat-id-do-test>` para ligar o chat à sessão existente.

3. **Migrar grupo de um agent pra outro (sem unificar sessão).** Caso: grupo nasceu na sessão de onboarding (auto-criada pelo default agent da instance), você quer mover pro agent `dev` com sessão SEPARADA.
   - `ravi instances routes add <instance> group:<id> <novo-agent> --priority 10`
   - O `routes add` faz cleanup automático de session conflitante (chama `Cleaned N conflicting session(s)`).
   - Próxima inbound: matchRoute → novo agent → cria sessão nova pra esse (agent, grupo).
   - Não confunda com attach — essa NÃO compartilha histórico.

**Como compõe na prática (sequence diagram resumido):**

```
inbound chega ─► consumer normaliza chat
              ─► matchRoute resolve agent + session_key candidato
              ─► [Fase 2] consumer.findSessionByAttachedChat(chat_id)
                 │ se subscription existe ─► matched.sessionKey = subscription.sessionKey
                 │ (subscription override prevalece sobre matchRoute)
              ─► policy checks
              ─► commitMatchedRoute + attachChatToSession (idempotente)
              ─► dispatch turn na sessão escolhida
              ─► runtime gera resposta
              ─► resolveSessionOutputTarget:
                 1. inbound com source inscrito → source
                 2. turno sem inbound → output default
                 3. source não inscrito ou nenhum destino → fail closed
              ─► gateway emite no target resolvido
```

**Anti-patterns:**

- ❌ Adicionar route pra "trocar destino" quando o chat já está atachado em outra sessão. A subscription override puxa o inbound de volta. Use detach/delete da sessão antiga antes, ou attach explícito na nova.
- ❌ Usar `sessions attach` como se ele configurasse route. Attach não muda o agent que atende o chat; ele só liga o chat a uma sessão quando a route/agent já está correta.
- ❌ Tentar usar `focus` pra responder em outro chat. Focus foi removido; `attach` é o primitive que escolhe o chat de output.
- ❌ Deixar inbound-route bookkeeping roubar o default escolhido pelo operador.
- ❌ Esperar que `attach` sozinho mude o agent que atende o chat. Attach decide sessão; agent vem da route ou do default da instance.

**Quando route vs attach:**

| Você quer | Use |
|-----------|-----|
| Outro agent atender o chat (histórico isolado) | `instances routes add` |
| Mesma sessão em chat cuja route já aponta para o agent correto | `sessions attach` |
| Mesma sessão em chat novo ou com route errada | `instances routes add ... --session <name>` e depois `sessions attach` |
| Forçar uma sessão específica num chat | `routes add ... --session <name>` (redirect estático) |

### Sessões Efêmeras

```bash
# Tornar sessão efêmera com TTL (ex: 5h, 30m, 1d)
ravi sessions set-ttl <name> <duration>

# Estender TTL de uma sessão efêmera (+5h default)
ravi sessions extend <name> [duration]

# Tornar sessão efêmera em permanente
ravi sessions keep <name>
```

**Fluxo automático:**
1. Sessão criada com `set-ttl` recebe TTL
2. 10 min antes de expirar, o agent recebe aviso via `[System] Inform:` com os comandos CLI
3. O agent pode executar `extend`, `keep`, ou `delete`
4. Sem ação → sessão é automaticamente deletada pelo runner

### Session Followups

Use `sessions followups` para cadências de inatividade em sessões/chats/listas. Isso é diferente de cron: `--every` conta a partir da última atividade externa relevante.

```bash
# Criar followup simples
ravi sessions followups add "Follow-up ravi-dev" --target-chat <chat-id> --every 15m --message "Revise o contexto e faça follow-up curto."

# Criar cadência progressiva
ravi sessions followups add "Follow-up ravi-dev" --target-chat <chat-id> \
  --step "15m=Revise o contexto e faça um follow-up curto." \
  --step "30m=Estude o próximo passo relevante e recomende uma ação concreta."

# Editar uma cadência existente sem recriar
ravi sessions followups update <id> \
  --step "15m=Revise o contexto e faça um follow-up curto." \
  --step "30m=Estude o próximo passo relevante e recomende uma ação concreta."

# Atualizar mensagem de cadência single-step
ravi sessions followups update <id> --message "Nova mensagem."
```

Regras:

- Use `update`, não recrie/pausa cadência, quando a intenção é editar nome, descrição, barrier, mensagem ou steps.
- Em cadências progressivas, `--step` substitui a lista inteira de steps. Não use `--message` para tentar editar o segundo step.
- `update` preserva `nextRunAt` por padrão; use `--recalculate-next` só quando quiser recalcular a próxima execução.

### Comunicação Inter-Sessão

```bash
# Enviar prompt/contexto
ravi sessions send <name> "mensagem" [-w] [-a agent] [-i]
# -w: espera e streama a resposta
# -a: cria sessão com esse agent se não existir
# -i: modo interativo (loop)

# Perguntar algo (fire-and-forget, agent pergunta no chat se não souber)
ravi sessions ask <name> "pergunta" [sender]

# Responder uma pergunta de outra sessão (agent NUNCA silencia)
ravi sessions answer <name> "resposta" [sender]

# Executar comando (fire-and-forget, agent executa sem responder)
ravi sessions execute <name> "tarefa"

# Informar algo (fire-and-forget, agent pode silenciar se irrelevante)
ravi sessions inform <name> "info"
```

### Threads do Slack (orquestração)

A sessão de um DM ou canal do Slack orquestra as threads que abre; cada thread é uma sessão filha. Os comandos inferem a sessão atual.

```bash
# Abrir uma thread nova na raiz do canal; a mensagem é a raiz visível e a primeira instrução da filha
ravi sessions create-thread "<mensagem inicial>" [--model <model>]

# Na sessão do canal: listar as threads (abertas por padrão; --state open|closed|all, página com --limit 1-500 e
# --offset; o JSON traz total e openTotal de todas as páginas) e mandar instruções para uma
ravi sessions threads [--state open|closed|all] [--limit 50] [--offset 0] --json
# Só leitura, não fecha nada: cada thread aberta (todas as páginas) e cada espera aberta contra a sua PR
# (live, pr-ended, head-moved, untied com o comando que liga a espera à PR, unread, target-conflict)
ravi sessions threads --audit --json
ravi sessions handoffs --audit --json
ravi sessions thread-send <sessão-da-thread|request-id|thread-ts> "instruções" [--steer | --immediate]

# No pai: configurar o próximo turno de uma filha pelo vínculo da thread
ravi sessions thread-configure <sessão-da-thread|request-id|thread-ts> --effort ultra --json

# No pai autorizado que possui a thread, para uma filha cujo provider efetivo já é codex
ravi sessions thread-configure <sessão-da-thread> --model gpt-6-astra --effort ultra --json

# Na thread: avisar a sessão do canal, ou entregar o resultado (a thread fecha sozinha ~2 min depois do turno
# quando não espera nada); close-thread só para fechar agora
ravi sessions report "progresso, bloqueio, decisão ou resultado"
ravi sessions close-thread [--return "resultado"]

# Na thread: esperar uma decisão do dono. O relatório vai para o pai; o dono lê só a pergunta curta
ravi sessions report "relatório completo para o pai" --awaiting decision \
  --ask "O aviso está pronto. Enviar hoje antecipa a campanha em um dia. Quando envio?" \
  --options "Enviar hoje; Manter amanhã" \
  --recommend "Manter amanhã"

# No pai: fechar uma filha pelo nome (fora da thread o nome vai em --session, não posicional)
ravi sessions close-thread --session <sessão-da-thread> --return "resultado"
```

Esperar uma decisão: `--awaiting decision` grava uma decisão para o dono, e o dono lê só a pergunta, nunca o relatório. Passe `--ask` (uma linha, até 280 caracteres), `--options` (um valor, escolhas separadas por `;`, até 6) e, se recomendar, copie em `--recommend` uma única opção literalmente. Explique o motivo na pergunta. Para separar rótulo e efeito, use `--choice-json` com `label` curto no começo do `fullText` e `recommendation.optionId` apontando para a escolha. O texto pode justificar a recomendação. Se repetir literalmente uma opção, ela deve corresponder ao ID. Quando um rótulo não couber, omita `--recommend` ou use `--choice-json` com rótulos curtos válidos. Com 2 ou mais escolhas, em geral o cartão do dono ganha um botão por escolha, e o dono sempre confirma antes de gravar (nenhuma decisão aberta por report grava com um clique, nem por `--choice-json`). Exceções do contrato de decisões: uma escolha só com reticências, ou uma escolha comprida cujo primeiro grafema não cabe nas 69 unidades que sobram ao lado das reticências, deixa a pergunta em texto (escolha comprida comum só tem o rótulo abreviado); botões que o cartão precisa reter (texto alterado pelo filtro de saída, ou dois que se leriam iguais) são respondidos pelo formulário. Sem `--ask`, o relatório só vira a pergunta quando já é uma linha curta; um relatório longo é recusado (`DECISION_QUESTION_INVALID`) antes de publicar qualquer coisa. A espera fecha quando a resposta é registrada com `ravi decisions answer`.

Retorno ao pai: a thread que termina o trabalho fala com o pai por `report` ou `close-thread --return`. Responder só dentro da thread não chega ao pai. Quando um turno da filha, iniciado pelo pai, termina sem retorno, o runtime pede uma vez à própria thread um retorno curto. Se ela continuar calada, o pai recebe um `[System] Inform` com a última mensagem dela. Isso vale para qualquer provider. Para evitar o aviso, feche cada turno de trabalho com `report` ou com o `close-thread --return`.

Fechamento automático: uma thread fecha sozinha cerca de 2 min depois de um turno que terminou bem e mandou `report` ao pai, se não espera nada (sem `--awaiting` aberto, decisão aberta, follow de CI armado, tarefa em background, outro trigger para ela nem prompt na fila). O fechamento não manda nada novo ao pai (ele já tem o report) e o card mostra "Concluída". Turno iniciado por uma pessoa na thread, turno que falhou ou que não entregou nada não fecha. Uma mensagem do pai para a thread fechada é recusada com `THREAD_CLOSED` (trabalho novo vai para thread nova); uma pessoa respondendo na thread a reabre.

Thread pedida fora do Slack: um pedido feito num DM de WhatsApp para uma sessão com Slack abre a thread no chat do Slack escolhido. Atenção e progresso ficam no Slack; só o resultado final (`close-thread --return`) volta para o DM que pediu. Grupo nunca recebe esse retorno.

Bases, Pages e apps dentro da thread agem por quem fez o pedido que abriu a thread, por até 72 h. Um handoff vindo de outra sessão, de trigger ou de automação não herda ninguém (`ravi skills show bases --file references/autoria.md`).

A raiz da thread aparece no canal como um card: a primeira linha da mensagem inicial é o título (escreva um título curto nela), o resto vira um resumo, e a mensagem inteira abre a thread quando não cabe no card. O card mostra quem pediu (quem escreveu o turno; nos turnos do operador, o contato dono) e o status, e muda sozinho com `report`, `close-thread` e quando `thread-send` reabre a thread.

Progresso e resultado chegam na sessão do canal como `[System] Inform: Slack thread "<título>" (<sessão-da-thread>) ...`. `thread-send` reabre uma thread fechada; a filha responde dentro da thread. A instrução entra na fila atrás do turno atual da thread (follow-up, `after_response`): uma thread que está trabalhando não perde o turno, e a mensagem chega quando ele termina; thread parada recebe na hora. `--steer` entrega depois da próxima tool e pode abortar um turno que esteja gerando texto ou numa tool longa; `--immediate` interrompe agora. Use as duas só quando a instrução não pode esperar o turno acabar. A instrução na fila não pode ser retirada: uma correção com `--immediate` roda antes dela, então cite o que está pendente ("quando chegar X, ignore"). Se a thread se fechou sozinha no turno em que a instrução esperava, a entrega reabre a thread e o próximo `close-thread --return` chega ao pai. Um crash do daemon perde a fila em memória; reinício gracioso, não.

Uma mensagem no canal que continua o assunto de uma thread já aberta vai para essa thread com `thread-send`, sem abrir outra. Threads não falam entre si: quando uma precisa de algo de outra, ela pede com `report` e a sessão do canal repassa com `thread-send`.

`thread-configure` aceita `--provider`, `--model`, `--effort` e `--thinking`; pelo menos um é obrigatório. Um campo omitido é preservado e `clear` remove seu override. O resultado mostra `before`, `after` e `appliesOn: next-turn`: não interrompe o turno em execução nem reabre uma thread fechada. Confira `sessions actions --json` para descobrir `thread.configure`. A operação verifica o vínculo persistido com o pai e não concede acesso genérico para alterar ou ler outras sessões. Mudar o provider para fora do default continua exigindo a autoridade de `agents set`.

`sessions send` envia prompt/contexto para a sessão do agent; ele não publica texto visível diretamente em WhatsApp, Telegram, Matrix ou outro canal externo. Se o objetivo é falar com uma pessoa/canal, deixe a sessão responder normalmente ou use uma CLI explícita de canal/mídia/outbound apropriada.

`THREAD_TRIGGERS_PENDING` impede fechar enquanto algum trigger ativo aponta para a filha em `replySession`. O erro lista os ids: confira `ravi triggers show <id> --json`, repontando cada um com `ravi triggers set <id> replySession <sessão-pai>` antes de tentar fechar novamente. Não desative um follow vivo só para liberar o fechamento. Follows de PR gerados usam a sessão pai e reconciliam destinatários antigos.

### Decisões de uma thread

Uma thread pode precisar de decisão sem task. Leia `ravi skills show decisions`.

```bash
ravi decisions ask --thread <sessão-filha> --key janela --ask "Qual janela?" --owner human:<contato> --execute --json
ravi decisions list --thread <sessão-filha> --json
# Registrar pela sessão pai imediata (o dono responde no cartão verificado):
ravi decisions answer <decision-id> --text "Após 18h" --execute --json
ravi decisions show <decision-id> --json
```

A filha que espera não responde à própria pergunta; conversa comum não vira resposta automaticamente. O card prioriza a pendência e `threads --json` inclui `openDecisionCount`. Fechar com pergunta aberta ou resposta ainda não entregue falha com `THREAD_DECISIONS_PENDING`; resolva a pergunta e confira a entrega. `--by` e dono são proveniência, não prova de aprovação humana. O novo namespace não recebe grants automaticamente.

### Session Trace

Use `ravi sessions trace` quando precisar entender uma sessão real ponta a ponta:
inbound de canal, routing, prompt publish, decisões de dispatch, request final
do adapter, tools, resposta, delivery e falhas.

SQLite (`ravi.db`) é a fonte canônica do trace. NATS/logs são apoio para debug
ao vivo, não a fonte primária para reconstruir incidente.

```bash
# Golden path de incidente
ravi sessions trace <name> --since 2h --explain

# Filtros úteis
ravi sessions trace <name> --turn <turn_id> --explain
ravi sessions trace <name> --run <run_id>
ravi sessions trace <name> --message <source_message_id> --explain
ravi sessions trace <name> --correlation <correlation_id> --raw --explain

# Cortes de leitura
ravi sessions trace <name> --only adapter
ravi sessions trace <name> --only tools
ravi sessions trace <name> --only delivery
ravi sessions trace <name> --only dispatch
ravi sessions trace <name> --only turn
ravi sessions trace <name> --since 30m --limit 40
ravi sessions trace <name> --json

# Payloads grandes só quando necessário
ravi sessions trace <name> --show-system-prompt
ravi sessions trace <name> --turn <turn_id> --show-user-prompt
ravi sessions trace <name> --turn <turn_id> --raw
```

`--show-system-prompt` resolve o system prompt mais recente da sessão e não
depende do `turn` estar visível no recorte/limit. User prompt e raw request
continuam escopados a turn/request.

Leitura rápida:

- `channel.message.received` = inbound chegou no Ravi.
- `route.resolved` = rota escolheu sessão e agent.
- `prompt.published` = prompt entrou no stream da sessão.
- `dispatch.*` = cold start, push em sessão viva, queue, interrupt, restart ou task barrier.
- `runtime.start` = runtime começou ou falhou antes do provider.
- `adapter.request` = Ravi montou a request final para o provider. Se existe, chegou no handoff.
- `tool.start` / `tool.end` = atividade de tool do provider.
- `assistant.message` = texto do assistant recebido do provider.
- `response.emitted` = Ravi emitiu resposta para o gateway.
- `delivery.*` = gateway observou delivered, failed, dropped ou outro status.
- `turn.complete` / `turn.failed` / `turn.interrupted` = estado terminal do turno.
- `session.stalled` = evento legado do watchdog de runtime; hoje deve aparecer só em traces históricos. Código novo deve fechar o turno via evento terminal do provider.

Achados comuns do `--explain`:

- `prompt-without-adapter-request`: prompt nao chegou no handoff do provider; olhar dispatch, debounce, task barrier ou runtime startup.
- `adapter-request-without-terminal-turn`: request foi criada, mas nao houve terminal turn; olhar provider/runtime apos handoff.
- `response-without-delivery`: resposta saiu do runtime mas nao teve delivery observado.
- `delivery-failed` / `delivery-dropped`: falha ou drop no outbound; olhar payload de delivery e target.
- `interruption-or-abort`: houve interrupt/abort; ler `abortReason`, `session.abort` e `dispatch.interrupt_requested`.
- `runtime-stalled`: trace historico contem `session.stalled` do watchdog removido; verificar se foi produzido por daemon antigo.
- `timeout`: timeout interrompeu a sessao/turno.
- `resume-disabled-with-provider-session`: havia provider session id mas `resume=false`; investigar reset/delete/fork/troca de provider ou modelo.
- `tool-start-without-end`: tool iniciou e nao completou no trace.
- `system-prompt-changed`: hashes de system prompt mudaram entre turns.

Golden path SDE para "agent viu a mensagem mas nao respondeu":

1. `ravi sessions trace <name> --since 2h --explain`
2. `ravi sessions trace <name> --message <source_message_id> --explain`
3. `ravi sessions trace <name> --turn <turn_id> --explain`

Classifique pela ultima linha confiavel:

- sem `channel.message.received`: inbound nao chegou ou janela/sessao errada.
- `channel.message.received` sem `route.resolved`: routing/contact resolution.
- `route.resolved` sem `prompt.published`: publish no stream da sessao.
- `prompt.published` sem `adapter.request`: dispatch, task barrier, debounce, concorrencia ou runtime startup.
- `adapter.request` sem terminal turn: provider/runtime apos handoff.
- `session.stalled`: trace histórico do watchdog removido; se aparecer em evento novo, há daemon antigo rodando.
- `assistant.message` sem `response.emitted`: resposta silenciosa, suppressao ou interrupcao.
- `response.emitted` sem `delivery.*`: gateway/outbound observation.
- `delivery.failed` / `delivery.dropped`: entrega final no canal.

Para abort/context loss, procure `session.abort`, `session.timeout`,
`turn.interrupted`, `provider_session_id_before`, `provider_session_id_after` e
hash de system prompt. `resume=false` com provider session id existente e
suspeito, exceto se reset/delete/fork/troca de provider/modelo/capability
explicar.

Use placeholders em runbooks e issues (`<name>`, `<turn_id>`, `<message_id>`).
Nao cole telefones reais, ids de grupo/chat, prompts de cliente, context keys,
tokens ou provider session ids em documentacao compartilhada.

## Notas

- **Reset vs Delete**: `reset` limpa a conversa mas mantém nome/routing/config. `delete` remove a sessão inteira.
- **Session names**: nomes canonicos unicos usados em routing, historico e topicos NATS. Use um token sem espacos, pontos (`.`), `*` ou `>`. `sessions rename` muda esse nome canonico e atualiza rotas que apontavam para o nome antigo.
- **Display labels**: labels humanos vivem em `display_name`. Use `sessions set-display` para nomes com espaco, acentos ou contexto visual; isso nao altera routing nem historico.
- **Source automático**: Todos os comandos de comunicação incluem source (channel/chatId) automaticamente — o agent sabe onde responder.
- **`send` vs `inform`**: `send` é a opção mais geral e pode esperar resposta com `-w`; `inform` é fogo-e-esqueça explícito para contexto.
- **Isolamento de contexto**: `sessions read` deve recuperar apenas a sessão atual. Nunca use histórico de outro grupo/DM como fallback para responder uma sessão fria.

### Pausa de trabalho pelo responsável

Em mensagem direta, inclusive na thread do DM, o responsável verificado envia o comando sozinho.

- `!pause` pausa a sessão atual.
- `!pause all` pausa a automação da conversa e as frentes que já estavam abertas. Novos pedidos diretos na conversa principal continuam disponíveis.
- `!paused` consulta a pausa e recupera o código.
- `!resume <código>` encerra essa pausa uma vez. Só funciona na conversa de origem, com a mesma pessoa. Uma pausa separada na filha continua valendo.

Uma instrução ao agente, um relatório de espera ou um CI verde não mudam a pausa. O runtime guarda resultados sem repetir ações que já começaram. Antes de continuar uma ação interrompida, confira na origem o que chegou a acontecer. Aprovações pendentes continuam exigindo resposta.
