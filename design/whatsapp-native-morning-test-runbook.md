# Runbook: teste do canal nativo de WhatsApp (sombra, virada e volta)

Para o operador executar sozinho, no terminal da máquina onde roda o daemon. Escrito em 01/12/2026 contra o código do
`origin/dev` em `83af6ed63` (squash da #1161, que traz a sombra inteira): cada nome e cada mensagem foram conferidos por
grep no código (`src/cli/commands/channels.ts`, `whatsapp-pair.ts`, `src/channels/channel-mode.ts`, `shadow.ts`,
`account-resolution.ts`, `whatsapp/driver.ts`, `neutral-dispatcher.ts`, `legacy-omni-bridge.ts`), e não contra o CLI
instalado. O instalado só tem o que a release `@next` tem, e o `@next` só traz uma PR depois que o CI do `dev` fecha e o
`Version And Publish` roda.

**Já em `dev`:** pareamento e flock do sidecar (#1154, #1155), padrão `shadow` da linha nova (#1156), despacho neutro
(#1146 a #1148), despachante próprio do driver (#1157, `neutralDispatch`), o dono por instante da mensagem (#1158) e o
modo sombra com `shadow-report` e a trava do `mode active` (#1160 e #1161). O que não vale mais é qualquer marca de
dependência: **o que decide se um passo existe é a release instalada**, e a seção 0 manda conferir cada item no CLI. Se
faltar: **pare essa etapa e leve ao `main`**; as outras seguem. **A versão não está escrita aqui**: o `main` informa, na
mensagem da manhã, qual `ravi --version` precisa estar instalado.

Regra de ouro: o dono de cada mensagem é decidido pelo instante dela (`channels.mode_since`, #1158). Virar ou voltar
**não exige restart do runner**, e cada mensagem tem um dono só, **com duas ressalvas**: a **janela de ~30 s** depois do
`set` (seção 6) e o **segundo da virada**, que fica com o Omni (seção 10). Além disso, **a virada só funciona com um
despachante de entrada ligado** (seção 5): sem ele, o Omni descarta a conta e o nativo segura a mensagem, e **ninguém
responde**. Ligar ou desligar o despachante, ao contrário de virar, **pede `ravi channels restart`**. O que o número real
ainda precisa provar está na seção 11.

## 0. Antes de começar

1. **Instalar a release, de um terminal, nunca de dentro de um turno de agente:**
   ```bash
   ravi update --next
   ravi channels restart
   ravi channels status
   ```
   `update --next` ainda pode deixar o runner de canais na versão velha; o `restart` e a conferência de versão do
   `status` fecham isso. Versão do daemon e a do runner têm de ser a mesma. Depois, confira **`ravi --version` contra a
   versão que o `main` informar** na mensagem da manhã; se não bater, pare e avise.
   **Quantos `ravi channels restart` o teste tem:** três, na ordem: (1) na instalação, (2) **depois de `channels create`**
   (seção 1: o runner só lê as linhas ao subir), (3) depois de ligar o despachante (seção 5). **Cada `restart` derruba por
   alguns segundos todos os canais do runner, incluindo o Slack** (é por onde o `main` fala com o Luís): não rode no meio
   de uma conversa importante.
   **Se o `update --next` quebrar o daemon ou o runner:** a saída é `ravi update --rollback` (**só de um terminal no host**;
   sem `--execute` mostra a prévia da volta à release anterior, com o estado dela; `ravi update --rollback --execute`
   aplica) e **avise o `main`**.
2. **O que a release precisa trazer.** Confira cada item no CLI instalado, não na memória:
   ```bash
   ravi channels create --help | grep -- --mode          # --mode na criação da linha
   ravi channels set --help | grep -i mode               # a chave `mode` do set
   ravi whatsapp pair --help                              # pareamento (#1154)
   ravi channels shadow-report --help                     # veredito da sombra (#1160/#1161)
   ```
   Sem `--mode` não há como criar a linha em `shadow` de forma explícita: pare e peça outra release. Sem `whatsapp pair`
   não há como parear pelo CLI: pare e leve ao `main`. Sem `shadow-report` a release é anterior à sombra: a seção 4 vira
   conferência sem prova (4.3) e a virada não tem a trava de veredito; **leve ao `main` antes de virar**.
3. **O binário do sidecar vai dentro do pacote** e precisa de bit de execução. Neste Mac (Apple silício):
   ```bash
   PKG="$HOME/.bun/install/global/node_modules/ravi.bot"
   ls -l "$PKG/dist/sidecars/whatsapp/darwin-arm64/ravi-whatsapp-sidecar"   # tem de ter x
   "$PKG/dist/sidecars/whatsapp/darwin-arm64/ravi-whatsapp-sidecar" --version
   "$PKG/dist/sidecars/whatsapp/darwin-arm64/ravi-whatsapp-sidecar" --selftest && echo SELFTEST_OK
   ```
   `--version` imprime versão e commit; compare o commit com `SOURCE.md` ao lado do binário. Sem `x`:
   `chmod +x` no binário e anote, é defeito do pacote. Outra plataforma: troque `darwin-arm64` por
   `darwin-amd64`, `linux-amd64` ou `linux-arm64`. `RAVI_WHATSAPP_SIDECAR_BIN=<caminho>` no ambiente do runner substitui
   o binário (só para desenvolvimento).
4. **A conta que vai testar.** O nome da linha de canal é o nome da conta (`luis` no exemplo; use o da sua conta Omni).
   Conferir que a conta já existe no Omni e está mapeada:
   ```bash
   ravi instances list
   ```
   A coluna da conta deve ser a mesma que você vai usar como nome da linha. A ponte legada (seção 5) precisa dessa
   conta mapeada em `instanceToAccount`; se `instances list` mostra a instância com a conta, está mapeada.
5. **Número secundário primeiro**, se tiver. O desenho manda testar a sombra num número secundário antes do principal.
6. **Pré-condição: o cérebro responde.** O teste pode terminar **sem resposta nenhuma por configuração, não por defeito do
   canal**: sem rota para a conta, o remetente vira `pending` e **ninguém responde** (`inbound-route.ts`), e
   `dmPolicy`/`groupPolicy` vêm da rota ou da instância (`routerConfig.instances[<conta>]`); `closed` rejeita.
   **Estado em 01/12 ~06:45Z (confira de novo, muda):** `ravi instances show luis` dava `dmPolicy: closed`,
   `groupPolicy: closed`, `routes: []`, `agent: generic`, `live.state: disconnected`. Conferir e configurar o mínimo
   (comandos lidos em `src/cli/commands/instances.ts`):
   ```bash
   ravi instances show luis                  # dmPolicy, groupPolicy, agent, routes, live.state
   ravi routes list luis                     # as rotas da conta (vazio = ninguém responde)
   ravi routes explain luis <número do outro aparelho> --channel whatsapp   # qual rota pega esse remetente
   ```
   A configuração mínima é **uma rota só para o número do outro aparelho**, com política própria, sem abrir a conta
   inteira: `ravi instances routes add luis <número do outro aparelho, só dígitos> generic --policy open`
   (agente `generic`, o que a instância já usa; troque pelo agente que você quer testar). **Abrir `dmPolicy` na conta toda**
   (`ravi instances set luis dmPolicy open`; valores `open|pairing|closed`) **é decisão do dono da conta**: não faça isso
   por conta própria. **Se faltar rota ou política:** "enviei e não veio resposta" é **configuração**, não defeito do
   nativo: olhe `ravi contacts pending` (e `-a luis`) e o log por `pending` (`ravi channels logs --lines 200`).
   **O id da rota tem de ser o que o WhatsApp manda, não o que você digita** (nono dígito brasileiro e `lid:`): conta
   antiga pode ter o JID com 12 dígitos e a rota com 13 não casa. **Se a primeira DM não responder:** rode
   `ravi contacts pending -a luis`, crie a rota com o id **EXATO** que aparece ali (12 ou 13 dígitos, ou `lid:...`) e mande
   uma mensagem **NOVA**: a que ficou pendente **não volta** (foi aceita como pendente e não é reprocessada).
   A rota sugerida usa o agente `generic` (Opus), com sessão por remetente: **cada mensagem custa uma resposta de Opus**.
   Para outro agente, troque o último argumento do `routes add`.
7. **A sombra só compara com um Omni ATIVO na mesma conta e no mesmo número.** Estado em 01/12 ~06:45Z: o Omni `luis`
   (instância do número pessoal do Luís, whatsapp-baileys) estava **ACTIVE: no**; o único Omni de WhatsApp ativo era o
   `main` (o número do bot em produção, com clientes em grupos); `hana-zap` também inativo. Confira de novo pelo
   CLI do Omni (`omni instances list`, coluna ACTIVE; é o `--help` do Omni que manda). Conta cuja instância Omni está
   inativa: o relatório mostra **0 mensagens casadas e só-nativas, NÃO PASSA, e isso é esperado, não defeito**. Os dois
   desfechos do teste estão na seção 4.4.
8. **NÃO vire a conta `main` para `active` neste teste.** A conta `main` atende clientes em grupos; o nativo em `active`
   serve só DM de texto e segura grupo, mídia, edição e reação com `retry`: **virar a `main` para `active` DEIXA GRUPOS DE
   CLIENTE SEM RESPOSTA.** Em `shadow` ela só observa e é segura.

## 1. Criar a linha, em `shadow`, explícito

```bash
ravi channels create luis --provider whatsapp --mode shadow
ravi channels show luis --json
ravi channels restart && ravi channels status   # a linha nova só sobe no runner depois do restart; espere whatsapp:luis: unpaired
```

**Sem esse restart o `pair` da seção 2 falha com `CHANNEL_NOT_RUNNING`:** o runner lê as linhas de canal uma vez, ao
subir, e só registra o controle (o pedido de pareamento) das que subiram ali. O `pair` só confere a linha no banco e passa;
quem recusa é o runner. **Espere `whatsapp:luis: unpaired` no `status` antes do `pair`.**

- `--mode shadow` tem de vir **explícito**, mesmo que o padrão já seja `shadow`. Com a #1156 (A1c, em `dev`; confira
  que a release instalada a traz) um `create` sem `--mode` já nasce `shadow` para o WhatsApp; numa release sem ela nasce
  `active` e tira a conta do Omni na hora. O `--mode shadow` explícito dá o mesmo resultado nas duas, e o `show` mostra
  o que você pediu. Se esqueceu e a conta saiu do Omni: `ravi channels set luis mode shadow`.
- Depois de parear, a conta **só responde por esta linha** quando você rodar `ravi channels set luis mode active`
  (seção 6), com o veredito PASSA da sombra (seção 4). Em `shadow` o número pareado "não responde nada" pelo
  nativo: quem responde é o Omni. Isso é o padrão, não defeito.
- `show` deve mostrar `provider: whatsapp`, `enabled: true`, `mode: shadow`.
- Em `shadow` o Omni segue entregando tudo; o nativo só **observa**. Nada muda para quem manda mensagem.

## 2. Parear

```bash
ravi whatsapp pair luis
```

1. Rode no terminal local, no mesmo usuário e máquina do runner (recusa dentro de turno de agente: ali o caminho é
   `ravi whatsapp link`, abaixo).
2. O QR aparece no terminal. No celular: WhatsApp, Configurações, Aparelhos conectados, Conectar um aparelho, ler o QR.
   Alternativa: `ravi whatsapp pair luis --phone 5511999999999` (só dígitos, com código do país) mostra um código para
   digitar no celular em vez do QR. `Ctrl+C` fecha a janela e apaga o segredo.
3. **Janela de uns 160 s.** Expirou: o comando sai com `PAIRING_EXPIRED` e o comando para rodar de novo; **rode de novo**
   (uma janela por execução).
4. Sucesso: o CLI mostra o JID pareado e `ravi channels status` passa a mostrar `whatsapp:luis: connected`.
5. Já pareado e quer refazer: `ravi whatsapp pair luis --relink` (pede confirmação, apaga o aparelho).
6. O QR nunca vai para log, NATS ou chat: não procure nem cole em lugar nenhum.
7. **O QR "pisca" e muda: não é erro.** A janela rotaciona (primeiro código ~60 s, depois trocas de ~20 s, janela total
   ~160 s) e o CLI já tolera a troca (folga de 5 s). Leia sempre o QR que está na tela agora.
8. **Celular que pede PASSKEY ao vincular não é suportado:** o sidecar devolve `pairing.failed` e a janela fecha. Se o
   celular pedir passkey, use `--phone` ou outro aparelho.
9. **Não escaneie um QR que você cancelou.** `Ctrl+C` fecha a janela do lado do Ravi, mas o sidecar pode manter o código
   vivo até o fim da janela, e esse QR ainda pode parear.
10. `pair` com uma janela já aberta devolve a janela como está (não abre outra). `expired` por timeout é só demora:
    rode de novo.

**Pedir ao agente, sem terminal (`ravi whatsapp link`):** o operador pede no próprio chat com o agente ("pareia a
`luis`, número tal") e o agente roda:

```bash
ravi whatsapp link luis --phone 5511999999999
```

- Só o operador: o remetente verificado do turno tem de ser o dono; contato, rotina, outro agente ou repasse
  (`sessions send`) é recusado com `LINK_NOT_OPERATOR` antes de qualquer coisa chegar ao runner.
- Só por código de telefone (`--phone` obrigatório, só dígitos): o QR continua só no terminal.
- O código de 8 caracteres chega num **aviso privado** para o operador no chat do turno (no Slack, mensagem efêmera
  que só ele vê). Nunca vai para a conversa, a resposta do agente, a sessão, log, audit ou NATS. Canal sem aviso privado
  recusa com `PRIVATE_NOTICE_UNAVAILABLE` e não abre nada.
- No celular da conta: WhatsApp > Aparelhos conectados > Conectar um aparelho > Conectar com número de telefone, e
  digitar o código. A janela é a mesma (~160 s, o código pode trocar: vale o último aviso).
- O desfecho volta à sessão que pediu como `[System] Inform`: `paired`, `expired`, `cancelled` ou `failed (reason: ...)`.
  Se o aviso privado não puder ser entregue, a janela é cancelada (`failed (reason: private_notice_failed)`).
- Um segundo `link` com a janela aberta entra na mesma janela (o código não sai duas vezes); janela aberta pelo
  terminal em QR é recusada com `PAIRING_WINDOW_BUSY`. Um agente nunca roda `ravi whatsapp pair`: o hook de Bash recusa
  em qualquer turno e aponta para o `link`.
- Recusas têm código e motivo: `PHONE_REQUIRED`, `INVALID_PHONE`, `CHANNEL_NOT_FOUND`, `ALREADY_PAIRED`,
  `CHANNEL_NOT_RUNNING` etc. Desde a mesma correção, o `pair` do terminal também imprime o motivo de toda falha (antes saía
  com exit 1 e nenhuma saída).

Conferir a saúde:

```bash
ravi channels status
```

Motivos que importam em `whatsapp:luis: <status> (<motivo>)`: `unpaired`, `pairing`, `device_locked`,
`credential_file_insecure`, `undecryptable_burst`, `send_limited` (ver a tabela da seção 8).

## 3. Quando reiniciar o runner

- **Precisa de `ravi channels restart`:** (a) **depois de `channels create`** (linha nova só sobe no runner depois do
  restart, seção 1); (b) **depois de ligar ou desligar o despachante de entrada** (o driver lê esse flag quando o runtime
  sobe, seção 5).
- **NÃO precisa:** depois de **parear**, **virar** ou **voltar**: o driver relê a linha a cada mensagem (#1158).
- Fora isso, o restart só é resposta a defeito (tabela, seção 8). Cada restart derruba o Slack por alguns segundos
  (seção 0).

## 4. Sombra: provar que o nativo vê o que o Omni vê

Em `shadow`, o Omni responde e o nativo só registra. Do **outro aparelho** (outro número), mande para o número pareado:

1. Uma DM de texto, 5 a 10 mensagens, com uma resposta esperada de cada.
2. Uma mensagem num **grupo** onde um participante só aparece por **LID** (celular novo, contato sem número salvo).
3. Uma **mídia** (imagem), uma **reação** e uma **edição** de mensagem. **NÃO mande "apagar para todos" (revogação), enquete
   nem mensagem de sistema durante a sombra**: o relatório pode listá-los como "só na referência" e dar NÃO PASSA falso.
   Teste esses eventos **depois da virada**, com a conta em `active` (seção 6).
4. O alvo do desenho para a **virada de produção** é pelo menos 50 mensagens e 1 grupo com participante LID; o mínimo
   do teste de hoje está em 4.1.

**Espere mais de 2 minutos depois da última mensagem antes de rodar o relatório:** uma mensagem vista por um lado só
fica "pendente" dentro da tolerância de 2 min e só depois conta como "só nativo" ou "só referência".

### 4.1 Veredito: `ravi channels shadow-report`

```bash
ravi channels shadow-report <conta> [--since <duração>] [--min-messages <n>] [--min-groups <n>] [--json]
```

`--since` aceita `2h`, `7d` (padrão: tudo o que está guardado, 7 dias). Padrões: **50** mensagens casadas e **1** grupo com
participante LID. Saída em texto: `verdict: PASSA` ou `verdict: NÃO PASSA` (no `--json` o valor é `NAO_PASSA`), as contagens
(casadas, idênticas, divergentes, só nativo, só referência, pendentes, histórico), os motivos e até 10 chaves de
cada lista. Motivos possíveis: `messages: <n> matched, <m> required`, `groups with a LID participant: <n>, <m> required`,
`divergence of chat or sender: <n>`, `seen only by the reference path: <n>`.

O que **reprova**: menos mensagens casadas que o mínimo, menos grupos com LID que o mínimo, **divergência de `chat`,
`sender` ou `isGroup`** (as únicas bloqueantes; `kind`, `mediaKind`, `textHash`, `quotedId` e `fromMe` aparecem como
divergentes, mas só avisam) e **qualquer mensagem vista só pela referência**. "Só nativo" aparece na lista e **não**
reprova. Mensagens de **histórico** (`history`) são contadas à parte e **nunca entram no veredito**.

**Para o teste de hoje (um número, não a virada de produção)** o alvo de 50 mensagens é da virada de verdade. O mínimo de
hoje é **10 mensagens casadas e zero divergência de chat/remetente**:

```bash
ravi channels shadow-report luis --min-messages 10 --min-groups 1     # se o Luís tem grupo com participante LID
ravi channels shadow-report luis --min-messages 10 --min-groups 0     # sem grupo com LID: diga isso na anotação
```

**Anote o que usou e por quê** (ex.: "sem grupo com LID disponível hoje"). **Nunca** use `--min-messages 0` nem baixe
`--min-groups` para 0 sem outra razão: PASSA com zero observação libera a virada **sem prova**. Continuam obrigatórios
0 divergência de chat/remetente e 0 "só na referência".

**O que grava:** o relatório grava o **ÚLTIMO** veredito da conta, com os limites que usou, e é esse que o
`ravi channels set luis mode active` lê. **O veredito gravado não expira:** depois de uma sessão longa, ou de uma
virada e volta, **rode `shadow-report` de novo antes de um novo `mode active`**. Rodar com limite menor **muda o
veredito**: não baixe sem anotar.

**`set mode active` RECUSA** sem veredito PASSA, e **criar já em `active`**
(`ravi channels create luis --provider whatsapp --mode active`) **conta como entrar em `active`** e também é recusado.
A trava vale no CLI e no daemon (`channels.ts` registra o lookup do veredito ao carregar). Textos da recusa, no código
do `dev` (`channel-mode.ts`):

- sem relatório: `Cannot move "luis" to active: there is no shadow report yet. Run `ravi channels shadow-report luis` until it passes, or force the switch.`
- com relatório reprovado: `Cannot move "luis" to active: the last shadow report did not pass. Run `ravi channels shadow-report luis` until it passes, or force the switch.`

Voltar para `shadow` e criar a linha em `shadow` nunca são recusados.

**NÃO PASSA** lista o que divergiu. Divergência de chat ou remetente **vai ao `main`** (é bug do dono por instante ou da
entrada nativa; nunca se contorna). Evento que só a referência vê (veja 4.2) tem tratamento próprio. O que dá para fazer
sozinho é mandar mais mensagens (DM, grupo com LID), esperar a tolerância e rodar de novo.

### 4.2 Saída de emergência: `--force --execute`

`--force` existe em `ravi channels set` e em `ravi channels create ... --mode active`.
**`--force` sozinho só pré-visualiza; só `--force --execute` aplica.** Sem `--execute` o comando sai com exit 3
("Dry-run: nothing was written. Re-run with --execute to perform the write."):

```bash
ravi channels set luis mode active --force             # só prévia, exit 3
ravi channels set luis mode active --force --execute   # aplica
```

**Registro:** o audit do CLI grava o input (inclui `--force` e `--execute`), o retorno traz `forced: true` e o log do
runtime emite "Channel mode forced without a passing shadow verdict".

**Quando é aceitável:** só se o `shadow-report` não passa por um motivo que **você entende e aceita**. Como o teste não
manda revogação, enquete nem mensagem de sistema durante a sombra (seção 4), **normalmente não deve haver "só na
referência"**. **O relatório não diz o tipo do evento**: cada entrada é só uma chave `conta:chat:id`, o texto mostra as
**10** primeiras, o `--json` guarda no máximo **50** (`SHADOW_LIST_CAP`) e o total aparece só como contagem. Se mesmo
assim houver "só na referência", a contagem é só um **filtro** (ela pode vetar o `--force`, mas sozinha não o autoriza):

1. Rode `ravi channels shadow-report <conta> --json` e leia `report.counts.onlyReference` (a contagem) e a lista
   `report.onlyReference` (até 50 chaves).
2. Conte quantos desses eventos especiais (apagar para todos, enquete, mensagem de sistema) você mandou **de propósito**
   durante a sombra, apesar do aviso.
3. Se a **contagem** for **maior** que o número de eventos especiais que você mandou, ou houver **mais chaves que a lista
   mostra**, **há mensagem de texto perdida de verdade: NÃO force; leve ao `main` com o `--json` inteiro.**
4. Mesmo com a contagem menor ou igual, **a contagem não prova o que cada chave é**: uma revogação enviada pode nem
   aparecer na lista enquanto uma mensagem de texto comum aparece, e a contagem seria 1. A chave (`conta:chat:id`) não traz
   o tipo do evento. **Só force se você tem evidência independente do evento para CADA chave listada** (você mesmo
   conferiu qual evento é cada chave por outro meio que não a contagem). **Sem essa evidência, NÃO force por conta
   própria: leve ao `main` com o `--json` inteiro** e é ele quem decide.

Se a evidência de cada chave fecha, `--force --execute` é aceitável e fica registrado como `forced: true`. **NUNCA** para tapar divergência de
chat ou de remetente (isso é bug do dono por instante: leve ao `main`).

### 4.3 Release sem o relatório

Se `ravi channels shadow-report --help` não existe, a release é anterior à sombra: **leve ao `main` antes de virar**. Sem
`shadow-report` **não há prova de que o nativo observou as mensagens**, e a virada não tem trava. Uma resposta do Omni e
`connected` no status **não provam** que o nativo gravou nada; **virar assim é aceitar esse risco conscientemente**.
O que dá para olhar: `ravi channels status` e `ravi channels logs --lines 200`, mas o driver só loga, em `warn`, quando a
gravação da sombra **falha** ("Shadow observation could not be recorded"); uma gravação com sucesso não deixa log.

### 4.4 Os dois desfechos do teste

**(A) Número com Omni ativo na mesma conta.** Sombra completa: o Omni responde, o nativo observa, o relatório casa as
mensagens e dá `PASSA` (limites de hoje, 4.1). Depois, virada normal (seção 6) e **volta normal** (seção 7: o Omni está
ativo e reassume).

**(B) Número SEM Omni ativo, ou você só quer provar o nativo sozinho.** A sombra **não tem referência**: o relatório não
casa nada e dá `NÃO PASSA`, esperado. Para ir a `active` use `ravi channels set <conta> mode active --force --execute`
**conscientemente** (fica `forced: true`, seção 4.2) e **declare que NÃO houve prova de sombra neste modo**. Em (B) **a
volta para o Omni não existe** (não há Omni ativo): voltar é só `ravi channels set <conta> mode shadow`, e **o número
fica sem resposta até religar o Omni**. Em (B) o despachante da seção 5 e a rota da seção 0.6 são ainda mais necessários,
porque nada mais responde por essa conta.

## 5. Antes de virar: ligar o despachante de entrada

**Esta etapa vem ANTES de `mode active`.** Com a conta em `active` e **nenhum** despachante ligado (nem
`legacyOmniBridge` nem `neutralDispatch`), o consumer do Omni descarta a conta e o driver nativo segura a mensagem
(`retry`, "dispatch_unavailable"): **ninguém responde**. Em `shadow` o despachante não atrapalha: pode ficar ligado.

### 5.1 Ponte legada: texto nativo, resposta pelo caminho de hoje

Para o nativo receber de verdade e o cérebro (rota, política, sessão, agente) continuar o do Omni. Liga **por linha**:

```bash
ravi channels set luis defaults '{"legacyOmniBridge":true}'
ravi channels restart
ravi channels show luis --json    # defaults.legacyOmniBridge: true
ravi channels status              # whatsapp:luis: connected
```

Limites de projeto (de `legacy-omni-bridge.ts`):

- **Só texto e só DM.** Mídia responde `retry("bridge_media_unsupported")`: fica retida, não se perde nem é confirmada.
- A conta precisa estar mapeada a uma instância Omni (`instanceToAccount`, seção 0.4). Conta sem mapa responde
  `retry("bridge_account_unmapped")`: nada some, mas nada responde. Corrija o mapa e a retida sai sozinha.
- O evento da ponte leva `metadata.nativeBridge=true` e é o único que o consumer do Omni deixa passar de uma conta
  nativa `active` (#1153).
- Cada mensagem grava duas vezes no ledger (nativo e consumer); é esperado.
- O driver lê esse flag da linha **como estava quando o runtime subiu**: por isso o `ravi channels restart` depois de
  ligar ou desligar.

### 5.2 Despachante próprio do driver (#1157, em `dev`): caminho principal

> **Release sem `neutralDispatch`: use SÓ a 5.1.** `defaults` substitui o objeto inteiro: **nunca rode a 5.2 depois da 5.1
> sem repetir `legacyOmniBridge` no JSON** (`{"neutralDispatch":true,"legacyOmniBridge":true}`, com o despachante próprio
> ganhando onde existe).

A #1157 dá ao driver o despachante próprio. É o **caminho principal** da entrada quando a release o traz (o flag
existe em `neutral-dispatcher.ts`; se a release for anterior, ele é ignorado e vale a ponte da 5.1). O flag é
`channels.defaults.neutralDispatch` (o valor tem de ser o booleano `true`; `"true"` ou `1` não ligam):

```bash
ravi channels set luis defaults '{"neutralDispatch":true,"legacyOmniBridge":true}'
ravi channels restart
ravi channels show luis --json    # defaults.neutralDispatch: true e defaults.legacyOmniBridge: true
ravi channels status
```

**Ligue os dois no mesmo JSON, e nunca rode esta 5.2 depois da 5.1 sem repetir `legacyOmniBridge` no JSON.** `defaults` é um objeto só e o `set` o substitui inteiro: numa release **sem** a #1157 o
driver ignora `neutralDispatch`, e se o JSON não trouxer `legacyOmniBridge` a ponte da 5.1 some e **nenhum despachante
fica ligado** (ninguém responde). Com os dois, a ponte vale onde o `neutralDispatch` não existe. Se a release for
anterior à #1157, **use só a 5.1**. Se a ponte e o despachante próprio estiverem ligados, o despachante próprio ganha
(`selectDispatcher` no `driver.ts`); a ponte fica como plano B. Limite: só mensagem **direta de texto**; grupo, mídia, edição e reação não são servidos ali (ficam `retry`,
não somem).

### 5.3 Desligar e `defaults` é um objeto só

`ravi channels set luis defaults '<json>'` **substitui o objeto inteiro**. Para desligar só um flag, **reescreva o JSON
completo com o que deve ficar** (por exemplo, para desligar a ponte e manter o despachante próprio:
`ravi channels set luis defaults '{"neutralDispatch":true}'`), rode `ravi channels restart` e **confira com
`ravi channels show luis --json`**. `ravi channels set luis defaults -` **apaga tudo** (inclusive `neutralDispatch` e
qualquer outra chave): só use se quer a linha sem nenhum default.

## 6. A virada

> **Não vire a conta `main` (o número do bot em produção) para `active` neste teste** (seção 0.8): ela atende clientes em
> grupos, e o nativo em `active` não serve grupo.

**Pré-condição: a seção 5 feita e conferida** (despachante ligado, `restart` dado, `show` mostrando o flag e
`status` com a conta `connected`). Sem isso, não vire: ninguém responde.

```bash
ravi channels set luis mode active
ravi channels show luis --json    # mode: active, e modeSince (epoch ms) acabou de ser gravado
```

**Depois do `set`, ESPERE ~30 s antes de mandar as mensagens de teste.** O driver lê a linha ao vivo, mas o consumer do
Omni lê o `modeSince` do config em memória, atualizado por um evento NATS (`ravi.config.changed`, emitido sem tratar
falha) ou por um timer de 30 s. Na janela entre o `set` e esse refresh, uma mensagem pode ter **dois donos** (na virada)
ou **nenhum** (na volta). Normalmente são milissegundos; se o evento falhar, até 30 s.

O que esperar (#1158):

- A partir do carimbo, **toda mensagem enviada naquele instante ou depois** é do nativo; as enviadas antes (chegada
  atrasada, reentrega, sincronização de histórico) continuam do Omni. Cada mensagem tem um dono só. **Sem restart.**
- Passados os ~30 s, mande 5 mensagens de texto do outro aparelho e confira **uma resposta por mensagem**, nem zero nem duas.
- **Depois da virada** (e só depois), teste os eventos que ficaram fora da sombra: **apagar para todos**, **enquete** e
  mensagem de sistema. O despachante próprio só serve DM de texto: o que ele não serve fica retido (`retry`), não some.
- O texto entra pelo despachante que você ligou na seção 5 (ponte legada, ou o despachante próprio com a #1157).
- Saída: depois da virada, tudo da conta sai pelo nativo (mesmo número pareado). Mídia de saída ainda não tem caminho
  no core (#1138, ainda aberta): só texto nesta etapa.

## 7. A volta

```bash
ravi channels set luis mode shadow
ravi channels show luis --json    # mode: shadow, modeSince novo
```

- **Espere ~30 s** depois do `set` antes de testar (mesma janela da seção 6: na volta, uma mensagem dessa janela pode
  ficar sem dono).
- Mensagens enviadas **a partir desse instante** voltam ao Omni, sem restart. Uma que o nativo já tinha aceitado antes
  não é aceita duas vezes (reentrega depois da volta não duplica).
- Confirme, depois da espera, mandando 3 mensagens do outro aparelho: uma resposta cada, pelo caminho do Omni.
- A ponte (ou o despachante próprio) **pode ficar ligada**: em `shadow` não atrapalha.
- **No desfecho (B) (seção 4.4) não há Omni ativo para reassumir:** a volta deixa o número **sem resposta** até o Omni ser religado.
- Para desligar a conta do nativo de vez: `ravi channels set luis enabled false`.

## 8. Se X então Y

| Sintoma | O que fazer |
| --- | --- |
| QR não aparece | `ravi channels status`: runner de pé? `whatsapp:luis` em `unpaired`? Se o runner caiu: `ravi channels restart`, espere 15 s, `ravi whatsapp pair luis` de novo. `RUNNER_UNAVAILABLE` é o runner fora. |
| QR expirou ou "expirou, rode de novo" | Rode `ravi whatsapp pair luis` de novo; uma janela por execução. |
| `ALREADY_PAIRED` | Já está pareado; use `--relink` só se quer apagar o aparelho e refazer. |
| `device_locked` no status | Dois processos no mesmo `device.db` (outro runner, ou um teste do sidecar vivo). `ravi channels status`, pare o outro, `ravi channels restart`. |
| `credential_file_insecure` | Permissão do `device.db` ou do diretório da conta aberta demais; corrija com `chmod 600`/`700` e `ravi channels restart`. |
| `undecryptable_burst` | Rajada de mensagens não decifráveis: anote o horário e leve ao `main`; não reparear. |
| `send_limited` | O envio está contido; espere e não reenvie na mão. |
| Mandei e não veio resposta com o nativo `active` | Em ordem: (a) `ravi channels status` mostra a conta `connected` e `ravi channels show luis --json` mostra `mode: active`; (b) o despachante está ligado: `defaults.neutralDispatch` (ou `legacyOmniBridge`) no `show` e o `ravi channels restart` feito depois de ligar (seção 5); (c) existe rota e política para esse remetente: `ravi instances show luis`, `ravi routes list luis`, `ravi routes explain luis <número> --channel whatsapp` (seção 0.6); (d) `ravi contacts pending -a luis`: o remetente aparece como pendente? então é rota/política, não o canal; (e) `ravi channels logs --lines 200` com o motivo do `retry` (`dispatch_unavailable`, `bridge_account_unmapped`, `bridge_media_unsupported`). |
| Sem resposta (virada ou ponte) | Primeiro: **a conta está `active` sem despachante ligado?** (`defaults` sem `legacyOmniBridge` nem `neutralDispatch`): é a causa mais provável; ligue (seção 5) e dê `ravi channels restart`. Depois: `ravi channels show luis --json`: `mode` e `defaults`; `ravi instances list`: a conta está mapeada?; `ravi channels logs --lines 200` procurando `bridge_account_unmapped` ou `bridge_media_unsupported`. Se for mídia, é limite conhecido. |
| Resposta dupla | Primeiro veja a hora: se a mensagem foi enviada nos ~30 s depois do `set`, é a janela de visão do consumer do Omni (seção 6) e é esperada. Fora dela: volte com `ravi channels set luis mode shadow`, anote o horário de envio, o `modeSince` do `show` e leve ao `main`; não mexa na conta de novo. |
| Conta saiu do Omni sem você virar | A linha nasceu `active` (sem `--mode shadow`). `ravi channels set luis mode shadow`. |
| Número pareado e nada responde | Veja o `mode` no `show`: em `shadow` só o Omni responde (e, com a #1156, é o padrão do `create`). Sombra provada: `ravi channels set luis mode active`. Em `active` com a ponte desligada, o nativo não tem despachante: ligue o despachante (seção 5), rode `ravi channels restart` e confira `show` e `status`. |
| Qualquer coisa estranha com o runner | `ravi channels logs --lines 200`, depois `ravi channels restart` e `ravi channels status`. |
| Comando de pareamento ou de relatório não existe | A release instalada não traz o pareamento (#1154) ou o relatório (#1160): pare essa etapa, siga as outras. |
| `set mode active` recusa ("there is no shadow report yet" / "did not pass") | Rode `ravi channels shadow-report luis` (limites do teste de hoje na seção 4.1). Se não PASSA por chat ou remetente, leve a lista ao `main`. `--force --execute` só nos casos da seção 4.2. |
| `shadow-hmac.key` vazio (0 bytes), por queda entre criar e gravar | Todo registro nativo em `shadow` vira `retry` (log `warn`: "Shadow observation could not be recorded"; erro "shadow HMAC key file is truncated") e o relatório não enche. Conserto: apagar `<estado>/channels/shadow-hmac.key` (padrão `~/.ravi/channels/shadow-hmac.key`; `$RAVI_STATE_DIR/channels/` se a variável existir) e rodar `ravi channels restart`: a chave é recriada (0600, 32 bytes). O que estava gravado com a chave antiga some do relatório, o que é aceitável no teste. |
| `shadow-report` dá NÃO PASSA só por "seen only by the reference path" | **Não force por leitura de chave.** Siga a regra por número da seção 4.2: só se a contagem for menor ou igual aos eventos especiais (apagar para todos, enquete, sistema) que você mandou de propósito e cada chave da lista `--json` bater com um deles. Se a contagem for maior, ou passar da lista, é mensagem de texto perdida: leve ao `main` com o `--json` inteiro. |
| `shadow-report` NÃO PASSA por poucas mensagens ou "pendentes" | Mande mais mensagens, **espere mais de 2 min** (tolerância) e rode de novo. Não baixe o mínimo de hoje (10 mensagens). |
| Rodei o relatório faz tempo e vou virar de novo | O veredito gravado **não expira**: rode `shadow-report` de novo antes de um novo `mode active`. |
| `CHANNEL_NOT_RUNNING` no `pair` | A linha foi criada depois da partida do runner. `ravi channels restart`, confira `whatsapp:luis` no `ravi channels status` (espere `unpaired`) e rode o `pair` de novo. |
| A primeira DM não respondeu e o remetente aparece em `pending` | O id da rota não bate com o que o WhatsApp manda (12 x 13 dígitos, ou `lid:`). `ravi contacts pending -a luis`, crie a rota com o id **EXATO** dali e mande uma mensagem **NOVA** (a pendente não volta). |

## 9. Cuidado: alvo de saída sem `accountId` (N2 da A1)

O risco precisa de **UMA conta nativa `active` e UMA OUTRA conta WhatsApp servida pelo Omni** (não é preciso uma segunda
conta `active`). Nessa combinação, uma resposta **sem `accountId`** no alvo de saída sai pela fila nativa mesmo sendo da
conta do Omni: em `nativeOwnsAccount`, o ramo sem conta devolve verdadeiro se **qualquer** linha WhatsApp `enabled` e
`active` existe, sem olhar de quem é a mensagem. Com uma conta só (a do teste), não aparece.

**A conta `main` do bot segue no Omni durante o teste** e não dá para evitá-la; o risco só existe para respostas **sem
`accountId`**. **Mantenha `luis` em `active` só o tempo do teste e volte para `shadow` ao terminar.** Se um cliente da
`main` ficar sem resposta nesse intervalo, **volte já** (`ravi channels set luis mode shadow`) e leve ao `main`.

## 10. Limites conhecidos desta noite

Não são defeitos a reportar; é o que ainda não existe:

- **Despachante de entrada obrigatório para virar** (seção 5): sem ele ninguém responde.
- **Ponte legada: só texto e só DM.** Mídia fica retida (`bridge_media_unsupported`), não some.
- **Despachante próprio (#1157):** só DM de texto; grupo, mídia, edição e reação ficam retidos (`retry`), não somem.
- **Mídia de SAÍDA ainda sem caminho no core** (#1138, ainda aberta): só texto sai.
- **Passkey no celular não é suportado** no pareamento (use `--phone` ou outro aparelho).
- **`pair` cancelado com `Ctrl+C`** pode deixar o código vivo no sidecar até o fim da janela: não escaneie o QR cancelado.
- **Mensagem no MESMO segundo da virada fica com o Omni:** o carimbo de tempo do WhatsApp tem precisão de segundos, e o
  `modeSince` é em milissegundos, então uma mensagem enviada no segundo da virada tem carimbo anterior a ele.
- **Linha de canal apagada e recriada recomeça em `shadow`** e com `modeSince` novo (não herda o modo nem o carimbo).
- **Janela de ~30 s** depois de `set mode` (seção 6).

## 11. Só o número real prova

O que o transporte falso e os testes não provam, e o que olhar:

- Pareamento por QR e **reconexão sem parear de novo** depois de `ravi channels restart`.
- Que o carimbo de tempo da mensagem do sidecar (ms) e o `platformTimestamp` do Omni concordam o bastante na fronteira
  da virada; mensagem enviada no mesmo segundo da virada fica com o Omni (seção 10), e **sempre de um lado só**.
- Que o aparelho real **não entrega** uma mensagem com carimbo posterior ao do envio, e que a **sincronização de
  histórico** vem marcada e ordenada como o teste supõe (mensagem antiga reentregue depois da virada fica do Omni).
- **LID e telefone** no remetente de grupo, e resposta decifrável por todos os participantes.
- Que o whatsmeow só confirma a entrega depois do `accepted` do host (nada confirmado e perdido).
- Mensagem **não decifrável** chegando como evento.
- RAM do sidecar por número.
- **Sem resposta dupla e sem perda** na virada e na volta, medido em mensagens reais, não nas do teste.

Anote por mensagem de teste: horário de envio, `modeSince` do `show`, quem respondeu. É o que fecha cada item acima.
- **`routePhone` e remetente iguais nos dois lados** (nativo e Omni) em **DM com LID** e em **grupo com participante LID**:
  é o que o relatório compara em `chat` e `sender`, e só o número real mostra se batem.
- **Histórico e eco:** se o Omni marca histórico (`history-sync`) e eco (`fromMe`) do mesmo jeito que o sidecar. Histórico
  fica fora do veredito; `fromMe` divergente só avisa.
- **Revogação, edição e enquete no relatório:** como cada uma aparece (casada, "só referência" ou ausente) e se a
  revogação dá o NÃO PASSA falso da seção 4.2.
- **O caminho inteiro da primeira resposta nativa:** os testes usam backend dublê (provam forma, idempotência e retenção);
  só o número real prova backend, sessão, resposta, `CHANNEL_OUTBOUND`, `deliverText` e sidecar. Na primeira resposta
  nativa, confira em `ravi channels logs --lines 200` que a entrega saiu pelo **`whatsapp` (nativo)** e não pelo Omni.
