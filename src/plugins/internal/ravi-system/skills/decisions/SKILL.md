---
name: decisions
description: |
  Registra perguntas, donos e respostas imutáveis, com origem task ou thread.
  Use para abrir ou consultar uma decisão, registrar a resposta explícita,
  verificar entrega à thread e recuperar falhas sem duplicar o trabalho.
---

# Decisões

A decisão guarda pergunta, dono, resposta e histórico. Task e thread são origens; não crie task artificial para perguntar algo numa thread.

> Compõe com: sessions (threads), tasks (pergunta que bloqueia e deixa a task `parked`).

## Antes de perguntar

Resolva a escolha técnica reversível já delegada e conte o resultado ao pai. Pergunte quando faltar autorização, houver mudança de escopo ou uma consequência que só a pessoa pode escolher. Nunca dispense aprovação obrigatória. Diga o que aconteceu, o que muda e faça uma pergunta. Use ações distintas de até 30 caracteres. No report, copie uma opção inteira em `--recommend` ou indique `recommendation.optionId` no JSON. Ponha o motivo na pergunta.

Uma resposta pode pedir contexto. Explique e volte a perguntar se a escolha ainda for necessária. Não a trate como aprovação. A filha nunca encerra a própria espera. Leve pendências, identificadores e erros ao pai e conte à pessoa o efeito e o próximo passo. Diga quem respondeu com base no histórico estruturado. Sem evidência, não atribua a resposta nem o modelo.

## Contrato

O namespace precisa estar autorizado (`execute:group:decisions` ou grants específicos). Isso não dá acesso à origem: a task ou sessão continua decidindo quem lê e quem altera. Nenhuma permissão é ampliada automaticamente. Uma negação pede o operador correto, não uma tentativa de contorno.

```bash
# Task: gravação local imediata
ravi decisions ask --task <task-id> --key janela --ask "Qual janela?" --owner human:<contact-id> --blocks --json
# Thread gerenciada: publica pergunta e atualiza card
ravi decisions ask --thread <sessão-filha> --key janela --ask "Qual janela?" --owner human:<contact-id> --execute --json
ravi decisions list --thread <sessão-filha> --json
ravi decisions list --task <task-id> --all --json
ravi decisions show <decision-id> --json
# Resposta por uma sessão autorizada que não é o worker que espera
ravi decisions answer <decision-id> --text "Após 18h" --execute --json
ravi decisions retry <decision-id> --execute --json
```

`--task` e `--thread` são exclusivos. `--thread` aceita a sessão filha ou o id de lifecycle retornado por `sessions threads`; não é o namespace separado de threads de conhecimento.

`--key` é slug minúsculo de até 64 caracteres (`a-z`, números, `.`, `_`, `-`). `--owner` é `human:<contact-id>`, `agent:<agent-id>` ou `unassigned`. Numa thread, sem `--owner` (ou com `unassigned`) o dono é quem perguntou, se for owner da instalação; senão o owner único; com nenhum owner, owners ilegíveis ou vários owners sem quem perguntou entre eles, a pergunta é recusada (`DECISION_NO_OWNER`, `DECISION_OWNER_UNREADABLE`, `DECISION_OWNER_AMBIGUOUS`) e nada é gravado: passe `--owner human:<contact-id>`. Numa task, `unassigned` fica como dado. Repasse dono e blocks ao reabrir uma pergunta aberta: omissões usam essa regra de dono e `blocks` desligado. Re-ask altera a pergunta aberta preservando id, askedBy e askedAt; repetição idêntica não publica novamente. Após answer, usar a mesma chave cria outro id.

A resposta referencia **id** e é imutável: uma decisão nova pode substituir a antiga (ver Escopo), mas o texto respondido nunca muda. `--by` acrescenta proveniência e não muda a autoridade. O dono também não prova aprovação humana autenticada. Não invente a resposta: a filha/assignment ativa recebe `DECISION_SELF_ANSWER`, mesmo com `--by`. Registre explicitamente pela sessão pai (ou o dono no cartão verificado). Texto normal no chat não encerra decisões.

`ask` e `answer` de thread precisam de `--execute`, pois publicam ou retomam trabalho. Para task, ambos gravam imediatamente; não há retomada ou notificação automática de task. `list` e `show` são leituras. `list` pagina com `--limit` (50 por padrão, máximo 500) e `--offset`; `pagination.nextCommand` preserva filtros. Erros: exit 1 entidade/autoridade/lifecycle, 2 uso e recusas de autoridade ou fonte de decisão de thread (`DECISION_ANSWERER_NOT_OWNER`: a mensagem diz que a decisão de thread é respondida pela sessão pai (que pode citar o `--source-message` do dono), pelo dono no cartão verificado ou pelo papel interno legado do operador local sem contexto; o terminal na credencial padrão é recusado; a fonte sozinha não autoriza ninguém.), 3 preview sem executar. Preview valida antes e não grava.

Task mantém `parked` derivado de pergunta aberta, blocking, dona human, em task não terminal/não arquivada. Use `tasks attention` para esse agrupamento. Eventos `task.decision.open|answered` continuam nas automações existentes.

## Escopo, fonte e substituição

Toda decisão tem escopo: `thread` (a origem, padrão), `agent:<id>`, `project:<id>` ou `org`. Quem pergunta propõe (`ask --scope`); a resposta fixa (`answer --scope`), ampliando ou estreitando. Respondida, a decisão entra no contexto de todo turno que ela cobre (org só para agents com a tag `org-internal` — agente de cliente nunca recebe —, o agent do turno, a própria thread), das mais novas para as mais antigas, no máximo 20; uma sessão já aberta recebe a lista nova no turno seguinte. Decisão de projeto fica gravada e listável, mas ainda não entra no turno.

