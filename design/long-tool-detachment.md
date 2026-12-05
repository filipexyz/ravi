# Long tool detachment

## Tese

O turno prendia em qualquer comando longo que não se declarasse longo. A promoção
antiga (`src/jobs/promotion.ts`) decidia **antes** de o comando rodar, olhando
sintaxe: `timeout` alto, `sleep` longo, `nohup ... & wait`. Os comandos que de
fato prendem — `bun test`, `docker build`, deploy, `gh run watch` — não declaram
nada, então rodavam minutos dentro do turno enquanto a sessão parecia morta do
outro lado.

A decisão certa não é sintática, é temporal: o comando vira job **se demorar**.

## Contrato

Toda chamada de Bash é reescrita para um wrapper (`src/jobs/ravi-jobs-exec.sh`,
materializado no state dir em `jobs/ravi-jobs-exec.sh`). O wrapper executa o
comando de verdade como filho e tem dois desfechos:

1. **abaixo do limiar** (padrão 25s): comportamento indistinguível de rodar o
   comando solto — mesma saída, mesmo exit code, nada registrado;
2. **acima do limiar**: registra o job **antes** de sair, devolve um handle
   honesto (handle, não saída) e o comando segue vivo fora do turno. O desfecho
   volta para a sessão quando termina, pelo runner de jobs.

**Exceção: comando preso ao turno** (`TURN_BOUND_COMMAND_PATTERNS` em
`src/jobs/detach.ts`; hoje só `ravi pr publish`). Ele roda com o contexto do turno
e o reautoriza a cada escrita. Destacado, o Bash "termina" no limiar com o comando
vivo: o runtime solta a mensagem enfileirada atrás da tool (`after_tool`) e
interrompe o turno, ou o turno simplesmente acaba; o contexto é revogado e a
próxima escrita falha com `RUNTIME_CONTEXT_INACTIVE`, longe do agente. Por isso o
comando não passa pelo wrapper e o hook o mantém em primeiro plano
(`run_in_background: false`, `timeout` de pelo menos 600 s). O comando tem prazo
próprio, então segurar o turno é honesto. Padrão geral: **comando que depende da
vida do turno não pode ser destacado do turno**; entra na lista quem reautoriza o
contexto durante a execução.

Quem decide autorizar continua sendo o gate de permissão, e ele vê **o comando
original**, nunca o wrapper. A reescrita é aplicada depois da autorização.

## Mecânica

- O comando original viaja citado como um argumento só, depois de `--`: um `&` no
  comando não pode escapar para o shell do provider.
- O runner é iniciado em sessão própria (`setsid`; `perl POSIX::setsid` quando o
  binário não existe, como no macOS). Abort do turno manda sinal para o grupo de
  processos do provider; sem sessão própria, o comando morreria junto.
- O runner é o **dono do pid**: `$!` no wrapper é o subshell de `start_runner`, que
  sai na hora. Por isso o runner publica o próprio pid em `runs/run_*/pid` e o
  wrapper registra esse. Registrar o pid do subshell faz `ravi jobs kill`
  sinalizar um processo morto e deixar o comando destacado órfão.
- O exit code é escrito pelo shell que executou o comando (`<log>.exit`), de forma
  atômica. `pid vivo` não distingue comando terminando de pid reutilizado, e sinal
  não é adivinhável a partir do banco. O runner captura TERM/INT para conseguir
  escrever `128 + n` quando o job é encerrado à força.
- O runner avisa o Ravi (`ravi jobs finish`) quando o job foi destacado; o runner
  de jobs escuta `ravi.jobs.finished`, fecha a linha e entrega o desfecho. O
  reconcile cobre job cujo processo sumiu sem avisar.
- `ravi jobs register` e `ravi jobs finish` são chamados de dentro do turno, onde
  o CLI tem `RAVI_CONTEXT_KEY` e manda tudo para o gateway. Por isso os dois NÃO
  são `@CliOnly()`. Até 30/11 eram, o gateway recusava com `CLI_ONLY_COMMAND`, e
  4.020 de 4.063 jobs destacados na máquina de produção ficaram sem registro: o
  comando seguia, o desfecho nunca voltava, e o agente via `[detached-untracked]`
  sem saber se o comando tinha dado certo.
