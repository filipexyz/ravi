---
name: pr-workflow
description: |
  Fluxo de trabalho de uma thread que muda código: publicar PR com `ravi pr publish`, ler o CI pelo check-run do SHA, pedir revisão, devolver o resultado ao pai e fechar a thread. Use quando precisar:
  - publicar um branch como PR (turno aberto, `--expect-sha`, erros de timeout ou incompleto)
  - saber se o CI está verde no SHA certo
  - pedir revisão, decisão ou merge ao pai com `sessions report --awaiting`
  - abrir uma thread (`create-thread` com provider, modelo, effort, workspace) e entregar o resultado com `sessions report` (a thread fecha sozinha)
  - lidar com um comando que virou job destacado (`[detached]`, `ravi jobs`)
---

# Fluxo de PR e threads

> Compõe com: sessions (threads, handoffs), decisions (perguntas com dono), permissions (aprovação do dono).

## Publicar uma PR

1. Commit normal. Nunca `--no-verify`, `HUSKY=0` nem desligar hook: o efeito é o hook não rodar, e isso é burla.
2. Rode de dentro de uma sessão, com o **turno aberto** (o contexto é revogado quando o turno fecha e o publish morre em silêncio):

```bash
ravi pr publish --dry-run --json --repo <owner/repo> --base dev   # prévia; exige --repo e --base; sai com exit 3 (esperado)
ravi pr publish --execute --json \
  --expect-sha <sha completo do HEAD local> \
  --title "<tipo(escopo): resumo>" --body-file /caminho/absoluto/pr.md \
  --base dev --repo <owner/repo>
```

3. O comando faz um `git push` do SHA exato (o hook de pre-push roda, nunca forçado), cria ou reaproveita a PR pronta (não draft) e arma o follow de CI. Confira a saída: `pr.number`, `remoteSha` igual ao SHA local, `follow.triggerId`.
4. Corpo da PR: as 8 seções do template (`Objective, Problem, Solution, Practical impact, What does NOT change, Validation, Risks, Rollback`, mais `Follow-ups`), cada uma com pelo menos 20 caracteres. Diga em `Validation` o que rodou local e o que ficou para o CI.
5. A base mudou? Integre `origin/dev` por **merge**, nunca rebase: `pr publish` só aceita fast-forward.
6. Máquina pesada: rode só o teste dos arquivos que tocou. Suíte inteira e `bun install` ficam para o CI.

### Erros do publish

| código | o que fazer |
|---|---|
| `PUBLICATION_TIMEOUT` (`uncertain: true`) | pode ter subido parte: confira o head por REST (`gh api repos/<r>/git/ref/heads/<branch>`) e repita o **mesmo** comando com `--expect-sha` |
| `PR_PUBLICATION_INCOMPLETE` | confira por REST o que já existe e repita o mesmo comando, sem upload novo. Na fase `pr` ou `verify` com `head.sha`, o head da PR ainda atrasava o ref depois das releituras limitadas: o mesmo comando reconcilia. Com "put back to draft" (`partial.draftRefused`), uma pessoa devolveu a PR a rascunho: **não repita**, pergunte antes, porque o rerun a promove de novo |
| `GIT_PUSH_FAILED` | o push não moveu a branch: o hook falhou ou o GitHub recusou (push protection, regra). O resultado traz as últimas linhas do git; corrija, commite e publique com o SHA novo. Em fixture com formato de token, monte a string em tempo de execução |
| `LOCAL_GIT_CONFIG_REFUSED` | a config do próprio repositório (`url.*`, `http.*`, `include`, `credential.*`) muda para onde o push vai; remova essas chaves do `.git/config` e repita |
| `REMOTE_REF_CHANGED` / `NON_FAST_FORWARD` | o GitHub devolveu outro ref ou o remoto andou: confira por REST se o head remoto já é o seu SHA (a corrida interna às vezes publica e ainda assim reclama); se não é, integre o remoto por merge ou escolha outro branch |
| `RUNTIME_CONTEXT_INACTIVE` | o turno fechou no meio; refaça com o turno aberto |
| 403 `mutate:pr:publish` | a sessão não tem o grant; leve ao operador, não amplie por conta própria |
| `PUBLICATION_SESSION_REQUIRED` (terminal) / `USAGE_ERROR` (`--reply-session`) / `SESSION_NOT_FOUND` | dentro de uma sessão o publish segue o CI nela mesma e você **não precisa** de `--reply-session`; se passar, tem de ser a própria sessão (outra sessão dá `USAGE_ERROR`). `--reply-session <sessão>` é do **terminal do operador**: nomeia a sessão cujo chat recebe o follow de CI (ela precisa de um destino de chat) e não dá autoridade; `SESSION_NOT_FOUND` quer dizer que a sessão nomeada não existe ou não é visível neste escopo ("Publishing session is unavailable in this scope") |