A fonte (`--source-message`) precisa ser uma mensagem do dono depois da pergunta, no chat da decisão ou numa DM, amarrada a esta decisão: cita o id da decisão ou contém o trecho passado em `--source-quote`. O trecho fica gravado na decisão. **Decisão de thread:** o trecho tem no mínimo 3 caracteres e a mensagem do dono precisa conter a resposta gravada (use o trecho que traz a resposta inteira, com condições e ressalvas; a fonte prova que o dono escreveu aquelas palavras, não que o texto gravado resume tudo o que ele disse). **Decisão de task:** o mínimo é 2 caracteres e a resposta não precisa estar na mensagem, então o "ok" do dono a "Manter o horário?" vale. Recusa de fonte é sempre exit 2 (`DECISION_SOURCE_NO_MATCH`, `DECISION_SOURCE_NOT_OWNER`, `DECISION_SOURCE_BEFORE_QUESTION`, `DECISION_SOURCE_AMBIGUOUS`) e a decisão fica aberta.

**O dono responde no cartão, sem digitar id nem escopo.** Quando a thread espera uma decisão de uma pessoa, o cartão da thread no Slack ganha o botão **Responder**: abre um formulário com a resposta e "Vale para" (só esta thread, o padrão, ou toda a org). Quem responde é o remetente verificado do Slack; só o dono da decisão responde, só o dono da instalação amplia para a org, e cartão antigo ou decisão já respondida recusa. Não peça ao Luís o formato `<id> <escopo>:` — aponte o botão. O formato escrito abaixo é o caminho técnico (CLI, gravação a partir de mensagem).

Para a sessão pai, ampliar além da thread exige uma mensagem do **dono da instalação** (contato com a tag `permission-owner`; o `--owner` da pergunta não conta) que **comece** com `<id> <escopo>:` seguido da resposta, por exemplo `dec_abc org: sem confirmação em grupos`; a resposta gravada tem de ser exatamente o que vem depois dos dois-pontos (nunca um pedaço). Texto antes do par ou palavra colada ao escopo sem `:` ("dec_abc org jamais", "dec_abc org não") não amplia; proibição depois dos dois-pontos é resposta válida (`dec_abc org: não use a api v1`). A tag `org-internal` só é posta ou tirada pelo dono da instalação ou pelo operador (automação disparada pelo daemon não conta). O papel interno legado do operador local sem contexto amplia sem essa mensagem, e isso não é instrução para o terminal com credencial padrão. Agent nenhum amplia por conta própria, por maior que seja o grant (`DECISION_SCOPE_NOT_AUTHORIZED`). Resposta ampla cabe em 2000 caracteres.

```bash
# A mensagem do dono da instalação diz: "<id> org: sem confirmação em grupos" (a resposta gravada está nela)
ravi decisions answer <id> --text "Sem confirmação em grupos" --scope org \
  --source-message <msg-do-dono> --execute --json
# Substitui uma decisão respondida; a antiga sai do contexto e mantém o histórico
ravi decisions answer <id-novo> --text "..." --supersedes <id-antigo> --execute --json
ravi decisions supersede <id-antigo> --by <id-novo> --execute --json
# Decisões da org respondidas hoje (digest e status do dia)
ravi decisions list --scope org --answered-since 2026-11-26T00:00:00-03:00 --json
```

Substituir uma decisão de thread pede a mesma autoridade de responder nela (o worker que espera não substitui); substituir uma mais ampla pede o papel interno legado do operador local sem contexto (não o terminal com credencial padrão) ou uma substituta com fonte do dono da instalação no mesmo escopo ou na org. A substituta precisa ter sido respondida depois da antiga; a resposta antiga ainda não entregue à thread é retirada.

## Thread e entrega

O card mostra a pergunta pendente, e a pergunta inteira aparece na própria thread. `THREAD_DECISIONS_PENDING` impede fechar qualquer pergunta aberta e qualquer resposta ainda não admitida. Não force fechamento nem descarte a pergunta.

`show --json` separa a decisão e `deliveries`:

- `pending|failed`: obrigação persistida, retry com backoff; `retry` tenta o mesmo id.
- `published`: publicada, ainda aguardando admissão pelo runtime.
- `delivered`: resposta admitida pelo dispatcher; não significa que o trabalho terminou. Para pergunta, significa repassada ao outbox durável do canal, que cuida da entrega e retry no Slack.
- `uncertain`: houve falha/crash depois do início da admissão; não repetir às cegas.
- `superseded`: uma notificação de pergunta antiga tornou-se obsoleta.

O vínculo fixa chat canônico e chave da sessão. Renomear mantém o vínculo; sessão apagada/trocada ou chat reatribuído falha fechado. Nunca encaminhe a resposta a uma irmã para fazer a entrega parecer concluída.

## Recuperação pelo operador

Em `uncertain`, inspecione `ravi sessions trace <sessão-filha>` e `decisions show`. Só o operador local pode resolver, com evidência explícita; agents e gateway são recusados:

```bash
ravi decisions resolve-delivery <decision-id> --outcome received --evidence "Trace <turn-ref> confirma admissão" --execute --json
# Somente após excluir admissão anterior:
ravi decisions resolve-delivery <decision-id> --outcome not_received --evidence "Trace <ref> e inspeção confirmam que não entrou" --execute --json
```

`received` encerra a pendência de entrega; `not_received` libera nova tentativa do mesmo registro. A evidência fica no histórico. Nunca use essa recuperação a partir de um palpite do worker.