- Pelo gateway, o registro precisa provar que a run é de quem registra, não só
  que é "uma run do wrapper" (revisão da #1128, N1). O daemon lê esse log e mata
  esse pid; sem as checagens, registrar seria um jeito de ler o log ou matar o
  runner de outra sessão:
  - id `job_*` igual ao `job_id` que o wrapper gravou na run;
  - log `<state>/jobs/runs/run_<n>_<n>/log` (realpath dentro do state dir do
    daemon) que nenhum outro job tem;
  - pid igual ao `pid` que o runner gravou na run, e linha de comando desse pid
    com o script do wrapper antes do primeiro `--__runner` e TERMINANDO com os
    cinco argumentos fixos da run (`<log> <log>.exit <run>/detach <run>/job_id
    <run>/pid`). O texto do comando do agente vem antes desses argumentos e por
    isso não forja o casamento, mesmo citando o log de outra run;
  - sessão/agente que o chamador pode alterar.
  Com `--exit` (o comando já terminou) não há runner a conferir e o pid não é
  gravado.
- O `finish` do runner pode chegar depois de o contexto do turno expirar e ser
  recusado; o reconcile do daemon (30 s) fecha o job pelo `<log>.exit` e entrega.
- Quando o registro falha mesmo assim, `[detached-untracked]` traz o motivo
  (`register.log`) e o caminho do `.exit`, e diz para não repetir o comando.

## Invariantes

- O handle que o agente recebe aponta para uma linha que já existe no banco.
- Comando que o wrapper chama de dentro do turno nunca é `@CliOnly()`.
- Nenhum job nasce com pid de processo que não seja o dono real do comando.
- Entregar o desfecho é idempotente: tópico, reconcile e kill não duplicam.
- Falha do detach nunca derruba a tool call: sem wrapper, o comando roda igual.
- Comando preso ao turno nunca vira job nem background do provider.
- Depois que o turno termina, o job segue com o contexto do turno em
  "continuação" (`jobs/continuation.ts`): uma allowlist curta de leituras e o
  próprio job (pelo id), até 2 h,
  revogado quando o último job que o segura termina. Escrita é recusada com
  `job_continuation_read_only`; a recusa marca o job `failed` com o motivo.

- **Prazo de relógio (05/12).** Um job destacado tem prazo (30 min por padrão,
  contado a partir do limiar de destaque). O cancelamento (`ravi jobs kill`) NÃO
  muda: o comando segue no grupo do runner e o daemon sinaliza esse grupo (TERM,
  depois KILL). O prazo é um watchdog em processo SEPARADO (`--__watchdog`, sessão
  própria), que só age se o runner ainda não gravou o exit e que toma o mesmo
  `claim` atômico (`mkdir`) do runner: quem chega primeiro decide, então um exit
  natural já gravado sempre vence o prazo. Ao vencer, o watchdog grava o marcador
  `.deadline` e a CPU dos processos vivos do grupo (soma de `ps`), mata o grupo do
  runner do MESMO modo que o cancelamento (TERM, 5 s, KILL, olhando todo membro
  que não seja zumbi) e fecha o job com 124 (`DEADLINE_EXCEEDED`), nunca 0. O
  runner que perde o claim espera o marcador e o fim do watchdog e também grava
  124. O daemon não lê nenhum pgid de arquivo da run. O prazo exige `setsid` ou
  `perl` para dar sessão própria ao watchdog: sem os dois o comando NÃO é
  iniciado (exit 126, com a causa), inclusive comando curto. Limites declarados:
  processo que abre outra sessão fica fora do grupo; o prazo é do ambiente do
  runner ou de um prefixo `RAVI_JOBS_DEADLINE_MS=<ms> <comando>` (0 desliga).

## Interruptores

| Variável | Efeito |
| --- | --- |
| `RAVI_JOBS_DETACH=0` | o wrapper roda o comando sem destacar nada |
| `RAVI_JOBS_DETACH_AFTER_MS` | limiar em ms (piso 200) |
| `RAVI_JOBS_DEADLINE_MS` | prazo do job em ms (0 desliga); o agente pode prefixar o comando: `RAVI_JOBS_DEADLINE_MS=<ms> <comando>` |
| `RAVI_JOBS_WRAP=0` | volta à promoção antiga, por sintaxe |
| `RAVI_JOBS_PROMOTE=0` | não reescreve nada |