Regra geral de erro: leia `code`, `retryable` e `mayHaveRun`. Se a operação **muda estado** (publicar, enviar, apagar) e `mayHaveRun` não for falso, confira o estado antes de repetir; só repita sem conferir um comando de leitura.

## CI: leia o check-run do SHA

Um evento "CI verde" sem o SHA não prova nada, e um run cancelado por push novo aparece como falha. Leia direto:

```bash
gh api "repos/<owner/repo>/commits/<sha>/check-runs?per_page=100" \
  -q '.check_runs[]|select(.name=="Quality Gate")|.conclusion'
```

Use `per_page=100`: a lista padrão de 30 esconde o `Quality Gate`. Republicar zera o CI. O `Quality Gate` é o único status exigido em `dev`.

## Pedir revisão, decisão ou merge ao pai

```bash
ravi sessions report "PR #123 pronta em <sha7>, QG verde" \
  --awaiting review --ref <sha completo> --pr <owner/repo>#123
```

- `--awaiting` aceita `review|merge|decision|dispatch|instruction`; o pai é lembrado aos 15 min; o dono só recebe um aviso aos 45 min se esse lembrete não puder ser entregue (não conte com isso para chamar uma pessoa).
- Decisão do humano: `--awaiting decision --ask "<uma linha>" [--options "a; b"] [--recommend "<cópia exata de uma opção única>"]` (com 2+ opções, em geral o dono recebe um botão por opção e sempre confirma; exceções no contrato de decisões). Relatório longo sem `--ask` é recusado.
- A revisão independente só é despachada pelo runtime com o `Quality Gate` verde no SHA. Se o `report` voltar `reviewDispatch: skipped` ("no quality gate check-run on this SHA" ou "thread does not follow <PR>"), espere o QG fechar e repita o `report`; se a thread não seguia a PR, o pai despacha à mão.
- Em PR de **risco ALTO** (permissão, credencial, aprovação, contexto, hook, rede, remoção de validação, assinatura, CI) a revisão por lentes tem duas leituras no mesmo SHA: segurança e correção/spec, por modelos diferentes do autor. Nenhuma PR é mergeada sem veredito MERGEÁVEL no SHA do merge.
- Revisão só vale **por SHA** e depois do `Quality Gate` verde nesse SHA. O revisor nunca é o autor (outro modelo). Achados vão em arquivo e o `report` aponta o caminho.
- Termine **todo** turno de thread com uma linha de estado, mesmo que seja "ainda rodando: X".

## Abrir e fechar threads

```bash
xargs -0 ravi sessions create-thread --model <modelo> --provider <provider> --effort <nível> < brief.md
ravi sessions thread-send <sessão-da-thread> "<instrução>" [--idempotency-key <k>]
ravi sessions handoffs                                  # o que está esperando o pai
ravi sessions handoff-ack <id> --reason "<por quê>"     # fecha uma espera
ravi sessions close-thread --session <sessão> --return "<resultado curto>"   # só para fechar agora
```

