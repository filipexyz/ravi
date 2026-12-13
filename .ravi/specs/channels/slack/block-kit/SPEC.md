---
id: channels/slack/block-kit
title: "Slack Block Kit Native Operations"
kind: feature
domain: channels
capabilities:
  - slack
  - block-kit
  - interactions
tags:
  - slack
  - block-kit
  - interactivity
status: active
normative: true
---

# Slack Block Kit Native Operations

## Tese

Block Kit e a superficie nativa de UI interativa do Slack para mensagens,
modals e app home. No Ravi, Block Kit deve ser tratado como capability nativa do
adapter Slack, nao como chamada bruta de Web API feita por agents.

Canvas continua sendo superficie documental. Block Kit e superficie de mensagem
e interacao.

## Contrato Inicial

O Ravi deve expor:

- validar payload Block Kit com `blocks.validate`;
- enviar mensagem Block Kit com `chat.postMessage`;
- atualizar mensagem Block Kit com `chat.update`;
- publicar um showcase repetivel;
- receber interacoes via Socket Mode e publicar evento canonico
  `ravi.inbound.interaction`;
- publicar a App Home padrao de cada usuario com `views.publish`.

## Modelo De Payload

Mensagens Block Kit devem aceitar arquivo JSON contendo:

```json
{
  "text": "Fallback acessivel",
  "blocks": []
}
```

O Ravi tambem pode aceitar um array de blocks direto, desde que a chamada forneca
`--text`.

`text` top-level e obrigatorio para mensagem final porque e fallback de
notificacao/acessibilidade. Blocks nao devem ser usados como unico texto
semantico.

## Validacao Local

Antes de chamar Slack, o Ravi deve validar localmente:

- payload possui `blocks` array;
- mensagem possui pelo menos um block;
- mensagem possui no maximo 50 blocks;
- `actions` block possui elementos e no maximo 25 elementos;
- `block_id` e `action_id` tem no maximo 255 caracteres;
- elementos interativos conhecidos possuem `action_id`.

Validacao local nao substitui `blocks.validate`; ela bloqueia erros obvios antes
de mutacao e torna dry-run util.

## Interacoes

Payloads Socket Mode de `block_actions`, `view_submission`, `view_closed`,
`block_suggestion`, `shortcut` e `message_action` devem ser ackados e publicados
como `ravi.inbound.interaction`.

Exceção obrigatória: interações reservadas ao intake de credenciais são
interceptadas antes deste fluxo, inclusive inválidas ou expiradas. O payload é
consumido e apagado na entrada; nenhum segredo ou `response_url` passa por evento,
trigger, trace ou persistência genérica. Ver `credentials/slack-intake`.

O evento canonico deve incluir, quando existir:

- `provider`;
- `interactionType`;
- `accountId`;
- `instanceId`;
- `teamId`;
- `userId`;
- `channelId`;
- `messageTs`;
- `threadTs`;
- `triggerId`;
- `containerType`;
- `viewId`;
- `viewCallbackId`;
- `actionId`;
- `blockId`;
- `actionType`;
- `value`;
- `selectedOption`;
- `stateValues`;
- `responseUrlId`;
- `responseUrlPresent`.

`response_url` e tokens Slack nao podem ser publicados no evento, logados ou
retornados para agents.

Quando Slack fornecer `response_url`, o runtime deve persistir a URL em broker
local e publicar somente `responseUrlId`. Workflows podem usar esse handle para
responder a interacao, substituir a mensagem original com `replace_original` ou
apagar a mensagem original com `delete_original`, sem receber o segredo bruto.

