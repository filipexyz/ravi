# Release do Ravi pelo CI (opção A endurecida) · runbook do operador

**Em uma frase:** o Luís dispara o workflow "Release (signed)" a partir de `main` informando versão, commit e canal; o GitHub Actions constrói o commit sem segredo, atesta, espera UM clique de aprovação, assina o catálogo com código que vem só de `main` (todo sob CODEOWNERS) e com a chave que só existe no ambiente `release-signing`, publica como pre-release, baixa como um cliente para conferir e, no canal estável, só então promove.

Workflow: `.github/workflows/release-signed.yml`. É o ÚNICO que cria release ou tag `v3.*` (teste `src/ci/release-signed-workflow.test.ts`, "exactly one workflow can create a release or a v3 tag"). `release.yml`, `version.yml` e `release-github.yml` foram removidos; o CLI não sai mais pelo npm (SDK e voz continuam em `sdk-release.yml` e `voice-release.yml`).

## 0. Antes do primeiro release: ordem da integração
Integre primeiro a #1516 em dev. Confirme a retirada dos dois publicadores antigos e esvazie a fila anterior, sem reruns antigos. Promova uma branch de promoção fixada no SHA aprovado de dev para a base main por PR e merge commit. Confira a base, o head, o QG da promoção, o segundo pai e a árvore resultante contra o SHA fixado. Comprove os dois novos YAMLs nas duas branches, CODEOWNERS na base e ausência de novas tags e releases. Configure e releia o §7 antes de instalar a chave.
- Hoje toda PR sai com o token do Luís (autor `filipexyz`); o trailer do bot não muda o autor; a revisão obrigatória de owner só entra quando existir uma identidade distinta que abra e empurre as PRs (App ou conta de publicação) e ficar comprovada numa PR. Até lá vale a variante LITE da seção 7.
- O primeiro digest do assinador (seção 2) se confere contra a árvore aprovada de `main` JÁ com a âncora, porque não há run anterior. Repita na transição para produção (seção 13, etapa 10).

## 1. Como disparar
1. Commit (SHA completo, 40 hex): para `stable` (cliente: `ravi update --stable`, canal interno `latest`) tem de estar em `main`; para `next` (`ravi update --next`), em `dev`. O job `plan` confere pela API; commit fora da branch do canal é recusado, e erro de API depois de 3 tentativas para o run (nunca vira "sim").
2. Versão `3.<aammdd>.<n>` sem `v`. A tag `v<versão>` é criada pela própria publicação, apontando para o commit; não crie tag à mão.
   - **Número livre**: antes do dispatch, leia, com visibilidade de rascunhos, `gh api --paginate 'repos/filipexyz/ravi/tags?per_page=100' --jq '.[].name'` e `gh api --paginate 'repos/filipexyz/ravi/releases?per_page=100' --jq '.[] | [.tag_name,.draft,.prerelease,.id] | @tsv'`. Para o dia `aammdd` da publicação, use 1 + o MÁXIMO NUMÉRICO dos sufixos da união `v3.aammdd.N`: os dois canais, rascunhos, pre-releases, tags sem release e números já imutabilizados conhecidos (o `version.yml` antigo deixou `v3.261221.6`, `v3.261221.7` e `v3.261222.1` sem release). Máximo vazio vale zero; sem zero inicial; até oito dígitos. Revalide antes do clique: a leitura não reserva nada. O canal não cria um espaço de tags separado.
   - A faixa `3.000000.x` é reservada ao ensaio (seção 13): hoje `.1` e `.2` em `next` e `.3` em `stable`. Um novo ensaio usa três números livres novos dessa faixa, inclusive depois da limpeza (tags imutáveis não voltam).
3. Dispare SEMPRE com a ref `main`: `gh workflow run release-signed.yml --repo filipexyz/ravi --ref main -f version="$VERSAO_LIVRE" -f commit="$SHA_ALVO" -f channel=next` (ou pelo botão, com "Use workflow from" = `main`). Outra ref é recusada no primeiro passo do `plan` e pelo ambiente.
4. O arquivo do workflow precisa existir também na branch padrão do repositório (`dev`): sem ele não há botão nem agendamento. O que roda é sempre a versão de `main` (a ref do dispatch).
5. Sequência: `plan` → `build` (4 plataformas, sem segredo, artefatos guardados 30 dias) → `attest` (exatamente os 10 nomes esperados, procedência) → **`sign` espera aprovação** → `verify` → `promote` (só stable) → `alert` (em qualquer falha).

## 2. O que o Luís confere antes do clique
1. Resumo do job `plan`: commit a lançar, ref e SHA do dispatch (`refs/heads/main`), **digest de todo o `SIGNER_CHECKOUT`** e **último commit que tocou esses caminhos**. Compare com o resumo do `plan` do run APROVADO do release anterior (o resumo de um run não é editável; o corpo do release pode ser). Os runs se chamam "Release <versão> (<canal>)": `gh run list --workflow release-signed.yml --repo filipexyz/ravi --json databaseId,displayTitle,conclusion` e abra o da versão anterior cujo job `sign` terminou verde (uma tentativa recusada não é a base). O controle real é o digest. O "último commit" é só uma conveniência: escolhido pela data do committer, que quem cria o commit pode forjar, e dois commits no mesmo segundo podem desempatar mal. Se o digest mudou, **não aprove sem ler você mesmo a mudança**: numa máquina sua, `git diff <SHA do dispatch do run aprovado anterior> <SHA do dispatch deste run> -- release/signer release/trust-anchor.json src/distribution/artifact.ts src/distribution/anchor-fingerprint.ts src/distribution/releases.ts src/fs/safe-realpath.ts src/utils/account-home.ts`. Na variante LITE (seção 7) nenhuma regra do GitHub exige revisão dessa mudança antes do merge: esta leitura é a revisão.
2. Resumo do job `attest`: versão, canal, commit e a tabela dos 10 arquivos com sha256. Os nomes vêm do plano (versão, canal, plataformas), nunca do build; arquivo faltando ou sobrando já falhou o job.
3. Banner "Review deployments" → `release-signing` → **Approve and deploy**, **na interface web, logado com a conta de aprovação** (seção 7). Nunca aprove por API nem a partir de uma sessão que um agente usa. Sem aprovação nada é assinado nem publicado.
4. Aprove em até 7 dias depois do build. A retenção dos artefatos é de 30 dias, contada do upload de cada plataforma; depois disso, dispare de novo.

