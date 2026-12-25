# Front do Ravi: arquitetura

Revisão 3, 29/11/2026: **shell-first**. O Luís abriu o spike da revisão 2 e rejeitou a UI: "não tem nada a ver com a ui do tucano"; "não era pra focar nos apps assim". A unidade do front é o **shell**: sidebar com instâncias, conversas/sessões, agentes, aprovações e settings; conversa como view principal; páginas e overlays. A organização segue a do Tucano (mapa em `studies/tucano-ui-components.md`), sem copiar código. Apps deixam de ser o centro e viram uma superfície do shell (aba Apps e slots), mantendo o contrato de componente provado na revisão 2 (seção 3).

Revisão 2, 29/11/2026: **UI code-first**. A revisão 1 (28/11) era só manifest; o Luís a rejeitou em 29/11. Palavras dele: "preciso rodar código, criar componentes completamente customizáveis, que usem todo o poder do JavaScript; não quero prender, não posso limitar ao ambiente". Agora o app traz o próprio componente JS, em um de dois modos explícitos de confiança: **host** e **sandbox**. O manifest semântico (`apps/ui`) continua para views simples e para o renderer nativo do mobile, mas deixou de ser o único caminho.

O transporte e a autoridade não mudaram: ponte humana do Console (`ravi-console-gateway/1`, #761). Fontes: `studies/tucano.md`, `studies/composability.md`, `studies/ravi-surfaces.md`, `studies/spike-deploy.md`.

## 1. O pedido em uma frase

Um front no Console standalone que enxerga todas as instâncias do Ravi da org e deixa cada pessoa usar sessões, agentes e apps conforme as permissões dela. Os apps trazem componentes de código, com JS e qualquer lib, e o front troca a versão de um app ao vivo, sem restart. Depois vira app desktop e mobile.

## 2. Desenho

```
 navegador / desktop (Tauri) / mobile (shell nativo + WebView)
          │  sessão OIDC do Console
          ▼
 ┌──────────────────────── Console (ravi-console, módulo oss "ravi-front") ────────────────────────┐
 │ Shell: navegação, slots, troca de pessoa e instância, painel ao vivo                              │
 │  ├─ host de componentes ── modo host:    ESM no realm do shell (app aprovado e assinado)          │
 │  │                     └─ modo sandbox:  iframe sem same-origin + ponte postMessage tipada         │
 │  └─ renderer de views do interfaces.ui (views simples e fallback nativo)                          │
 │ BFF: /front/api/* + um SSE por navegador; serve bundles por hash                                  │
 │ Autoridade: roles, membros e policy da org decidem o que a pessoa PODE PEDIR                      │
 │ Assinador: ConsoleGrant (EdDSA, ≤ 30 s, JTI único) por chamada                                    │
 └─────────────┬───────────────────────────────┬────────────────────────────────┬───────────────────┘
               │ SSH restrito: `ravi bridge serve-stdio` (#761)                   │
               ▼                               ▼                                ▼
     daemon A (RAVI_HUMAN_BRIDGE=1)      daemon B                          daemon N …
     confere grant, matrícula, replay, época, escopo e o teto local; executa;
     auditoria + recibo; journal SSE; serve os arquivos de UI do app (por hash)
```

### 2.1 Quem é dono de quê

| Peça | Dono | Origem |
|---|---|---|
| Identidade da pessoa | Console (OIDC) | existe |
| O que a pessoa pode pedir | Console (roles #177, membros #179/#181, policy) | existe; faltam as ações `ravi.front.*` |
| O que o runtime aceita | Daemon (grant da #761 + teto local + break-glass) | existe |
| Código de UI do app | Pacote do app (`interfaces.web`), servido pelo daemon da instalação | **novo** |
| Views semânticas | Manifest (`interfaces.ui`) | existe |
| Se um app pode rodar em modo host | Operador da instalação (aprovação explícita, auditada) | **novo** |

## 2.2 O shell (revisão 3)

O front é um shell com a organização do Tucano (mapa em `studies/tucano-ui-components.md`). A organização é a mesma; o código é outro, porque o Tucano é Electron e este shell é React 19 + Vite + TS no Console.

| Região | O que tem | Fonte dos dados |
|---|---|---|
| Grid | `sidebar | main`; sem barra global; a sidebar tem a cor do fundo, e o main é um cartão flutuante (margem 8, raio 14, sombra). Cada view desenha o próprio cabeçalho. | — |
| Sidebar, topo | voltar/avançar e **seletor de instância** (logo, nome, saúde, menu com todas as instâncias da org) | `local_installations` (F1) / config (spike) |
| Sidebar, nav | **Aprovações** (com contador de todas as instâncias) e **Visão geral** | `decisions list`, ponte |
| Sidebar, seções dobráveis | **Sessões** da instância (recência, "+" abre nova conversa) e **Agentes** (clique abre o AgentCard; duplo clique abre a página) | `sessions list`, `agents list` |
| Sidebar, rodapé | **Apps**, **Settings** e a pessoa | `apps list` |
| Redimensionar | alça de 9px; 200–480 px; duplo clique volta a 248; setas movem 16 px (48 com Shift); largura guardada | — |
| Conversa (view principal) | cabeçalho com agente (abre o card), instância, modelo e estado ao vivo; timeline numa coluna de 860 px: minha mensagem em bolha à direita; agente em linha cheia com avatar, agrupado por 5 min; passos de ferramenta agrupados numa linha cinza que abre a lista; card de aprovação inline; linha de sistema; recibo no hover; indicador "trabalhando"; composer com raio 20, rascunho por sessão, Enter envia, Parar | histórico: `sessions read`; ao vivo: SSE `sessions/{nome}` |
| Páginas | Agente (abas Visão geral / Sessões / Permissões), Aprovações (esperando você + histórico), Settings (grupos segmentados: Instâncias, Provedores, Acesso; Card → Row), Apps, Visão geral | daemon de cada instância |
| Overlays | Modal (nova conversa, conectar Codex), Toast (baixo, centro), AgentCard (popover de 320 px com faixa na cor do agente, modelo, sessões, Mensagem / Ver perfil) | — |
| Estado | um store com `useSyncExternalStore`; `View` é uma união discriminada trocada só por `navigate()`, com pilhas de voltar e avançar; snapshot por instância + eventos SSE | — |

Apps deixam de ser o centro e viram uma **superfície**: a página Apps lista o que o daemon deixa a pessoa ver, e cada app abre o componente de código (modo host) ou a view semântica. O contrato da seção 3 não mudou.

## 3. Modelo de componente

### 3.1 Declaração

O código entra por uma interface nova, `interfaces.web`. Ela não entra dentro de `interfaces.ui` porque a spec normativa `apps/ui` proíbe código ali: o validador atual recusa `routes[].component` ("app UI must use Ravi semantic design-system primitives"). Separar as duas preserva o que já valida e deixa explícito que é outro contrato.

```json
"interfaces": {
  "ui":  { "routes": [{ "id": "main", "path": "/apps/painel", "label": "Painel", "view": "resumo" }],
           "views":  [{ "id": "resumo", "type": "dashboard", "query": { "operation": "painel.data" } }] },
  "web": { "routes": [{ "id": "main", "path": "/apps/painel", "label": "Painel", "component": "painel" }],
           "components": [{ "id": "painel", "entry": "ui/painel.js", "mode": "host",
                            "slots": ["app.main", "home.widget"] }] }
}
```

Uma rota `web` com o mesmo `id` de uma rota `ui` substitui a view no web. A view continua como fallback (renderer nativo e falha do componente).

### 3.2 Contrato do módulo

ESM com uma exportação:

```js
export function mount(el, ctx) {
  // JS total: DOM, canvas, WebGL, qualquer lib (bundle próprio ou import de CDN), React/Vue/Svelte/nada.
  return { unmount() {}, getState() { return {/* estado serializável */} } };
}
```

`ctx` (congelado) traz `person`, `instance`, `app {id, version}`, `slot`, `previousState`, e a ponte:
- `query(op, args)` e `action(op, args)`: operação do app, autorizada pelo daemon. `action` envia `execute` nas operações mutantes;
- `subscribe(topic, fn)`: eventos do daemon que a pessoa pode ver;
- (F2) `navigate`, `notify`, `theme`.

Por que `mount(el, ctx)` e não "componente React": o contrato não prende o app a framework nem a versão de React, que é a dor do Module Federation. Para quem quer React, o shell pode oferecer um import map com `react`/`react-dom` fixos como dependência opcional compartilhada (D8).

### 3.3 Slots

Vocabulário fechado de pontos de montagem no shell. O app escolhe onde aparece; o shell decide o layout ao redor.

| Slot | Onde |
|---|---|
| `app.main` | página inteira da rota do app |
| `home.widget` | cartão na home, um por instância |
| (F2) `session.sidebar`, `session.header`, `task.card`, `decision.panel` | contextos de sessão, task e decisão |

### 3.4 Ciclo de vida, versão e troca ao vivo

1. **Descoberta:** o catálogo de cada instância traz, por componente, `mode`, `slots` e o **hash do conteúdo** do entry. O hash do app inclui os hashes dos bundles.
2. **Carga:** `import()` de uma URL endereçada por conteúdo (`…/c/<componente>/<hash>.js`, `cache: immutable`). O BFF só serve o bundle depois de o daemon autorizar `apps show` com o contexto da pessoa. Hash desatualizado volta 409.
3. **Troca sem restart:** chega `ravi.apps.changed` (no spike, polling). O host importa a versão nova, chama `getState()` da antiga e monta a nova ao lado com `previousState`. Só desmonta a antiga **depois** que a nova montou.
4. **Contenção de erro:** se o import ou o `mount` da nova falha, a antiga continua no ar e o shell avisa. Erro na primeira carga mostra um cartão de erro no slot, e a view semântica fica disponível como fallback.
5. **Memória:** ESM não descarrega. Cada versão carregada fica no realm até o próximo reload. É aceitável para trocas ocasionais; o shell pode sugerir reload depois de N trocas.

### 3.5 Host vs sandbox

| | **host** | **sandbox** |
|---|---|---|
| Para quem | app da org ou de publisher confiável, pacote assinado, instalação aprovada pelo operador | app de terceiro |
| Onde roda | ESM no realm do shell | iframe `sandbox="allow-scripts"` sem `allow-same-origin` (origem opaca), CSP própria |
| Poder | **tudo**: DOM do shell, sessão, `fetch` ao BFF como a pessoa, qualquer lib | JS total **dentro do frame**; fora dele, só a ponte |
| Ponte | `ctx` é conveniência, não fronteira | `ctx` por postMessage com schema; o shell valida, o Console assina, o daemon autoriza |
| Granularidade | **tudo ou nada**: não existe "host com permissão parcial" | por operação declarada no manifest |
| Troca ao vivo | `import()` da versão nova no mesmo slot | recarrega o iframe com o bundle novo |
| Falha | contida no host (try/catch e versão anterior) | contida no frame |

O modo é declarado pelo app e **concedido** pela instalação. Um app que declara `host` sem aprovação não carrega como host. No spike isso aparece como `HOST_NOT_APPROVED`; no produto, ou cai para sandbox, ou fica fora (D5). A interface `mount(el, ctx)` é a mesma nos dois modos, e o sandbox é um modo, não uma fase posterior.

### 3.6 O que muda no daemon

- spec nova `apps/web` (código de UI, modos, aprovação), sem afrouxar `apps/ui`;
- comando de leitura dos arquivos de UI do app (`apps ui-asset <id> <path>`), endereçado por hash, exigindo `use app:<id>` e liberado no `consoleScope` da ponte. No spike, o BFF lê a pasta de plugins montada só-leitura;
- emitir `ravi.apps.changed {appId, version, manifestHash}` em install, update, rollback, uninstall e mudança de trust;
- aprovação de host: `apps trust` ganha `--mode host` com o publisher (chave) registrado e auditoria.

## 4. Onde os estudos e as revisões divergiram

| Tema | Decisão | Por quê |
|---|---|---|
| Transporte Console → daemon | SSH restrito da #761 | já é spec, já passou 43 checagens ponta a ponta, não abre porta no daemon |
| Onde o front mora | módulo `oss` "ravi-front" no ravi-console | reaproveita OIDC, roles, membros, catálogo de autorização e o sistema de módulos |
| Permissão por pessoa | Console assina, daemon confere e aplica o teto | contrato da #761; o daemon não conhece as pessoas do Console |
| **UI: manifest-only × código** | **código first-class em dois modos (host e sandbox); manifest para views simples e mobile nativo** | pedido do Luís (29/11). A revisão 1 rejeitou bundle por segurança; agora o risco é aceito no host, de forma explícita e aprovada, e contido no sandbox. Não existe meio-termo de "host parcial". |
| **O que é o front: demo de apps × shell** | **shell** (rev. 3) | O Luís rejeitou o spike da rev. 2 ("não era pra focar nos apps assim"). Apps viram superfície; a unidade é o shell com instâncias, sessões, agentes, aprovações e settings. |
| DeepSeek Harness | adota-se a ideia de slots + bundle; recusa-se o "sem modo" | o DSH injeta todo plugin com poder total e sem escolha; aqui o poder total exige aprovação, e terceiro vai para o sandbox |

## 5. O que o spike provou (VM `pilot-console`)

**Revisão 3 (shell):** http://pilot-console:9480 serve o shell em React 19 + Vite + TS, construído na própria VM. Com o Luís, ele mostra as duas instâncias no seletor, as sessões e os agentes reais de cada daemon, e a conversa `front-loja-a` com o histórico (`sessions read`) e o journal ao vivo (`sessions/{nome}`). Uma mensagem enviada pelo composer vira um turno real do Codex: "pensando", depois "O turno falhou: 401 Unauthorized" (falta o login, D11). Com a convidada, o próprio daemon recusa sessões, agentes e eventos, e o shell mostra isso nas seções. AgentCard, Aprovações, Settings (login de Codex por código) e Apps (componente host do `painel`) estão no ar. Screenshots: `docs/front/shots/shell-*.png`.

Caminho de dados da conversa no spike: **sessão comum do daemon pelo gateway** (`sessions send` cria a sessão `front-<agente>-<id>`, `sessions read` + SSE `sessions/{nome}` mostram), com o contexto da pessoa. Não é o port do Fleet: a F1 troca por `sessions.conversations.*` da ponte (conversa privada, grant por chamada, `decide` na aprovação inline). Foi o caminho mais curto com dados reais e sem mock.


Projeto isolado `ravi-front-spike` (`/srv/ravi-front-spike`), com dois daemons descartáveis `ravi.bot@3.261128.27` ("Loja Paulista" e "Loja Copacabana"), BFF e SPA. Não toca nenhum outro projeto da VM.

| Prova | Resultado |
|---|---|
| Várias instâncias num front | catálogo de cada instância vem do próprio daemon |
| Permissão decidida pelo daemon | a convidada só vê os apps com `use:app`; ações mutantes, sessões e eventos do sistema voltam 403 do daemon |
| View semântica (rev. 1) | kanban de `pedidos` só pelo manifest; manifest 0.1.0 → 0.2.0 trouxe a rota "Resumo" em até 2 s |
| **Componente de código, modo host (rev. 2)** | app `painel` com `ui/painel.js` próprio: canvas animado, `Intl`, Web Animations e `import()` de lib de CDN (`canvas-confetti`); montado em `app.main` e em `home.widget` nas duas instâncias |
| **Troca ao vivo** | `sh demo.sh painel v2 a`: o slot passou da v1 (barras em canvas) para a v2 (SVG, outro layout) **sem reload da página** (marcador em `window` sobreviveu) e com `previousState {"selected":3}` herdado; a instância B continuou na v1 |
| **Contenção de erro** | uma versão cujo `mount` lança: a v2 continuou no ar e o shell avisou |
| **Bundle autorizado pelo daemon** | URL por hash; sem login, 401; hash velho, 409 `STALE_VERSION`; o bundle só sai depois de `apps show` passar com o contexto da pessoa |
| **Ação de dentro do componente** | o mesmo botão: 200 para o Luís; para a convidada, "o daemon recusou: 403 PERMISSION_DENIED", mostrado pelo próprio componente |

Atalhos do spike (todos trocados na F1/F2): login por escolha de pessoa, HTTP direto ao gateway numa rede Docker interna, polling no lugar de `ravi.apps.changed`, pasta de plugins montada no lugar de `apps ui-asset`, lista `hostApps` no lugar de aprovação assinada, e modo sandbox não implementado.

Achados que viram trabalho: sem o binário `codex` no PATH, o daemon registra `Uncaught exception` (ENOENT) no spawn do provider em vez de falhar o turno com erro tipado; `decisions ask` só aceita origem em thread ou task (não dá para semear aprovação a partir de sessão comum); `apps.list` rodado pelo router num contexto-filho volta vazio; `daemon init-admin-key` com o daemon rodando dá `UNHANDLED_ERROR`/`STATE_SCHEMA_BUSY`; o validador avisa `Unknown interface "web" will be ignored by v1 discovery` (vira a spec `apps/web`).

## 6. Fases

| Fase | Entrega | Mudou na rev. 2? |
|---|---|---|
| **F0** (feita) | spike: **shell** (rev. 3), componente host e troca ao vivo (rev. 2), views (rev. 1) | ampliada |
| **F1** Shell + conversas | **o shell desta revisão** como módulo `oss` "ravi-front" do Console (sidebar, conversa, páginas, overlays, store); port do assinador, transporte SSH, entrega durável e conversas do Fleet sobre roles/membros atuais; aprovação inline ligada a `sessions.conversations.decide`; registro de instalação com destino SSH e chave pinada | **sim**: o shell entra na F1, não só o port |
| **F2** Apps como superfície | spec `apps/web`; `apps ui-asset` no `consoleScope`; `ravi.apps.changed`; host de componentes (host e sandbox) dentro do shell: página Apps e slots `session.sidebar`, `session.header`, `task.card`, `decision.panel`; aprovação de host com publisher assinado; renderer das views semânticas | **sim**: apps viram superfície do shell |
| **F3** Sessões existentes e operação | leitura de sessões de canal (D2), "o que está rodando agora", inbox de decisões e pedidos de permissão (adaptador web no core), recibo de custo | não |
| **F4** Desktop e mobile | desktop: Tauri sobre o shell; mobile: o mesmo shell responsivo (a sidebar vira gaveta abaixo de 760 px) num app nativo com WebView, e o renderer nativo só para `interfaces.ui` e offline | **sim**: o shell é a unidade que vai para o mobile |

## 7. Decisões abertas (uma recomendação cada)

| # | Decisão | Recomendação |
|---|---|---|
| D1 | A ponte só aceita agentes em **Codex** | F1 só com Codex; abrir em paralelo a frente de core que dá o mesmo isolamento ao Claude. |
| D2 | **Sessões existentes** (Slack/WhatsApp) no front | F1 só conversas privadas; leitura das existentes na F3, para participantes do chat e admin. |
| D3 | Instâncias **atrás de NAT** | SSH agora; canal de saída do daemon só quando aparecer o primeiro caso. |
| D4 | Vínculo **pessoa ↔ contato** (`ravi link`) | Obrigatório para agir, opcional para ler. |
| D5 | **Quem aprova o modo host, e o que a aprovação cobre** | O admin da instalação aprova app + chave do publisher, uma vez. Versões novas assinadas pela mesma chave entram sem nova aprovação (é o que permite a troca ao vivo), com auditoria. Troca de chave ou de `sandbox` para `host` pede aprovação de novo. Host não aprovado cai para sandbox. |
| D6 | **Onde a F1 roda primeiro** | Na VM `pilot-console`, no lugar do spike; a produção do cliente piloto só depois. |
| D7 | **Mobile: WebView ou nativo** | WebView para componentes de código (é o único jeito de rodar o JS do app) dentro de shell nativo; renderer nativo só para views `interfaces.ui` e offline. O bundle vem do servidor como conteúdo web, sem baixar código nativo. |
| D8 | **Dependências compartilhadas** | Sem Module Federation. Cada app traz o próprio bundle. O shell oferece um import map opcional com `react`/`react-dom` fixos para quem quiser. |
| D9 | **De onde vem o bundle** | Do daemon da instalação (`apps ui-asset`, por hash, pela ponte), com cache por hash no Console: instâncias diferentes podem rodar versões diferentes do mesmo app. |
| D11 | **Conversa com resposta no spike** | O Luís conecta o Codex pelo próprio shell (Settings › Provedores › Conectar: código de dispositivo no daemon de cada instância). Sem isso, a timeline mostra o turno real falhando com 401. Não copiar credencial do Mac para a VM. |
| D12 | **Visual**: tokens do Tucano (neutros quentes, primário em tinta) com acento violeta do Ravi | Manter a organização e a família visual; o acento e o logo são do Ravi. |
| D10 | **Origem do sandbox** | iframe `sandbox="allow-scripts"` sem same-origin (origem opaca) + CSP. Origem própria por app só se um app precisar de storage persistente. |

## 8. Riscos

- **Host é poder total.** Um app host comprometido (ou a lib de CDN que ele importa) age como a pessoa logada em **todas** as instâncias a que ela tem acesso: lê o DOM, chama o BFF, vê eventos. Equivale a XSS autorizado. Mitigações: aprovação por publisher assinado, auditoria de carga por hash, revogação que remove o app do catálogo na hora, e sandbox como padrão para quem não é da org.
- **Supply chain do host:** `import()` de CDN no realm do shell. Decidir se o host pode importar de qualquer origem (o Luís pediu sem limite) ou só de origens que o pacote declara. O spike importa de `esm.sh`.
- **A spec atual proíbe código no `apps/ui`.** A F2 cria `apps/web` em vez de afrouxar a `apps/ui`. Se alguém afrouxar a `apps/ui`, o renderer nativo e o mobile ficam sem fallback.
- **Vazamento de memória e estado na troca ao vivo** (ESM não descarrega); um `unmount` mal escrito deixa listener vivo. O host chama `unmount` sempre e aborta o `ctx`; o resto é do app.
- **CSS do host vaza para o shell e vice-versa.** Se virar problema, montar em shadow root (o contrato `mount(el)` permite sem mudança).
- Herdados da rev. 1: Fleet × Console divergiram em 01/11; uma org por runtime; upgrade, backup e TLS do standalone não provados; VM compartilhada com disco a 87%.