O handle so aceita `hooks.slack.com` ou um host `<workspace>.slack.com`, sob
`/actions/` (interacoes) ou `/commands/` (slash commands, ver
`channels/slack/commands`), por https, sem porta nem credencial; qualquer outro
host ou caminho e recusado. O exemplo de slash command do Socket Mode, na
documentacao do Slack, usa o host do workspace. Cada handle aceita no maximo cinco
respostas (limite do Slack): a sexta e recusada antes de qualquer requisicao, e
cada resposta tem prazo. O uso e reservado antes da requisicao, numa unica
instrucao que tambem confere o limite, e so volta quando o Slack responde e
recusa.

## Automacoes

Automacoes devem filtrar por `provider`, `interactionType`, `actionId` e
`blockId`. `value` e `stateValues` sao dados fornecidos pelo usuario e devem ser
tratados como input nao confiavel.

Quando a automacao for deterministica, o trigger deve poder executar shell
diretamente, sem acordar agent. Esse modo e apropriado para:

- criar ou atualizar tickets;
- atualizar a propria mensagem Block Kit;
- gravar state local;
- chamar CLIs internos com argumentos derivados do evento;
- notificar agent apenas em erro.

Triggers shell recebem o payload canonico em arquivo:

- `RAVI_TRIGGER_EVENT_FILE` com `{ trigger, event, source }`;
- `RAVI_TRIGGER_DATA_FILE` com `event.data`;
- envs de conveniencia como `RAVI_TRIGGER_ACTION_ID`,
  `RAVI_TRIGGER_BLOCK_ID`, `RAVI_TRIGGER_CHANNEL_ID`,
  `RAVI_TRIGGER_MESSAGE_TS`, `RAVI_TRIGGER_USER_ID` e
  `RAVI_TRIGGER_RESPONSE_URL_ID`.

Fluxos multi-etapa devem ser modelados como maquina de estados duravel, keyed
por `messageTs` ou id de dominio. Cada clique deve ser idempotente.

POC de tickets:

1. mensagem inicial tem botao `ravi_ticket_create`;
2. trigger shell grava ticket local e atualiza a mensagem com select de agent;
3. select `ravi_ticket_assign_agent` grava agent e atualiza para select de
   sessao;
4. select `ravi_ticket_assign_session` grava destino final e marca ticket como
   roteado;
5. criacao real de rota/sessao e capability separada e deve ser adicionada apos
   validacao da UX.

## App Home Padrao

O Slack mostra a aba Home vazia ate o app publicar uma view para aquele usuario
com `views.publish`. Um app com a Home Tab ligada que nunca publica deixa a aba
vazia. Por isso o runner Socket Mode responde a `app_home_opened`:

- evento com `tab: "home"` MUST publicar uma view `type: "home"` valida para o
  `user` do evento; `tab: "messages"` MUST ser ignorado;
- a view padrao MUST funcionar para qualquer agent sem configuracao: nome do
  agent, descricao, como falar com ele (aba Mensagens; mencao num canal em que o
  app esteja) e um estado vazio que diz que nada foi configurado ali;
- o agent da Home MUST ser o que responde a DM daquele usuario (`matchRoute` da
  DM) ou, sem rota, o agent da instancia; sem nenhum, a Home MUST dizer que o
  app nao esta ligado a um agente;
- a descricao MUST vir so do diretorio da org (`ravi agents set <id>
  description`, ate 300 caracteres) e MUST aparecer so quando o agent esta
  listado nele (`ravi agents listing <id> on --execute`): o diretorio nao
  mostra agent nao listado, e a Home desse agent mostra so o nome. A descricao
  MUST ser escapada; a Home MUST NOT mostrar instrucoes, arquivos ou contexto
  do agent, porque qualquer pessoa do workspace abre a aba;
- todo texto MUST caber nos limites do Block Kit (header ate 150 caracteres,
  texto ate 3000, no maximo 100 blocks por view);
- `private_metadata` MUST carregar uma impressao do conteudo; se a view que o
  usuario ja tem traz a mesma impressao, o runner MUST NOT publicar de novo;
- falha de `views.publish` MUST ser registrada no log com o erro do Slack
  (`not_enabled` nomeia a Home Tab desligada) e MUST NOT derrubar o envelope
  nem o runner: o proximo `app_home_opened` tenta de novo;