## 3. O job `sign`, passo a passo
O job tem `contents: write`. O `GH_TOKEN` é passado explicitamente só aos passos marcados abaixo; o checkout usa o token do próprio job para buscar o código e não o deixa gravado (`persist-credentials: false`).
1. **Bun fixado**: depois do `download-artifact` e da arrumação dos dados do build, e antes do Prepare e do Sign, baixa `bun-v1.3.11/bun-linux-x64-baseline.zip` e confere o sha256 fixado no YAML (valor do `SHASUMS256.txt` oficial, conferido em 22/12/2026). Nenhum job confiável usa `setup-bun` nem cache (testes "never restores a cached Bun" e "the pinned Bun is fetched after the build data is in place").
2. **Prepare** (token, sem chave; SÓ LEITURA no GitHub): recusa versão já publicada ("re-run only the 'verify' job", o job `verify`, que roda `release/signer/verify-published.ts`) e rascunho de OUTRA versão; confere a atestação dos 10 arquivos (`gh attestation verify`: workflow assinante, ref `main`, SHA do dispatch, sem runner self-hosted); escolhe o antecessor (seção 6); grava em `GITHUB_OUTPUT` tag, versão, commit, a **geração esperada** e o sha256 atestado das duas ferramentas antes de qualquer escrita remota deste run.
3. **Sign** (chave, sem token): o código não faz chamada de rede nem cria processo, mas **o passo tem rede** (o runner não isola). A chave sai do ambiente do processo na inicialização de `sign-release.ts`, **depois** da avaliação dos imports e da leitura do argumento `--lab`; esses imports vêm só do checkout de `main`, todo coberto por CODEOWNERS (teste "signer import closure"). Confere que a chave é a da âncora `release/trust-anchor.json`, confere os pacotes contra o relatório de procedência, gera o catálogo com geração = antecessor + 1 e validade de 90 dias, autentica como o cliente e recusa o arquivo acima de 90% do limite do cliente (262.144 bytes).
4. **Compare-and-swap** (token): relê o antecessor e para se ele mudou desde o Prepare.
5. **Rascunho órfão** (token): só agora, depois das validações de tamanho, apaga um rascunho DESTA versão deixado por um run anterior. Uma recusa no Sign, portanto, não teve efeito remoto.
6. **Publish** (token): marca "publicação tentada" e publica pelo ID que a criação devolveu: cria rascunho pre-release (nunca latest), envia os 15 ativos, confere nomes e tamanhos sempre, e o digest de cada ativo quando o GitHub o informa (a presença do campo `digest` é V4), publica e confere que a tag aponta para o commit. Nunca completa um rascunho que não criou: rascunho ou release desta tag antes da criação = aborta.

## 4. Duas fases e alerta
1. Fase 1: pre-release com 8 arquivos de pacote, 4 catálogos, `ravi-trust-anchor.json`, `ravi-bootstrap.js` e `ravi-stage-from-dir.js`.
2. `verify` roda sempre que a publicação foi tentada, **inclusive se o `sign` falhou depois disso**. Sem credencial (`contents: read`), baixa por HTTPS com o transporte do cliente, autentica pela âncora, confere a geração esperada e que a cabeça do canal (seleção sem versão) é exatamente a versão e o commit lançados, e prepara o pacote como o cliente. Também baixa `ravi-bootstrap.js`, `ravi-stage-from-dir.js` e `ravi-trust-anchor.json` e compara o sha256 de cada um com o atestado (ferramentas) e com a âncora de `main` (teste "verify downloads the two tools and the anchor").
3. `promote` (só stable) roda só com `sign` verde E `verify` verde. Antes de editar, confere que a ref da tag (`git/ref/tags/<tag>`) aponta para o commit lançado (senão recusa, sem editar), relê as releases estáveis publicadas e **recusa** se existir uma de geração maior ("a newer stable release already exists"). Depois da edição confirma por `GET /releases/latest` (mesma tag, não rascunho, não pre-release). Estados: `confirmed`, `not-promoted`, `refused`, `unknown`.
4. `alert` roda em qualquer falha ou cancelamento, de qualquer job (inclusive `sign`), sem segredo, sem token e sem checkout. Ele escreve o que foi OBSERVADO (resultado do sign, se a publicação foi tentada, estado do publicador, verify, estado da promoção, geração esperada) e os comandos de recuperação manual.
5. **Rebaixar a pre-release NÃO revoga nada.** Cliente que já recebeu o catálogo continua aceitando-o até a validade, e o catálogo seguinte mantém a versão na lista. A correção é sempre um release novo com geração maior.

## 5. Publicação incerta
O publicador decide pelo estado remoto quando uma resposta se perde (rede, timeout, 5xx) e sai com:
- `published` (0): publicado como pre-release com os 15 ativos e a tag no commit.
- `draft-preserved` (1): o rascunho ficou intacto e não publicado. Repita o run inteiro (nova aprovação); o rascunho órfão é apagado depois da assinatura.
- `nothing-created` (1): nenhum release observado na releitura depois da recusa da criação. Repita.
- `refused` (1): já havia rascunho ou release desta tag antes da criação, ou a tag já existe como tag leve apontando para OUTRO SHA, ou é uma tag anotada (a ref aponta para o objeto tag, não para o commit). Investigue quem criou; nunca é completado e a tag nunca é movida.
- `unknown` (3): não foi possível ler o estado, ou ele não fecha (por exemplo, a tag aponta para outro commit). Confira à mão; com a tag em outro lugar, **pare e investigue: nunca promova**.

