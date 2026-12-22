# Pipeline de release pelo GitHub (desenho mínimo, lab)

> **HISTÓRICO.** Este documento é o registro do desenho do laboratório e NÃO descreve a operação vigente. Em particular, o alvo do build pelo SHA do dispatch, o `publish-release.sh` retomável, a chave efêmera, os 30 dias de validade e os "runners por ligar" foram substituídos. A operação vigente está em `design/release-ci-operator.md` (runbook do operador) e `.github/workflows/release-signed.yml`; o primeiro salto em `design/first-migration-legacy.md`.

**Em uma frase:** um workflow constrói os pacotes de UM commit, assina os catálogos com uma chave que só existe dentro do job e publica no GitHub Releases por um protocolo que nunca sobrescreve bytes publicados; uma máquina sem token instala e atualiza a partir dos arquivos do release (importador offline), e a âncora do operador fixa só a chave de assinatura e o piso de geração.

## O que entra em cada pacote (`ravi-<canal>-<versão>-<plataforma>.{json,bin}`)
| Origem | Caminho no pacote |
|---|---|
| `package.json` (versão carimbada no build) | `package.json` |
| `bin/ravi` (lançador offline exigido pelo verificador) | `bin/ravi` |
| `bun run build` | `dist/bundle/*`, `dist/tui/*` |
| `scripts/build-whatsapp-sidecar.sh` (4 alvos) | `dist/sidecars/whatsapp/*` |
| `bun install --production --frozen-lockfile --ignore-scripts --backend=copyfile` no host da plataforma | `node_modules/**` (nativos da plataforma inclusos) |
| `README.md`, `LICENSE` | idem |

`scripts/release/assemble-tree.sh` monta a árvore (só arquivos regulares, sem links), `scripts/pack-github-release.ts candidate` gera manifesto e payload e roda o verificador offline do consumidor (`verifyTree`/`verifyOffline`). Cada plataforma é construída no runner nativo dela (`ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15` arm64, `macos-15-intel`/`macos-13` x64).

## M1 · origem do build
> Atualização F1c: o fluxo vigente está em `design/release-ci-operator.md` (dispatch a partir de `main`, commit a lançar como input, assinatura no CI). O texto abaixo é o histórico do desenho mínimo.

`plan` fixa `commit = github.sha`; todo job faz checkout desse SHA e confere `git rev-parse HEAD`. A versão não é commitada de volta na branch (o `version.yml` antigo fazia isso e quebrava a ligação commit→build): ela é carimbada só no `package.json` do pacote e vai para o manifesto junto com o commit. A tag é criada pela publicação com `--target <commit>` e conferida no fim (`git/ref/tags/<tag>` = commit). Produção: disparar por `workflow_run` do CI verde em `dev`/`main` e usar `head_sha` daquele run.

## M3 · publicação resumível (`scripts/release/publish-release.sh`)
Rascunho → envia só o que falta → confere o conjunto completo (nomes e sha256, pelo `digest` do GitHub ou baixando) → só então publica. Arquivo com mesmo nome e bytes diferentes: recusa, nunca sobrescreve. Release já pública: só passa se os bytes forem idênticos. Interrupção deixa um rascunho invisível e o canal anterior intacto; rodar de novo completa.

## M4 · concorrência e regressão
`concurrency: ravi-release-<canal>` sem cancelamento (um publicador por canal). Antes de publicar, recusa versão menor ou igual a qualquer pré-release já pública. O catálogo carrega `epoch` crescente (1, 2, …).

## Confiança: âncora só com chave (21/12, commit 7515bd2)
A âncora do operador em `~/.ravi-release-trust-<plataforma>.json` passa a aceitar a forma `{ publicKey, epoch }`: fixa só a chave de assinatura e o piso de geração, sem o hash do catálogo. Qualquer catálogo assinado por essa chave, dentro da validade e com `epoch` maior ou igual ao piso é aceito; o catálogo novo de cada release substitui o anterior por `installCatalog` (chamado pelo importador), que recusa outra chave, catálogo expirado, geração abaixo do piso, geração MAIS ANTIGA que a instalada e catálogo diferente com a mesma geração. A âncora não é reescrita. A forma antiga (com `catalogSha256`) continua valendo e exata, para compatibilidade e para a migração offline. Testes em `src/distribution/catalog-anchor.test.ts` (rodados pelo job `anchor-tests`): B→C sem tocar na âncora, geração antiga recusada, outra chave recusada, expirado recusado, âncora fixada intacta, âncora malformada recusada.