- cada `views.publish` MUST ter prazo (4 s) e MUST ser abortado ao estourar:
  somado ao `auth.test` (5 s), o envelope fecha dentro do prazo de 10 s do
  drain, e um Slack que nao responde nunca trava o restart do runner.

O app Slack precisa assinar o evento `app_home_opened` e ligar a Home Tab.
`views.publish` nao exige escopo.

## App Home do Dono (painel de operacao)

O dono da instalacao (o contato com a tag `permission-owner`, `allowed`) abre a
aba Home do app e ve o estado do Ravi em vez da Home padrao:

- o runner MUST decidir quem abriu pela identidade de plataforma do `user` do
  evento nesta instancia (`resolveScopedSlackIdentity` + `isInstallationOwnerContact`);
  sem identidade, alias ambiguo, contato bloqueado ou qualquer erro de leitura,
  a pessoa MUST receber a Home padrao (falha fechada). Ninguem alem do dono ve
  o painel, porque qualquer pessoa do workspace abre a aba;
- o painel MUST mostrar, de uma leitura `readOpsHealthSnapshot` do core (sem
  canal): alertas, maquina (carga 1/5/15 em N nucleos, memoria, disco do state
  dir, tempo ligada), pedidos salvos esperando vaga de runtime (sessao e idade,
  ocupacao do pool na ultima recusa; so os retomaveis: um pedido ja reivindicado,
  `assigned`, rodando ou travado apos queda, nao conta nem na fila nem no alerta
  de idade), as threads abertas da sessao de DM do dono
  (agrupadas na aba Threads, abaixo) e as
  credenciais habilitadas por provider (quantas disponiveis, quando a esgotada
  volta) so por rotulo, e as decisoes do dono (abaixo);
- o painel MUST ter abas (botoes no topo, `action_id` `ravi_home_tab_<aba>`,
  valor = id da aba): Visao geral, Decisoes, Threads, Maquina, Credenciais. A
  lista de abas, a ordem e o tamanho de cada lista sao DADO do core
  (`OwnerHomeLayout` em `src/ops/owner-home.ts`), nunca fixos no renderer; a
  aba aberta MUST ter `style: primary`; Decisoes e Threads MUST mostrar a
  contagem quando a leitura deu certo (a de Threads com `+` quando a leitura
  chegou ao limite da pagina, porque ai e um piso). A aba de cada pessoa fica no state dir
  (`owner-home/<conta>.tabs.json`, 0600); o clique MUST gravar a aba so quando
  quem clicou e o dono (mesma checagem da publicacao) e so para uma aba que o
  layout conhece; o clique de outra pessoa nao grava nada e recebe a Home
  padrao. Clique de aba (inclusive de uma aba que o layout nao conhece mais)
  MUST NOT iniciar turno nem chegar a agent;
- Visao geral MUST mostrar quatro cartoes (decisoes esperando, threads que
  precisam de atencao, disco e carga, credenciais) e, se uma leitura falhou,
  "indisponivel agora", nunca zero;