Conferir à mão (de um clone de `main`, numa máquina sua):
1. `gh release view v<versão> --repo filipexyz/ravi --json isDraft,isPrerelease,tagName,assets` e `gh api repos/filipexyz/ravi/git/ref/tags/v<versão> --jq .object.sha` (tem de ser o commit lançado; se não for, pare aqui).
2. Se está publicado e a tag está no commit: `RELEASE_CHANNEL=<latest|next> RELEASE_VERSION=<versão> RELEASE_COMMIT=<commit> EXPECTED_EPOCH=<geração esperada: resumo do alert ou a linha `expected-epoch <n>` do log do Prepare> BOOTSTRAP_SHA256=<hash> STAGE_SHA256=<hash> bun --no-install --no-env-file --config=/dev/null release/signer/verify-published.ts --anchor release/trust-anchor.json`
   Os dois hashes (`tool-sha256 ravi-bootstrap.js <hash>` e `tool-sha256 ravi-stage-from-dir.js <hash>`): Use as linhas `tool-sha256` do Prepare que chegou à publicação. Como alternativa, use a tabela attest vinculada aos artefatos efetivamente publicados. Em rerun parcial ela pode vir de tentativa anterior. Confira o plano e os identificadores. Se não puder vincular a fonte à publicação, interrompa a promoção.
   Procedimento por tentativa (um mesmo run pode ter várias tentativas com o mesmo plano e bytes diferentes): registre o ID do release, o ID do run, a tentativa que chegou à publicação, o SHA do dispatch, o SHA lançado, a época, os IDs dos artefatos e os hashes das duas ferramentas.
   - `gh run list --repo filipexyz/ravi --workflow release-signed.yml --limit 100 --json databaseId,displayTitle,attempt,headSha,conclusion`
   - `gh run view "$ID" --repo filipexyz/ravi --attempt "$N" --json attempt,jobs,url` para cada tentativa, e `gh run view "$ID" --repo filipexyz/ravi --attempt "$N" --log > attempt-$N.log`.
   - Selecione a tentativa pelo ID do release efetivamente publicado (`gh api repos/filipexyz/ravi/releases/tags/v<versão> --jq '[.id,.draft]'`, com `draft` = false) e pela evidência dos artefatos associados (os hashes dos ativos publicados batem com os do `attest` e com as linhas `tool-sha256` dessa tentativa). Exclua as tentativas comprovadamente sem publicação (Publish não rodou, ou o publicador terminou em `refused` ou `nothing-created`); `draft-preserved` e `unknown` NÃO bastam para dizer que uma tentativa publicou. Se a identidade da tentativa não puder ser estabelecida, interrompa a promoção. Duas tentativas com o mesmo plano e hashes diferentes NÃO são divergência: use só a que publicou.
3. Verde e stable: `GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=filipexyz/ravi RELEASE_VERSION=<versão> RELEASE_COMMIT=<commit> EXPECTED_EPOCH=<geração> bun --no-install --no-env-file --config=/dev/null release/signer/promote.ts`. Mesmas guardas da promoção automática: recusa sem editar se a ref da tag não for o commit (teste "the publisher's UNKNOWN case (tag elsewhere) is never promoted") ou se houver estável mais novo; confirma por `/releases/latest`.
4. Vermelho: pare as instalações e publique um release corretivo com geração maior.
5. **Nunca apague uma tag publicada**: com releases imutáveis ela não volta a ser usável.
6. Runner perdido no meio do `sign`: as saídas do job podem não existir, `verify` não roda e o `alert` mostra "não informado". Isso não prova que nada foi escrito: faça o passo 1 mesmo assim. Com `draft-preserved`, confira o rascunho e dispare a MESMA versão de novo.

## 6. Antecessor
Regras testadas em `src/distribution/release-sign.test.ts`:
- Antecessor = release publicado `v3.*` com o conjunto COMPLETO de catálogos (4 plataformas, um canal) e a MAIOR geração autenticada pela âncora. Uma pre-release (não promovida ou rebaixada) conta.
- Rascunhos e releases legados sem catálogo são ignorados.
- Sem nenhum antecessor, a geração é o piso da âncora (`epoch` de `release/trust-anchor.json`).
- O pipeline para, sem assinar, em:
  - conjunto de catálogos incompleto ou misto;
  - plataformas em gerações diferentes;
  - duas releases com a mesma maior geração;
  - erro de rede ou ativo ausente.
- Catálogo que não autentica pela âncora: o pipeline para com a mensagem "o release vX (...) não autentica com a âncora atual".
  - Se esse release não saiu deste workflow (confira o run que o criou), é **forjado** por alguém com escrita: apague esse release e dispare de novo.
  - Se foi assinado por outra chave, é a situação da seção 9.

## 7. Configuração do repositório (uma vez; o Luís é o único mantenedor)
- **Ambiente** `release-signing` (Settings → Environments):
  - Revisor obrigatório: a **conta de aprovação** `<conta de aprovação>`, distinta da conta cujo token os agentes usam. Só login interativo, chave de hardware, nenhum token dela em máquina de agente.
  - "Prevent self-review" **LIGADO**: a conta de aprovação nunca dispara releases.
  - O token que os agentes usam NÃO pode ser admin do repositório (PAT fine-grained ou App sem Administration; nunca o token clássico do dono, que é admin): admin edita revisores e autoaprovação do ambiente (`PUT repos/filipexyz/ravi/environments/release-signing`), e a conta de aprovação distinta sozinha não segura.
  - Quem aplica esta seção e mexe em ambiente, ruleset e imutabilidade é o dono, com a credencial DELE, fora das máquinas de agentes.
  - **Precondição dura:** nenhuma chave (de teste ou de produção) é instalada no ambiente antes de as etapas 3(e) e 4b do ensaio (seção 13) passarem.
  - "Allow administrators to bypass" DESLIGADO.
  - Deployment branches and tags: Selected branches → só `main`, sem tags.
- **Segredo** `RELEASE_SIGNING_KEY`: só no ambiente; nunca no repositório nem na organização.
- **CODEOWNERS** (`.github/CODEOWNERS`, lista fechada, conferida pelo teste "signer import closure"), todos de `@filipexyz`:
  - `/.github/workflows/`
  - `/.github/CODEOWNERS`
  - `/release/`
  - `/scripts/release/`
  - `/src/distribution/`
  - `/src/fs/safe-realpath.ts`
  - `/src/utils/account-home.ts`
  - `/bunfig.toml`
  - Arquivo novo importado pelo assinador entra no `SIGNER_CHECKOUT` e no CODEOWNERS; senão o teste falha.