Ainda não fechado: o consumidor não BUSCA o catálogo novo sozinho; ele chega com o release (importador) ou por outro transporte. A busca pela rede (descobrir a última versão do canal e baixar o catálogo assinado) é a próxima fatia; a confiança já não depende dela.

## Como a produção difere do lab (decisões do Luís, não tomadas aqui)
1. Chave: no lab ela nasce dentro do job e morre com ele (cada execução tem a sua). Na produção a chave é persistente: onde mora (secret de ambiente protegido no GitHub, chave em hardware, máquina offline) e quem a gera (nunca este Mac).
2. Aprovação: publicação automática após CI verde ou ambiente protegido `release` com aprovação humana a cada versão.
3. Rotação: com a âncora só com chave, trocar a chave exige trocar a âncora de cada instalação; decidir se a âncora aceita duas chaves (atual e próxima), com que antecedência e por quanto tempo.
4. Revogação: um catálogo novo pode tirar uma versão de `releases`/`heads`; falta decidir a validade (hoje 30 dias) e como forçar a recusa de um catálogo antigo ainda válido (piso de geração na âncora).
5. Repositório de onde os clientes baixam pela rede: o consumidor só aceita `github.com`/`release-assets.githubusercontent.com` sem credencial, então o repositório de releases de produção precisa ser público. O lab (privado) não precisa: a prova usa o importador offline.

## Tamanho do pacote (21/12, medido nos releases do lab)
| | antes (v3.261221.52) | depois (v3.261221.72) |
|---|---|---|
| download (asset) | 1.120 MB (`.bin`, sem compressão) | 227 MB (`.bin.gz`) |
| pacote descompactado | 1.069 MB | 648 MB (39.740 arquivos) |

Download 4,9x menor. Cortes (todos fora do que o runtime carrega): variantes musl dos pacotes nativos num alvo glibc (358 MB: `claude-agent-sdk-linux-x64-musl`, `opentui core-linux-x64-musl`), source maps dos bundles (40 MB), sidecars do WhatsApp das outras três plataformas (51 MB; `SHA256SUMS` fica só com a linha do host) e compressão gzip no transporte (o manifesto segue descrevendo os bytes crus; o limite e o hash valem sobre o que foi descomprimido; release sem `.bin.gz` cai para `.bin`). Maior item restante: o binário nativo do Claude Agent SDK (346 MB cru), obrigatório pelo verificador. Próximos cortes possíveis, não feitos: dependências que só aparecem por peer de desenvolvimento (`typescript` 22 MB, `react-devtools-core` 15 MB) exigem mudar a regra de dependências do verificador offline; o manifesto de 7,9 MB pode ir comprimido também.

## Peso: só o que o runtime carrega (commit local, ainda sem CI; 21/12)
Antes, o pacote levava a árvore de produção INTEIRA em `node_modules`, embora o bundle já contenha quase tudo: o verificador offline exigia toda dependência do `package.json`. Agora o `build:cli` também empacota OpenAI, Google GenAI, ElevenLabs e E2B (`--splitting`: os `import()` dinâmicos viram chunks preguiçosos), `EXTERNALS` fica só com o que os bundles ainda carregam de fora (`@anthropic-ai/claude-agent-sdk`, `@anthropic-ai/sdk`, `ink`, `react`, `nats`, `@opentui/core`, `@opentui/react`), `prune-to-externals.ts` deixa em `node_modules` só esses, os nativos da plataforma e o fecho de dependências deles, e o `package.json` empacotado declara só `EXTERNALS`. Se o fecho errar, o `verifyOffline` do empacotador derruba o build.

Estimativa medida no manifesto da 3.261221.101 e no `bun.lock` (por fecho de dependências; sem build ainda):
| | arquivos | MB crus |
|---|---|---|
| 3.261221.101 (hoje) | 39.740 | 618 |
| só os externos atuais, sem empacotar nada | ~36.900 | ~576 |
| com OpenAI, GenAI, ElevenLabs e E2B no bundle | ~10.000 | ~498 |
| + poda de tipos, mapas e docs (200745f) | alguns milhares (a medir) | ~490 |

O que esses quatro SDKs traziam sozinhos: ElevenLabs 21.539 arquivos (24 MB), OpenAI 2.701 (12 MB), E2B 1.862 (19 MB), GenAI 1.137 (30 MB).