- Decisoes MUST listar as decisoes abertas cujo dono e o contato dono
  (`owner_type = human`), a mais antiga primeiro (no maximo 8, o
  resto contado sem instruir a responder itens indisponiveis), com a pergunta em `plain_text`, o titulo e o link da thread
  e o tempo de espera; uma decisao com opcoes MUST ter um botao por opcao permitida (a
  recomendada com `primary`) e *Outra resposta…*; sem opcoes, so
  *Responder…*. Uma decisao de tarefa (sem cartao) MUST aparecer sem botao,
  dizendo que e de uma tarefa e como responder por ela. Depois, as ultimas 15
  que o dono respondeu PESSOALMENTE, sob “Suas respostas” (pedir contexto não significa aprovar) (a fonte registrada e a mensagem dele ou o
  clique dele no cartao; resposta registrada por uma sessao sem a palavra
  dele nao entra) e as ultimas 5 substituidas. Uma decisao cuja thread e de
  outra conta ou instancia do Slack (outro workspace) MUST NOT aparecer: as
  abertas sao so contadas ("responda por la"). O recorte por workspace MUST
  vir na leitura, ANTES de qualquer limite: decisoes de outro workspace nunca
  empurram as deste para fora. As decisoes abertas e as contagens delas
  (deste workspace e de outro) MUST sair de UMA leitura so, sem contagem em
  leitura separada: o numero e o tamanho da lista que essa leitura trouxe, e
  quando a leitura bate no teto (500) cada numero aparece como piso (`N+`).
  Decisoes de thread sem registro de origem MUST ficar fora das listas,
  historicos e contagens antes dos limites. Tarefas continuam visiveis.
  Se a origem sumir durante a projecao, interromper a leitura sem exibir o texto.
  Leitura que falhou MUST dizer
  que nao leu, nunca "nada esperando";
- o botao de decisao da Home (`ravi_home_decision_<n>`, valor
  `<id>:<revisao>[:<opcao>]`) MUST abrir o MESMO formulario do cartao da thread
  da decisao. A conta, a instancia (slug ou id canonico), a conversa e a
  sessao da thread MUST corresponder a origem registrada. O canal e a raiz
  vem do registro da thread. A Home aceita raiz iniciada por pessoa ou pelo
  app. Apenas controles na propria raiz exigem autoria do app. Conferir dono
  verificado, decisao aberta e revisao no clique e no envio. Pre-selecionar
  a opcao do botao e registrar o formulario, sem responder antes do envio.
  Falha nessa checagem MUST abrir apenas o aviso. Uma thread sem vinculo
  valido neste app MUST aparecer sem botao quando visivel ao dono. A lista e
  o clique conferem a sessao em uso, o chat canonico e sua inscricao ativa.
  Apos desvincular, informar a indisponibilidade sem apontar para outro cartao.
  Se a origem sumir durante a leitura, mesmo alem do limite de exibicao,
  interromper a leitura antes de contar as decisoes. Se a politica de saida
  estiver indisponivel, mostrar erro no painel e apenas um aviso no clique,
  sem registrar formulario.
  A lista e o formulario MUST respeitar a protecao de saida da conversa de origem.
  Preservar a numeracao original das opcoes no cartao e no formulario.
  Pergunta retida aparece indisponivel e sem acao. Omitir efeitos que nao
  possam ser exibidos integralmente e recomendacoes restritas ou sem opcao visivel.
- Threads MUST agrupar as threads (precisa de atencao, esperando decisao,
  esperando CI/revisao/merge com o numero da PR, rodando, esperando outra
  coisa, paradas), cada grupo da mais antiga para a mais nova (no maximo 8, o
  resto contado); uma thread com turno em falha ou interrompido MUST ficar em
  "precisa de atencao" mesmo quando tambem espera algo; uma secao nunca corta
  uma linha (nem um link) ao meio; a Home MUST NOT fechar thread;
- o painel MUST ir so para quem a identidade desta instancia (nunca o vinculo
  legado sem instancia) resolve como dono, com o workspace do bot conhecido
  (`auth.test`) e igual ao do evento quando o evento traz `team_id`;
- quem recebeu o painel e deixou de ser dono MUST receber a Home padrao no
  proximo ciclo do timer (a lista de quem tem o painel fica no state dir e
  sobrevive a reinicio); publicacoes de um mesmo usuario MUST ser serializadas
  e uma rajada MUST virar no maximo duas publicacoes;
- a fila e as threads do painel MUST excluir o namespace reservado do human
  bridge (`console-<uuid>`, `isBridgeSessionRef`), como toda listagem generica,
  o dono incluso; as threads MUST ser so as desta conta e instancia, filtradas
  ANTES do limite de leitura (uma pagina cheia de threads de outra conta nunca
  vira "nenhuma thread aberta");