- **Ruleset de `main` (variante LITE da v1):** PR obrigatória (0 aprovações), Quality Gate obrigatório, conversas resolvidas, só merge commit, sem force-push, sem exclusão, **sem bypass** (nem para a conta do Luís). **Sem** revisão de code owner e **sem** aprovação do último push: hoje toda PR sai com o token do Luís, único colaborador e admin, o GitHub não deixa o autor aprovar a própria PR, e essas regras travariam todo merge em `main`.
- O CODEOWNERS continua no repositório e o teste "signer import closure" continua exigindo o fecho sob ele, mas na LITE ele só pede revisão; não bloqueia o merge.
- Variante STRICT (code owner, descarte de aprovação antiga, aprovação do último push): só quando existir uma identidade distinta que abra e empurre as PRs (App `ravi-in-git` ou conta de máquina) e o Luís aprove pela web. Mesmo então, o token admin pode editar o ruleset; a proteção real contra esse token é a conta de aprovação do ambiente.
- **Ruleset de tags `v*`**: atualização e exclusão bloqueadas, sem bypass. A criação acontece pela publicação, com o token do workflow. Se restringir a criação, inclua a exceção necessária e confirme no roteiro (etapa 5) que a publicação cria a tag.
- **Releases imutáveis** ligado (Settings → General).
- **Cache do Actions**: os jobs confiáveis não usam cache. Antes do primeiro release, confira em Settings → Actions → Caches que não há entrada de bun no escopo de `dev` (higiene; o `ci.yml` de `dev` pode gravar uma).
  - O job `build` roda o código do commit lançado num run na ref `main`, e esse código pode gravar entradas de cache no escopo `main` (envenenamento de cache pelo token de runtime). Por isso nenhum job com `contents: write` ou `id-token: write`, em nenhum workflow (inclusive `sdk-release.yml` e `voice-release.yml`), restaura cache: `no-cache: true` no `setup-bun`, `package-manager-cache: false` no `setup-node`, `cache: false` no `setup-go`, nenhum `actions/cache` (teste `src/ci/workflow-cache-contract.test.ts`, "every privileged job of every workflow restores no cache").
  - Depois de CADA release, liste e apague os caches do escopo `main` (flags conferidas no `gh` 2.70.0; `gh cache delete` não filtra por ref, então apague por id): `gh cache list --repo filipexyz/ravi --ref refs/heads/main --limit 100 --json id,key,createdAt` e `gh cache list --repo filipexyz/ravi --ref refs/heads/main --limit 100 --json id --jq '.[].id' | xargs -n1 gh cache delete --repo filipexyz/ravi`. Confira que a lista ficou vazia.
  - Backlog: o `ci.yml` (`contents: read`, push em `main`) ainda restaura cache do `setup-bun` e do `setup-go`; não tem token de escrita, mas um binário envenenado ali afetaria o resultado dos testes de `main`.
  - **CodeQL (alertas de cache-poisoning do job `build` de `release-signed.yml`, 6 alertas):** dispense como **"won't fix"** (NÃO "false positive": o `build` pode GRAVAR cache no escopo `main`; o que não acontece é nenhum job confiável restaurar), com exatamente este texto:
    ```
    Build restores no cache (setup-bun no-cache, setup-go cache:false, no actions/cache) and holds no secret or write token. It runs the release commit, which could write cache in this ref; no job here or in release-catalog-expiry restores any cache.
    ```
- **Expiração**: o workflow agendado "Release catalog expiry" (`release-catalog-expiry.yml`, diário, sem segredo) fica vermelho quando o catálogo mais novo de QUALQUER canal tem menos de 21 dias de validade.
  - **Até o primeiro release ele fica VERMELHO todo dia, e o motivo não é validade**: primeiro `main` não tem o assinador (`release/signer/expiry-check.ts`), depois não tem a âncora (`release/trust-anchor.json`, gerada na seção 8), depois não há release assinado ("no signed release published yet"). Desligue o agendamento até a etapa 5 do ensaio (seção 13) ou até o primeiro release de produção: logo depois do merge, `gh workflow disable release-catalog-expiry.yml --repo filipexyz/ravi`; depois do primeiro release, `gh workflow enable release-catalog-expiry.yml --repo filipexyz/ravi`. Um alarme vermelho por semanas ensina a ignorá-lo.
  - Ele faz checkout explícito de `main` (âncora e verificador de produção), mas a DEFINIÇÃO do workflow que um agendamento roda é a da branch padrão (`dev`): o checker é o de `main` enquanto a cópia de `dev` deste arquivo não for alterada. Quem escreve em `dev` pode silenciar o alerta (sem chave nem escrita: só perde o alarme).
  - Recomendado: ruleset em `dev` exigindo revisão de code owner em `/.github/workflows/`.
  - Lance um release de cada canal em uso a cada 60 dias no máximo, mesmo sem mudança.

## 8. Gerar e instalar a chave
1. Numa máquina LIMPA (nunca no Mac do incidente de 10/12), como usuário comum, num clone de `main` SEM `release/trust-anchor.json`, rode:
   ```
   mkdir -m 700 ~/ravi-key
   bun --no-install --no-env-file --config=/dev/null release/signer/keygen.ts ~/ravi-key
   ```
2. O `keygen` recusa:
   - root;
   - diretório acessível por grupo ou outros, ou de outro dono;
   - chave ou âncora já existentes.

   Ele confere tudo antes de gerar. Se qualquer gravação falhar (escrita parcial, fsync, fechamento, âncora), apaga só o que esta tentativa criou.
3. Ele imprime a **impressão digital** (SHA-256 da chave pública, 64 hex, também em 8 grupos de 8): **anote em papel**. Grava `release/trust-anchor.json` (chave pública e piso de geração 1) e mostra o comando `gh secret set RELEASE_SIGNING_KEY --env release-signing --repo filipexyz/ravi < ~/ravi-key/ravi-release-signing.pem`.
4. Faça DUAS cópias offline da privada, em dois dispositivos separados e fora da rede. Depois apague o arquivo local (`shred -u` ou `rm -P`) e mande a âncora para `main` por PR (hoje com o token do Luís, autor `filipexyz`; seções 0 e 7).
5. **Interrupção abrupta** (queda de energia durante o `keygen`): pode sobrar uma privada sem âncora, ou uma âncora sem privada. Nenhuma das duas foi instalada em lugar nenhum. Apague `~/ravi-key/ravi-release-signing.pem` e o `release/trust-anchor.json` não commitado, e rode de novo.
6. A chave nunca passa por chat, turno de agente nem log. Fora do GitHub Actions o assinador só roda com `--lab` (chaves de teste) e não imprime linha de máscara.

## 9. Perda e vazamento da chave (o que a v1 suporta)
A âncora do cliente fixa UMA chave, e o pipeline só aceita um antecessor dessa chave. **A v1 não tem troca de chave.**
- **Suportado**: restaurar o MESMO segredo a partir da cópia offline (`gh secret set ...` como na seção 8). Nada muda para os clientes.
- **Não suportado: perda sem cópia ou vazamento.** É emergência fora do pipeline:
  1. Pare o canal: não dispare releases e, em vazamento, apague o segredo do ambiente imediatamente.
  2. Avise os operadores dos clientes.
  3. Reinstale cada cliente com NOVA âncora e NOVA cadeia, a partir de um estado limpo (seção 10 numa instalação nova).
  4. Os releases antigos continuam assinados pela chave antiga. O pipeline novo recusa um antecessor de outra chave ("não autentica com a âncora atual", seção 6), e isso é intencional: falha fechada.
  5. A fronteira de cadeia (trocar de chave sem reinstalar) fica para a v2.