**Meta revista (main, 21/12):** milhares de arquivos instalados e download comprimido na faixa de 120 a 150 MB. O binário nativo do Claude Agent SDK (`@anthropic-ai/claude-agent-sdk-linux-x64`, ~346 MB crus) FICA no pacote por ora: o resultado é determinístico, funciona offline, o verificador o exige e ele é o piso do download. Número real a medir no primeiro build com este commit.

**Item de produto para o Luís (não implementado):** tirar esse binário do pacote.
| Opção | Custo |
|---|---|
| Binário do Claude opcional, baixado à parte só por quem usa o provedor Claude via SDK | Um segundo artefato assinado por plataforma no pipeline e no catálogo, um passo de instalação a mais (e um ponto de falha a mais) no primeiro uso do Claude, e o verificador passa a aceitar o pacote sem ele. |
| Usar o `claude` já instalado no sistema | O Ravi deixa de controlar a versão e a procedência do binário que executa (a confiança passa a depender de outra instalação), o comportamento pode variar por máquina, e a instalação exige um passo do cliente. |

Smoke novo no build (sem rede, sem chave real): os SDKs empacotados carregam e constroem seus clientes contra a árvore podada, e `ravi --version`/`--help` rodam da árvore. Não prova chamada real à API, caminhos de streaming/websocket (ElevenLabs em tempo real, criação de sandbox E2B) nem addons nativos opcionais (`bufferutil` do `ws`).

## Versão carimbada antes do build (requisito da migração)
O job `build` carimba a versão do release no `package.json` (passo "Stamp version") ANTES de `bun install`, do sidecar (`SIDECAR_VERSION`) e de `bun run build`; o empacotador lê a mesma versão do `package.json` da árvore e o verificador do consumidor exige `package.json.version` = versão do manifesto. Provado no run 50905761119: o pacote 3.261221.51 instalado responde `ravi --version` = 3.261221.51, que é o que o `verifiedCli` compara (`runningVersion` = versão do pacote, hash do `dist/bundle/index.js` = o do manifesto). O `scripts/version.ts` do projeto só reescreve o `package.json`, então não há outro arquivo de versão a carimbar.

## Sem dependência do npm
Nada no pipeline publica ou lê do npm como canal: o `npm install --global pm2@6.0.14` do smoke é ferramenta do runner de teste, e `bun install` só baixa dependências de terceiros no build (o handoff permite). Nenhuma "ponte" nova no npm: o legado chega ao canal novo pela migração com pacotes deste pipeline.

## Lacuna registrada: experiência de instalação nova de cliente (observada na work, 21/12)
`bootstrap --fresh --execute` só instala e ativa o pacote: o daemon, o runner de canais e o NATS NÃO sobem sozinhos. Na work foi preciso `ravi daemon start`, `ravi channels start`, um `nats-server` externo (v2.11.8, sha conferido) e `ravi daemon init-admin-key` com o daemon PARADO (com ele rodando a CLI dá `STATE_SCHEMA_BUSY`). Uma instalação de cliente precisa disso num passo só, com o NATS vindo do próprio release ou de fonte verificada. Fora do escopo desta rodada; não implementado.

## O que este desenho NÃO fecha agora (histórico)
> Atualização: superado pela integração. O primeiro salto de uma instalação legada (F3) existe (`design/first-migration-legacy.md`), e o `release-signed.yml` constrói as 4 plataformas em runners nativos. Continuam fora: assinatura/notarização macOS e o que `design/first-migration-legacy.md` e `design/release-ci-operator.md` listam como não garantido. O texto abaixo é o registro da época.

Catálogo automático (acima), primeira migração de instalação antiga (F3), assinatura/notarização macOS, reboot e rollback com dados posteriores, e as plataformas além de `linux-x64-gnu` (o matrix aceita, falta ligar os runners).

## O que o instalador precisa expor para a migração legada (fora do meu escopo; histórico)
> Atualização: superado. A versão legada A NÃO é um pacote assinado nem entra no catálogo: é um registro local (`LegacyRecord` em `src/distribution/releases.ts`: sem entrada de catálogo, sem pacote, sem autoridade de instalação), e o primeiro salto está especificado em `design/first-migration-legacy.md`. O texto abaixo é o registro da época.

O caminho sem `--fresh` só aceita migrar de uma instalação global verificada (`.../node_modules/ravi.bot`) cujo bundle em execução tenha o MESMO hash do pacote offline da versão anterior no cache (`verifyPredecessor`). Ou seja: a versão legada A também precisa existir como pacote assinado e autorizado no catálogo, importado no cache antes da migração (o importador acima serve para isso, com `--version <A>`).