- falha de leitura MUST aparecer com motivo fixo (sem caminho nem mensagem
  crua); disco nao medido MUST virar alerta;
- uma secao que nao pode ser medida MUST dizer isso ("nao consegui medir"),
  nunca aparecer vazia ou zerada; o painel nunca fica em branco;
- o painel MUST NOT carregar segredo nem argv de processo; como so o dono o
  ve, a thread MUST aparecer pelo titulo do pedido gravado (a primeira linha
  nao vazia, depois de aparar espacos, qualquer que seja o que a termina: CRLF,
  LF, CR, VT, FF, NEL, LS, PS ou espaco de largura zero; sem o rotulo em
  maiusculas do brief, cortada em 60 caracteres) e, sem nenhuma linha, pelo
  nome da sessao da thread; nenhum outro trecho do prompt entra no painel. O titulo pode ser texto de terceiro (uma thread iniciada por outra
  pessoa num canal);
- texto escrito por agente (titulo de thread, pergunta, resposta) MUST ir como
  `plain_text` ou, em mrkdwn, numa linha so e escapado (`&`, `<`, `>`), de modo
  que `<@U…>`, `<!channel>` e `<url|texto>` aparecem como texto; link de thread
  so vira link quando e um link `slack://`. Marcas de formatacao (`*`, `_`)
  num titulo podem renderizar como estilo: nao e contrato;
- o painel MUST ser medido e publicado de novo a cada abertura da aba e a cada
  toque no botao *Atualizar* (`action_id` `ravi_home_refresh`, so em view
  `type: "home"`); esse toque MUST NOT iniciar turno nem chegar a agent, e o
  usuario do toque e julgado de novo como dono a cada publicacao;
- alem do evento, o runner MUST medir e publicar de novo o painel de cada
  usuario Slack desta instancia que seja o dono num timer leve (padrao 60 s,
  minimo 10 s, sem sobreposicao; a leitura de saude e reaproveitada por 5 s). `views.publish` nao
  depende de `app_home_opened`: com a Home Tab ligada, a aba do dono fica
  atual e nunca em branco mesmo quando o Slack nao entrega o evento. O timer
  MUST parar no drain e no stop do runner;
- a Home periodica exige um transporte que aceite `views.publish` (Socket Mode,
  ou um gateway que encaminhe o metodo). Sem o metodo (o gateway responde
  `Unsupported Slack method`), a Home nao atualiza; o runner MUST NOT mudar de
  comportamento por isso (o timer, a abertura e o Atualizar seguem tentando, e
  o polling de eventos segue) e MUST registrar no maximo UM aviso por execucao
  ("este gateway nao aceita views.publish; ...");
- a medicao e barata (sem processo externo).

Nao faz parte deste contrato: a Home (padrao ou do dono) num gateway que nao
suporta `views.publish`; ali a aba fica como o Slack a deixa.

## Permissoes

As mutacoes seguem dry-run por padrao e exigem `--execute`.

Escopos Slack iniciais:

- `chat:write` para enviar e atualizar mensagens;
- interatividade habilitada no app Slack para receber payloads;
- Socket Mode habilitado para entregar interacoes ao runtime;
- `blocks.validate` nao requer escopo extra, mas deve usar credencial Slack
  configurada pelo broker.

Credenciais continuam no broker/connection Slack. Agents nao recebem tokens.

## Fora Do Escopo Inicial

- modal lifecycle completo com `views.open` e `views.update`;
- App Home customizada por agent ou por usuario (a padrao esta em
  "App Home Padrao"; o layout do painel do dono ja e dado no core, mas nao ha
  ainda como a pessoa mudar o seu);
- menus externos dinâmicos;
- renderer Markdown -> Block Kit;
- DSL de templates Ravi para Block Kit.