- Releases assinados com a chave vazada continuam aceitos por quem tem a âncora antiga até a validade do catálogo. Os 90 dias são política deste produtor; o cliente aceita qualquer `expiresAt` futuro assinado pela chave, então um atacante com a chave pode emitir validade maior. Não há revogação remota.

## 10. Instalação do primeiro cliente (máquina sem Ravi)
1. Baixe do release desejado, para um diretório novo e vazio, **como o usuário que vai rodar o Ravi**:
   - `ravi-trust-anchor.json`;
   - `ravi-stage-from-dir.js` e `ravi-bootstrap.js`;
   - o catálogo da plataforma;
   - o pacote da plataforma (`.json` e `.bin.gz`).
2. **Confira a impressão digital** contra o papel, de forma independente do Ravi: `jq -r .publicKey ravi-trust-anchor.json | xxd -r -p | sha256sum` (no macOS, `shasum -a 256`) tem de dar os mesmos 64 hex anotados na geração. Diferente: PARE. O mesmo cálculo está em `src/distribution/anchor-fingerprint.ts` (vetor de teste da F3), e o R imprime o mesmo valor.
3. Descubra o home da conta: no Linux, `getent passwd <usuário> | cut -d: -f6`; no macOS, `dscl . -read /Users/<usuário> NFSHomeDirectory`.
4. Instale a âncora COMO esse usuário (o cliente confere dono e link único), com modo 0600 e o nome da plataforma (ex.: `linux-x64-gnu`): `install -m 600 ravi-trust-anchor.json "<home>/.ravi-release-trust-<plataforma>.json"`.
5. **Autentique as duas ferramentas ANTES de rodá-las.** A âncora conferida no passo 2 não autentica o código do R nem do importador, e o aviso que o R imprime sobre a impressão digital vem do próprio arquivo: ele não autentica o R. Confira a atestação de procedência de cada uma (flags conferidas no `gh` 2.70.0):
   `gh attestation verify ravi-bootstrap.js --repo filipexyz/ravi --signer-workflow filipexyz/ravi/.github/workflows/release-signed.yml --source-ref refs/heads/main --deny-self-hosted-runners`
   e o mesmo para `ravi-stage-from-dir.js`. Falhou: PARE. A atestação do job `attest` cobre exatamente os 10 arquivos do build: os 4 manifestos `ravi-<canal>-<versão>-<plataforma>.json`, os 4 pacotes `.bin.gz` e as duas ferramentas `ravi-bootstrap.js` e `ravi-stage-from-dir.js`. Os 4 catálogos e a `ravi-trust-anchor.json` NÃO são atestados: os catálogos são autenticados pela assinatura com a âncora, e a âncora pela impressão digital (passo 2).
   **A atestação sozinha NÃO prova aprovação**: o workflow executado na ref `main` atesta os artefatos do commit selecionado, depois do build e antes da aprovação. Amarre cada ferramenta ao run APROVADO que publicou este release:
   - o release é o da versão escolhida no passo 2 da seção 1 (o passo 1 escolhe o commit; ou o da cabeça do canal na data), e a comparação é contra o Prepare DELE, não de qualquer release anterior;
   - o sha256 de cada ferramenta (`sha256sum ravi-bootstrap.js ravi-stage-from-dir.js`; no macOS, `shasum -a 256`) tem de ser IGUAL à linha `tool-sha256 <nome> <hash>` do Prepare da tentativa que publicou este release (seção 5, procedimento por tentativa);
   - e esse run tem de mostrar a aprovação da conta de aprovação: `gh api repos/filipexyz/ravi/actions/runs/<id>/approvals --jq '.[] | [.user.login,.state]'` dá `<conta de aprovação>  approved`;
   - diferente ou ausente: PARE.
6. Como esse usuário, importe sem `.env` nem `bunfig.toml` do diretório corrente: `bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js <diretório> --version <versão>`. Sem `--version`, o canal vem do nome do arquivo de catálogo no diretório; sem catálogo, recusa.
7. Depois: `bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --stable --fresh --execute` (ou `--next`). Nas atualizações seguintes, importe cada release novo com `stage-from-dir` (com as mesmas flags, depois de conferir a atestação E a amarra ao run aprovado do passo 5) e rode `ravi update --stable` ou `--next`.
   - Em conta limpa, `--fresh` pode passar sem PM2 e NÃO inicia daemon, runner de canais nem NATS. Antes de qualquer `update`, prepare um PM2 funcional no PATH da MESMA conta (o `update` lê o PM2 em modo estrito e recusa sem ele).
   - A ativação troca `current`, mas não instala comando global: use o executável ativo, `"$HOME/.ravi/distribution/current/bin/ravi"` com o estado padrão no home da conta (por exemplo `"$HOME/.ravi/distribution/current/bin/ravi" update --next`).
8. **Primeiro salto de uma instalação legada** (spec em `design/first-migration-legacy.md`).
   - **Preparar a migração** de uma instalação legada elegível: execute os passos 1 a 6 desta seção na MESMA conta, como o usuário do Ravi, com o release `next` escolhido (o R recusa sem a âncora instalada no home, passo 4, e lê o catálogo que o passo 6 importa); confirme que a cabeça `next` é a versão desejada; PULE o passo 7 (a instalação nova com `--fresh`) e NUNCA use `--fresh` sobre uma instalação A; e rode o R com as flags documentadas: `bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --execute`, sem `--fresh`.
   - **Voltar de um salto interrompido** (outro procedimento): use o bootstrap autenticado que já está retido (o mesmo `ravi-bootstrap.js` conferido no passo 5 que iniciou a migração; guarde-o): prévia `bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --recover`, depois `--recover --execute`; se a prévia exigir aprovação de descarte, rode a linha completa que o R imprime, com o token da transação. NÃO exija nova importação, nova âncora nem catálogo válido para a volta ao legado: a decisão da volta não depende da âncora nem do catálogo (o R lê a âncora só para o aviso inicial; a política de recuperação é vazia).
   - O comando que o R imprime vem na forma curta (`bun ravi-bootstrap.js --recover …`): rode-o com o prefixo completo `bun --no-install --no-env-file --config=/dev/null`, mantendo o resto da linha (inclusive o token da transação).