- A thread **fecha sozinha** cerca de 2 min depois de um turno que terminou bem com `ravi sessions report` ao pai, quando não espera nada: nenhum `--awaiting` aberto, decisão aberta, follow de CI armado, tarefa em background, outro trigger para ela nem prompt na fila. Ninguém precisa fechar à mão. Quem ainda espera o pai declara com `--awaiting <kind>`; quem segue trabalhando continua no mesmo turno. Uma mensagem do pai para a thread fechada é recusada com `THREAD_CLOSED`: trabalho novo vai para thread nova (`--continue` só para o mesmo objetivo); uma pessoa respondendo na thread a reabre.

- Brief longo vai em arquivo e entra por `xargs -0`; crase e `$()` numa linha de comando **executam**.
- Modelo de outro provider exige o `--provider` junto, e o modelo vai sem prefixo (`gpt-6-astra`, não `codex/gpt-6-astra`).
- `--effort` é proporcional ao trabalho: `medium` para executar plano pronto; `high` para revisão e bug de causa desconhecida; `ultra` só para desenho do zero.
- `--agent <agente>` sobe a thread COMO esse agente: pasta, `AGENTS.md`, `CLAUDE.md`, `.ravi/rules`, skills, modelo padrão e as permissões dele (`--model`/`--effort`/`--provider` ainda sobrescrevem). É recusado se quem pede não vê o agente, se o agente tem alguma capacidade que quem pede não tem (`THREAD_AGENT_EXCEEDS_CALLER`) ou em turno de pessoa limitada. `--clean-context` sobe o agente do pai sem as instruções de workspace; os dois juntos são recusados.
- `thread-send` devolve `Receipt: queued|duplicate`; repetir o mesmo comando em 60 s é seguro com `--idempotency-key`. Saída vazia com exit 0 sob carga não é "entregue": confira em `sessions threads`.
- `thread-send` entra como follow-up atrás do turno em andamento (padrão): é o que você quer quase sempre. `--steer` entrega ao turno ativo depois da próxima barreira segura de ferramenta e não descarta o turno, mas **pode interromper uma ferramenta longa** (a que já passou do limite de ferramenta longa, como um `pr publish` demorado). `--immediate` (barreira `immediate_interrupt`, prioridade p0) **INTERROMPE e aborta o turno em andamento**: o trabalho não concluído desse turno pode se perder, e o runtime não o refaz: ele só preserva as mensagens ainda enfileiradas e a instrução nova, que a thread lê no turno seguinte. Nunca use `--immediate` em thread que está trabalhando só para "dar uma instrução"; use só quando a instrução não pode esperar o fim do turno. Interromper não é parar: a thread volta e segue a próxima mensagem da fila. Instrução enviada não se recolhe: uma mensagem nova fica atrás das antigas, e uma autorização já enviada continua valendo mesmo que você mande retirá-la depois.
- `close-thread` pede `--session`; o posicional dá `USAGE_ERROR` sem barulho.
- Trabalho de natureza nova abre thread nova; `thread-send` só continua o mesmo objetivo.

## Comando que virou job destacado

Passou de ~25 s, a saída traz `[detached] job <id>` e o caminho do log. **Não rode o mesmo comando de novo.**

```bash
ravi jobs tail <job>      # acompanha o log
ravi jobs show <job>      # estado e desfecho
ravi jobs wait <job> --timeout 15000 --json  # espera limitada em ms
ravi jobs kill <job>      # para
```

Prefira o aviso automático. Para conferir durante o turno, use uma espera limitada e leia o campo `status`. Um erro da consulta, JSON inválido ou campo ausente encerra a espera. Só repita a consulta se ela confirmou `pending` ou `running`, dentro de um prazo total. Evite `until` com `grep` e `2>/dev/null`, que pode repetir uma recusa até o prazo do job.

Depois que o turno acaba, a continuação aceita por até 2 h as leituras `contacts find`, `daemon status`, `self whoami` e `jobs finish|tail|show|wait` dos ids que a seguram. Uma recusa atribuída ao job pode deixá-lo `failed` mesmo com exit 0. O exit descreve o processo. A entrega do aviso é separada. Confira o efeito na origem antes de repetir uma publicação.