9. **Gancho de laboratório no código de produção**: `src/update-test-cut.ts` (chamado na entrada do daemon e no rebind do runtime gerenciado) injeta falhas de ensaio, inclusive `kill`, mas só age quando existe o marcador `dist/bundle/lab-cuts` ao lado do bundle. O pack de produção (`scripts/pack-github-release.ts`, "production package carries the lab cut marker"; teste em `src/distribution/legacy-record.test.ts`) recusa um pacote com esse marcador, então nenhum release do CI o carrega; um marcador fora do manifesto é recusado pelo `verifyTree` como entrada inesperada. Só quem já roda como o usuário do Ravi consegue criá-lo, num build de fonte.

## 11. O que está e o que NÃO está garantido
**Garantido** (cada item com teste nomeado):
- código assinador só de `main`, com o fecho de imports no `SIGNER_CHECKOUT` e no CODEOWNERS (teste); na LITE, a revisão dessa mudança é a leitura do §2, não uma regra do GitHub;
- Bun dos jobs confiáveis com sha256 fixado e sem cache;
- build sem segredo;
- procedência conferida por arquivo antes de assinar;
- chave e token em passos diferentes;
- aprovação no ambiente `release-signing` pela conta de aprovação, cuja credencial nenhum agente tem, e com o token dos agentes sem poder de admin: Garantido DEPOIS de cumpridas as precondições da seção 7 e provadas pelos ensaios 3(e) e 4b (hoje o token dos agentes é admin e isto ainda NÃO vale).
- geração = antecessor + 1;
- publicação pelo ID, sem retomar nem completar rascunho e sem sobrescrever bytes;
- compare-and-swap do antecessor;
- verificação como cliente também depois de falha do `sign`;
- promoção só da cabeça estável, confirmada;
- alerta em qualquer falha;
- validade de 90 dias com alerta em 21, por canal.

**NÃO garante**:
- **Release gerenciado no runner**: o runner reconhece "release gerenciado" pela convenção de caminho `<estado>/distribution/releases/`; layout atípico fora da instalação suportada não é coberto.
- **Contrato de cache**: o teste `src/ci/workflow-cache-contract.test.ts` cobre jobs com token de escrita (`contents` ou `id-token` write, `write-all` ou permissões não declaradas) e as ações reconhecidas (`actions/cache`, `setup-bun`, `setup-go`, `setup-node`, outros `setup-*`), não workflows reutilizáveis; não cobre job só com `secrets.` e permissão de leitura (o `ci.yml` segue no backlog). Conferido em 22/12: `no-cache` existe no `oven-sh/setup-bun@v2`, `package-manager-cache` no `actions/setup-node@v6` e `cache` no `actions/setup-go`.
- **Autonomia dos JS publicados**: o fecho de imports SÓ DE BUILTINS vale para o ASSINADOR (`release/signer/`, teste "signer import closure"). As duas ferramentas publicadas (`ravi-bootstrap.js`, `ravi-stage-from-dir.js`) são bundles do Bun do código do commit lançado; o R importa `nats` (inclusive por `import()` dinâmico) e o `--external nats` do workflow é só do smoke. Que cada JS publicado rode sozinho, sem `node_modules`, é verificado no ensaio (V6).
- **Revisão obrigatória do assinador (LITE):** quem tem o token do Luís (ele e os agentes que operam com ele) põe em `main`, sem revisão de outra pessoa, mudanças no código que roda com a chave. O que segura é o digest no resumo do `plan`, o diff lido no §2 e o clique da conta de aprovação. A STRICT não mudaria isso contra esse token, que é admin e pode editar o ruleset (fica no log de auditoria).
- **Conta de aprovação:** se o revisor obrigatório for a mesma conta cujo token os agentes usam, um agente dispara E aprova pela API (`pending_deployments`), sem clique humano. Nunca configure assim.
- **Admin comprometido**: uma conta do GitHub com poder de administrador comprometida pode mudar ambiente e regras, aprovar e usar o segredo, ou seja, assinar um release malicioso. Mitigação: chave de hardware no login, bypass desligado e as regras da seção 7.
- **Separação chave e token**: evita vazamento acidental entre passos. Código malicioso dentro do job (uma action comprometida, por exemplo) vê os dois, porque o runner guarda token e segredos durante o job inteiro.
- **Rede**: o passo da chave tem rede.
- **Ferramentas do runner**: `gh`, `curl`, `sha256sum`, `unzip` e `jq` são confiados como parte da imagem do GitHub. O `setup-bun` do `build` (sem cache) baixa só com TLS; o build é não confiável por desenho.
- **Procedência** (N2): a atestação prova que os arquivos saíram deste workflow, neste repositório, deste dispatch. Não prova que o commit lançado é bom; isso é de quem aprova (seção 2).
- **Revogação**: rebaixar ou apagar um release não revoga (seção 4).
- **Integridade dos ativos na publicação**: o publicador confere nomes e tamanhos sempre e o digest só quando o GitHub o informa; a presença do campo é V4. Catálogos e pacotes são conferidos de novo pelo `verify` (caminho do cliente), e as duas ferramentas e a âncora por download e sha256.
- **Regra do ambiente**: provada só por leitura da API (seção 13, etapa 3a); um deployment de prova recusado pelo ambiente fica fora da v1 (V3).
- **Troca de chave**: não existe na v1 (seção 9).
- **Tamanho do catálogo**: o arquivo cresce cerca de 220 bytes por release. O limite de 90% de 262.144 é atingido por volta de **1.066 entradas** por plataforma (conta da revisão Codex, canal next; os canais compartilham a lista). Até a compactação (backlog), o Sign recusa com "exceeds 90% of the client limit", antes de qualquer efeito remoto.
- **Cota da API**: cada varredura do antecessor custa uma página por 100 releases mais 4 downloads de catálogo por release assinado. Prepare, CAS e promote fazem 3 varreduras, cerca de 12N chamadas. O limite do `GITHUB_TOKEN` é 1.000 por hora por repositório.
  - Backlog: parar de reprocessar o histórico imutável.
  - Medir `X-RateLimit-*` no ensaio.
- **Saídas de job que falhou**: que elas ficam disponíveis para os jobs seguintes, e o comportamento com o runner perdido, só o ensaio confirma (V).

## 12. Caminho para a opção C e para a v2 (não implementado)
1. Duas chaves: RAIZ, em hardware e offline; PUBLICAÇÃO, com validade curta, no ambiente.
2. A âncora do cliente guarda a chave pública da raiz e o piso de geração.
3. A raiz assina, raramente, "a chave de publicação X vale de D1 a D2".
4. O CI assina cada catálogo com a chave de publicação e anexa a delegação.
5. O consumidor verifica a delegação com a raiz e o catálogo com a chave delegada.
6. A rotação dispensa passo manual no cliente; a revogação é uma delegação nova com geração maior.
7. Uma conta do GitHub comprometida passa a assinar só até a delegação vencer.
8. Exige mudança no consumidor (`artifact.ts`), no assinador e um passo offline da raiz.
9. Migração: um release assinado em A que instala a âncora nova da raiz. A v2 também desenha a fronteira de cadeia entre chaves (seção 9).

## 13. Roteiro de prova no repositório real (`filipexyz/ravi`, público; Actions sem custo)
O verificador e o consumidor têm o repositório fixo (`REPOSITORY = "filipexyz/ravi"`), então o ensaio é no próprio repo real, com chave de TESTE e versões `3.000000.x`. Tags imutáveis apagadas não voltam: um segundo ensaio usa números novos.

**O que o ensaio também observa** (sem mudar as etapas abaixo):
- V1: runner e arquitetura reais de cada plataforma (`ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15`, `macos-15-intel`).
- V2: as dez atestações verificadas com `gh attestation verify` (workflow, `refs/heads/main`, SHA do dispatch, sem self-hosted) e os hashes do `attest` contra os do Prepare.
- V3: releitura do ruleset efetivo e do ambiente, guardando o JSON bruto.
- V4: por versão, o ID do release, o tipo da ref da tag e o SHA, os rascunhos, os digests e os 15 ativos.
- V6: os JS publicados rodando numa VM limpa, sem `node_modules` do checkout e com a instalação automática de pacotes desligada.
- V7: as tentativas do rerun (seção 5, procedimento por tentativa).
- V9: PM2 que morre depois da prova de vida (primeira leitura ok, controlador interrompido antes da segunda): esperado recusa com pending preservado, sem concluir nem iniciar volta; distinguir erro de leitura de resposta vazia válida.
- V7: os checks e deployments reais da promoção de `dev` para `main` (inclusive site e documentação), sem supor que o QG da #1516 cobre a promoção.

1. **Estado inicial.**
   - Seção 0 cumprida: integração em `dev`, promoção para `main` conferida, os dois workflows nas duas branches.
   - Seção 7 configurada.
   - Nenhum release `v3.*` com catálogo.
   - Settings → Actions → Caches sem entrada de bun no escopo de `dev`.
   - Anote `gh api -i repos/filipexyz/ravi/releases | grep -i x-ratelimit`.
   - Resultado: Settings mostra o ambiente com revisor, bypass desligado e só `main`.
2. **Chave de teste.** Numa máquina limpa, rode o `keygen` (seção 8) em `~/ravi-key-test` mas NÃO instale o segredo ainda (precondição dura da seção 7: só depois das etapas 3(e) e 4b). Uma PR (hoje com o token do Luís, autor `filipexyz`) põe a âncora de TESTE em `main`. Resultado: impressão digital de teste anotada; `release/trust-anchor.json` de `main` tem essa chave.
3. **Política do ambiente e guarda de ref** (duas provas diferentes; as duas guardas ficam).
   - (a) Prova DETERMINÍSTICA da regra do ambiente, por leitura da API:
     - `gh api repos/filipexyz/ravi/environments/release-signing --jq '{protection_rules: [.protection_rules[].type], deployment_branch_policy}'` deve dar `deployment_branch_policy` = `{"protected_branches": false, "custom_branch_policies": true}` e uma regra `required_reviewers`;
     - `gh api repos/filipexyz/ravi/environments/release-signing/deployment-branch-policies > politica-ambiente.json` (guarde o objeto bruto): `total_count` = 1 e `jq '[.branch_policies[] | {name, type}]' politica-ambiente.json` deve dar exatamente `[{"name": "main", "type": "branch"}]` (nenhuma tag, nenhum outro padrão).
   - (b) `gh workflow run release-signed.yml --ref dev ...`. Resultado: `plan` vermelho em "Only from main". Isso prova SÓ a guarda do `plan`.
   - (c) Uma branch `ensaio/sem-guarda` cujo `release-signed.yml` não tem o passo "Only from main" e dispare dela. Resultado esperado: `plan` vermelho mesmo assim, porque `plan.ts` também recusa a ref (teste "runs only from refs/heads/main"); `sign` fica PULADO. **Um `sign` pulado NÃO é evidência da regra do ambiente**: a prova da regra é o item (a).
   - Um deployment de prova inócuo (workflow sem checkout, segredo nem escrita, no mesmo ambiente, disparado da branch de ensaio) mostraria a recusa pelo próprio ambiente; fica FORA da v1 (V3).
   - (e) Com o token que os agentes usam: `gh api repos/filipexyz/ravi --jq .permissions.admin` tem de dar `false`. `true` = PARE: troque a credencial dos agentes antes de instalar qualquer chave (seção 7).
3b. **Regra de aprovação velha (só na variante STRICT, seção 7).** Com a STRICT ligada e uma identidade distinta comprovada (seção 0), numa PR dessa identidade já aprovada pelo Luís, empurre um commit novo por ela. Resultado: o merge fica bloqueado até nova aprovação. Na LITE da v1 esta etapa não se aplica (não há revisão obrigatória); a proteção é a conta de aprovação (etapas 3(e) e 4b).
4. **Primeiro release `next`.** Dispare `version=3.000000.1`, `commit=<SHA em dev>`, `channel=next`. Resultados:
   - `plan`, `build` e `attest` verdes;
   - `sign` esperando revisão;
   - o resumo do `plan` traz o digest do assinador;
   - o log do passo "Bun (pinned sha256, no cache)" mostra `OK`;
   - o `setup-bun` do `build` diz que baixou (não "Using a cached version of Bun").
4b. **Recusa da aprovação pelo token dos agentes** (com o run da etapa 4 ESPERANDO no `sign`, antes da aprovação humana da etapa 5; o segredo de teste ainda NÃO está instalado):
   - Antes: `gh api repos/filipexyz/ravi/actions/runs/<id>/pending_deployments` mostra a pendência do ambiente `release-signing` (guarde o JSON).
   - Leia a resposta completa do ambiente, `gh api repos/filipexyz/ravi/environments/release-signing > ambiente.json`, e confira: a conta revisora PELO ID (`jq '.protection_rules[] | select(.type=="required_reviewers") | .reviewers[].reviewer.id' ambiente.json` igual a `gh api users/<conta de aprovação> --jq .id`); "prevent self-review" ligado (`.prevent_self_review` = true na mesma regra); bypass desligado (`.can_admins_bypass` = false); e o autor do dispatch distinto dela (`gh api repos/filipexyz/ravi/actions/runs/<id> --jq .triggering_actor.login`).
   - Com o token que os agentes usam, tente aprovar pela API: `gh api -X POST repos/filipexyz/ravi/actions/runs/<id>/pending_deployments -F "environment_ids[]=<id>" -f state=approved -f comment=ensaio`. Resultado esperado: recusa. Aprovado = PARE: a conta de aprovação está errada.
   - Depois: a mesma pendência continua presente (`.../pending_deployments` de novo).
   - Ausência de pendência, erro de transporte ou parâmetro inválido = prova INCONCLUSIVA: PARE, não passe.
   - 3(e) e 4b passaram: só agora o dono, na máquina limpa, usa a cópia protegida da chave de teste (restaurando-a a partir da cópia offline, se o arquivo local já foi descartado), instala o segredo (`gh secret set RELEASE_SIGNING_KEY --env release-signing --repo filipexyz/ravi < ~/ravi-key-test/ravi-release-signing.pem`) e SÓ ENTÃO conclui o descarte local. Nenhum segredo vai para a máquina dos agentes.
5. **Aprovação** humana, na web, pela conta de aprovação. Depois, confirme a aprovação registrada pela conta esperada: `gh api repos/filipexyz/ravi/actions/runs/<id>/approvals --jq '.[] | [.user.login,.state]'` dá `<conta de aprovação>  approved`. (Depois desta etapa já existe um release assinado: religue o agendamento de validade, `gh workflow enable release-catalog-expiry.yml --repo filipexyz/ravi`; ele estava desligado desde o merge, seção 7.) Resultado:
   - release `v3.000000.1` como pre-release, com 15 ativos;
   - tag no commit escolhido;
   - corpo com o digest do assinador;
   - o publicador termina em `published`;
   - anote o ID do release (`gh api repos/filipexyz/ravi/releases/tags/v3.000000.1 --jq .id`);
   - registre a ref da tag ANTES de repetir qualquer tentativa desta versão: `gh api repos/filipexyz/ravi/git/ref/tags/v3.000000.1 --jq '.object | {type,sha}'` deve dar `type` = `commit` e o SHA lançado. Uma tag anotada (`type` = `tag`) é recusada pelo publicador e pelo promote; se o fluxo normal criar uma, reporte, não contorne (V4). Faça o mesmo nas etapas 7 e 9;
   - confira se os ativos trazem o campo `digest` (`gh api repos/filipexyz/ravi/releases/tags/v3.000000.1 --jq '[.assets[].digest]'`), que o publicador usa quando existe (V4).
6. **Verificação e cliente.** `verify` verde; `promote` pulado (`next`). Numa VM de ensaio, siga a seção 10 com a âncora de teste, com PM2 funcional no PATH da mesma conta (seção 10, passo 7) e o executável ativo `"$HOME/.ravi/distribution/current/bin/ravi"` (não há comando global). Resultado: geração 1 instalada e versão ativa `3.000000.1`.
7. **Segundo release.** `3.000000.2` em `next`. Resultado: geração 2 e antecessor `v3.000000.1` no log do Prepare; anote o ID do release. Na VM, confira a atestação das ferramentas E a amarra ao run aprovado (seção 10, passo 5) e rode `bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js <diretório-2> --version 3.000000.2` e depois `"$HOME/.ravi/distribution/current/bin/ravi" update --next`. Resultado: versão ativa `3.000000.2`.
8. **Rerun.** "Re-run all jobs" do run da etapa 7. Resultados:
   - pede aprovação de novo;
   - o Prepare fica vermelho com "already published … re-run only the 'verify' job";
   - o `alert` roda;
   - nada muda no release.
9. **Caminho estável.** `3.000000.3`, `channel=stable`, com um SHA em `main`. Resultados:
   - `promote` em `confirmed`; anote o ID do release;
   - `gh api repos/filipexyz/ravi/releases/latest --jq .tag_name` dá `v3.000000.3`.

   Depois:
   - Na VM, que só importou `.1` e `.2` e por isso não tem a cabeça `latest`: confira a atestação E a amarra ao run aprovado (seção 10, passo 5), importe os arquivos da `.3` com `bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js "$DIR3" --version 3.000000.3` e só então rode `"$HOME/.ravi/distribution/current/bin/ravi" update --stable`.
   - (c) Confira no consumidor de qual release vem o catálogo `ravi-latest-catalog-*` (V2 da segurança).
   - Teste negativo local: rode `verify-published.ts` com uma âncora errada. Resultado: recusa por assinatura.
10. **Limpeza.**
    - Antes de apagar, compare o ID de cada release de ensaio com o anotado nas etapas 5, 7 e 9 (`gh api repos/filipexyz/ravi/releases/tags/v3.000000.N --jq .id`). Só então apague os três releases (`gh release delete v3.000000.N --repo filipexyz/ravi --yes`, SEM `--cleanup-tag`: as tags ficam, imutáveis, e a cadeia nova ignora tags sem release) e o segredo de teste.
    - Uma PR tira a âncora de teste de `main` (`git rm release/trust-anchor.json` numa branch) ANTES do `keygen` de produção.
    - Depois do merge, rode o `keygen` de produção (seção 8) num clone limpo de `main` e mande a âncora de produção por PR. Confira de novo o digest do assinador contra a árvore aprovada de `main` já com a âncora de produção (seção 0).
    - Com a âncora de produção em `main` e sem release de produção, o alarme de expiração volta a ficar vermelho: desligue de novo o agendamento (`gh workflow disable release-catalog-expiry.yml --repo filipexyz/ravi`) e religue depois do primeiro release de produção (`gh workflow enable …`).
    - Descarte a VM de ensaio; não há transição de chave nela (seção 9).
    - Anote de novo os cabeçalhos `X-RateLimit-*`.
    - Resultado: nenhum dos três releases de ensaio na listagem (`gh release list --repo filipexyz/ravi`), as tags `v3.000000.1–3` ainda presentes, e `release/trust-anchor.json` com a impressão digital de produção anotada em papel.
