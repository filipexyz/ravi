#!/bin/sh
###
# ravi-jobs-exec — executa um comando e o destaca como job quando passa do limiar.
#
# Gerado por Ravi (`ravi jobs`). Não editar: a próxima geração sobrescreve.
#
# Por que existe: o turno ficava preso em qualquer comando longo que não se
# declarasse longo. A decisão de destacar era tomada antes do comando rodar, por
# sintaxe (`timeout` alto, `sleep`, `nohup ... & wait`), então `bun test`,
# `docker build`, deploy e `gh run watch` continuavam dentro do turno enquanto a
# sessão parecia morta do outro lado.
#
# Aqui a decisão é tomada pelo relógio, enquanto o comando roda:
#
#   - abaixo do limiar: mesma saída e mesmo exit code de rodar o comando solto;
#   - acima do limiar: registra o job, imprime o handle e sai 0. O comando segue
#     vivo em sessão própria (setsid), fora do grupo de processos do provider, e
#     o desfecho volta para a sessão pelo runner de jobs quando termina.
#
# Contrato:
#   ravi-jobs-exec [--session S] [--agent A] -- <comando>
#   ravi-jobs-exec --__runner <comando> <log> <exit> <detach> <job_file>   (interno)
#   ravi-jobs-exec --__watchdog <runner_pid> <exit> <detach> <job_file> <prazo_ms> <espera_ms>   (interno: prazo)
###

set -u

RAVI_CLI_BIN='@@CLI_BIN@@'
RAVI_CLI_ARG='@@CLI_ARG@@'
# Flags de guarda do Bun (vazio quando o CLI não é Bun): o script roda no cwd do turno, que um turno retido escreve.
RAVI_CLI_FLAGS='@@CLI_FLAGS@@'
DETACH_AFTER_MS_DEFAULT=@@DETACH_AFTER_MS@@
DEADLINE_MS_DEFAULT=@@DEADLINE_MS@@

# Um lugar só para chamar o CLI: `ravi jobs register|finish`.
# RAVI_JOBS_CLI (multi-palavra) existe para teste e para operador trocar o CLI.
run_cli() {
  if [ -n "${RAVI_JOBS_CLI:-}" ]; then
    # shellcheck disable=SC2086
    ${RAVI_JOBS_CLI} "$@"
  elif [ -n "$RAVI_CLI_ARG" ]; then
    # shellcheck disable=SC2086
    "$RAVI_CLI_BIN" $RAVI_CLI_FLAGS "$RAVI_CLI_ARG" "$@"
  else
    "$RAVI_CLI_BIN" "$@"
  fi
}

# ------------------------------------------------------------------ watchdog (interno)
#
# Prazo de relógio do job destacado. Vive num processo SEPARADO do runner e do grupo
# dele (sessão própria), então sobrevive ao KILL do grupo do comando. Só age se o
# runner ainda não gravou o exit; toma o `claim` (mkdir atômico) junto com o runner,
# então um exit natural já decidido sempre vence. Ao vencer, o prazo mata o grupo do
# runner do MESMO modo que o cancelamento (`ravi jobs kill`): TERM, depois KILL.

if [ "${1:-}" = "--__watchdog" ]; then
  shift
  wd_runner_pid=${1:-0}
  wd_exit=${2:-/dev/null}
  wd_detach=${3:-/dev/null}
  wd_job_file=${4:-/dev/null}
  wd_deadline_ms=${5:-0}
  wd_left_ms=${6:-0}

  # O pid só vale como runner desta run se a linha de comando dele for a do runner com o
  # arquivo de exit desta run (`--__runner ... <exit> ...`). `kill -0` não basta: com o pid
  # reusado por outro líder de grupo, o watchdog mataria um grupo ALHEIO. Na dúvida (`ps`
  # sem saída, linha diferente), não é o runner e o watchdog NÃO sinaliza nada.
  wd_runner_ok() {
    wd_runner_cmd=$(ps -ww -o command= -p "$wd_runner_pid" 2>/dev/null) || return 1
    case "$wd_runner_cmd" in
      *" --__runner "*" $wd_exit "*) return 0 ;;
    esac
    return 1
  }

  wd_group_alive() {
    # Falha de `ps` não é "grupo vazio": na dúvida o grupo conta como vivo.
    # O runner (pid == pgid) não conta: ele espera o fim do watchdog; contam os membros do comando.
    wd_scan=$(ps -A -o pid= -o pgid= -o stat= 2>/dev/null) || return 0
    printf '%s\n' "$wd_scan" | awk -v g="$wd_runner_pid" '$2 == g && $1 != g && $3 !~ /^Z/ { f = 1 } END { exit !f }'
  }

  # Holder: quando o comando principal volta e sobra processo no grupo (`cmd &`, `( ... ) &`), o
  # runner deixa no grupo um `--__holder <exit desta run>` até as sobras acabarem. Enquanto ele
  # vive, o id do grupo não pode ser reusado, e a linha de comando dele (com o exit DESTA run, no
  # mesmo pgid) prova que o grupo ainda é o desta run. Sem holder provado (ou `ps` falhando), o
  # watchdog NÃO sinaliza nada: deixar a sobra viver é melhor que atingir um grupo alheio.
  wd_holder_ok() {
    wd_hscan=$(ps -A -ww -o pgid= -o stat= -o command= 2>/dev/null) || return 1
    printf '%s\n' "$wd_hscan" | awk -v g="$wd_runner_pid" -v want=" --__holder $wd_exit" '
      $1 == g && $2 !~ /^Z/ { n = length(want); if (length($0) >= n && substr($0, length($0) - n + 1) == want) f = 1 }
      END { exit !f }'
  }
  # Sobras vivas do grupo fora o runner, o holder e os filhos diretos do holder (a instrumentação
  # dele). Falha de `ps` conta como "vivas": só prolonga a espera, a decisão de sinalizar exige
  # o holder provado.
  wd_others_alive() {
    wd_oscan=$(ps -A -ww -o pid= -o ppid= -o pgid= -o stat= -o command= 2>/dev/null) || return 0
    printf '%s\n' "$wd_oscan" | awk -v g="$wd_runner_pid" -v want=" --__holder $wd_exit" '
      { pid[NR] = $1; pp[NR] = $2; pg[NR] = $3; st[NR] = $4; n = length(want)
        if ($3 == g && length($0) >= n && substr($0, length($0) - n + 1) == want) h = $1 }
      END { for (i = 1; i <= NR; i++) if (pp[i] == h) hk[pid[i]] = 1
            for (i = 1; i <= NR; i++) if (pg[i] == g && st[i] !~ /^Z/ && pid[i] != g && pid[i] != h && pp[i] != h && !(pp[i] in hk)) f = 1; exit !f }'
  }

  # O runtime (Claude, pi) que pediu esta chamada ainda vive? O daemon mantém
  # `<estado>/runtime-trees/<token>` enquanto ele vive (src/runtime/runtime-tree.ts) e o
  # apaga quando ele termina, por qualquer motivo. Token fora do formato do daemon (`rt_` + 32
  # hex), estado relativo ou diretório de marcas ausente: não há como saber, conta como vivo
  # (só o prazo vale), nunca como encerrado.
  wd_tree_token=${RAVI_RUNTIME_TREE:-}
  wd_tree_suffix=${wd_tree_token#rt_}
  case "$wd_tree_token" in rt_*) ;; *) wd_tree_token='' ;; esac
  case "$wd_tree_suffix" in ????????????????????????????????) ;; *) wd_tree_token='' ;; esac
  case "$wd_tree_suffix" in *[!0-9a-f]*) wd_tree_token='' ;; esac
  wd_state=${RAVI_STATE_DIR:-${HOME:-}/.ravi}
  case "$wd_state" in /*) ;; *) wd_tree_token='' ;; esac
  wd_tree_dir=$wd_state/runtime-trees
  wd_runtime_gone() {
    [ -n "$wd_tree_token" ] || return 1
    [ -d "$wd_tree_dir" ] || return 1
    [ ! -e "$wd_tree_dir/$wd_tree_token" ]
  }

  # Fim do runtime x destaque como job: decide quem cria `<run>/fate` primeiro (mkdir atômico).
  # O wrapper cria antes de publicar o destaque; o watchdog, antes de encerrar por fim de runtime.
  # Diretório da run já removido = o wrapper voltou sem destacar (a chamada não é job).
  wd_rundir=${wd_exit%/*}
  # Quem toma o `fate` grava o próprio pid em `fate/owner`: um watchdog que se reinicia (mesmo pid,
  # `exec`) depois de não conseguir sinalizar reconhece o `fate` como seu.
  wd_take_fate() {
    if mkdir "$wd_rundir/fate" 2>/dev/null; then
      printf '%s\n' "$$" >"$wd_rundir/fate/owner" 2>/dev/null
      return 0
    fi
    [ "$(cat "$wd_rundir/fate/owner" 2>/dev/null)" = "$$" ] && return 0
    [ -d "$wd_rundir" ] && return 1
    return 0
  }

  # Registro de cada grupo encerrado: uma linha em `<estado>/jobs/reaped.log` (0600) com motivo,
  # grupo, run, sessão e `pid:executável` dos membros (o executável: `ucomm` no macOS, `/proc/<pid>/exe`
  # no Linux; `comm` é o nome que o processo pode reescrever). Nunca argv nem texto do comando: ali pode
  # haver segredo.
  wd_reaped_log=$wd_state/jobs/reaped.log
  wd_record_reap() {
    case "$wd_state" in /*) ;; *) return 0 ;; esac
    if [ -e /proc/self/exe ]; then
      # Linux: `comm`/`ucomm` é o nome que o processo pode trocar; o executável real é /proc/<pid>/exe.
      wd_members=$(ps -A -o pgid= -o pid= 2>/dev/null | awk -v g="$wd_runner_pid" '$1 == g { print $2 }' | while read -r wd_mpid; do
        wd_mexe=$(readlink "/proc/$wd_mpid/exe" 2>/dev/null)
        printf '%s:%s ' "$wd_mpid" "${wd_mexe##*/}"
      done)
    else
      wd_members=$(ps -A -o pgid= -o pid= -o ucomm= 2>/dev/null | awk -v g="$wd_runner_pid" '$1 == g { n = split($3, p, "/"); printf "%s:%s ", $2, p[n] }')
    fi
    (
      umask 077
      mkdir -p "${wd_reaped_log%/*}" 2>/dev/null
      printf '%s reason=%s pgid=%s run=%s session=%s members=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$wd_runner_pid" "${wd_rundir##*/}" "${RAVI_SESSION_NAME:-}" "$wd_members" >>"$wd_reaped_log"
    ) 2>/dev/null
  }

  # Encerra as sobras de uma chamada cujo comando principal já voltou. Cada sinal exige o holder
  # provado no instante: TERM ao grupo, até 5 s, KILL se ainda sobrou alguém.
  wd_end_held() {
    wd_holder_ok || exit 0
    wd_record_reap "leftover_$wd_reason"
    wd_holder_ok || exit 0
    kill -s TERM -- "-$wd_runner_pid" 2>/dev/null || exit 0
    wd_start=$(date +%s)
    while wd_others_alive && [ $(($(date +%s) - wd_start)) -lt 5 ]; do
      sleep 0.2
    done
    if wd_others_alive && wd_holder_ok; then
      kill -s KILL -- "-$wd_runner_pid" 2>/dev/null
    fi
    exit 0
  }
  # Fim do runtime sem conseguir provar nem sinalizar (um `ps` instável): o watchdog não sai, porque
  # com o `fate` tomado o wrapper não destaca mais a chamada e ela ficaria sem prazo. Recomeça (mesmo
  # pid, `exec`) com o tempo que resta. Fora do fim de runtime, sai como antes.
  wd_retry_or_exit() {
    if [ "$wd_reason" = runtime_ended ] && [ "$wd_left_ms" -gt 0 ]; then
      sleep 2
      exec "$0" --__watchdog "$wd_runner_pid" "$wd_exit" "$wd_detach" "$wd_job_file" "$wd_deadline_ms" "$wd_left_ms"
    fi
    exit 0
  }
  # O comando principal já voltou: espera o runner terminar de fechar (ele deixa o holder quando
  # sobra processo) e só age sobre o holder provado. Se nada prova que o comando voltou (exit não
  # gravado, run viva, sem holder), a leitura anterior foi instável: tenta de novo ou sai.
  wd_after_main() {
    i=0
    while wd_runner_ok && [ "$i" -lt 50 ]; do
      sleep 0.2
      i=$((i + 1))
    done
    if [ ! -s "$wd_exit" ] && [ -d "$wd_rundir" ] && ! wd_holder_ok; then
      wd_retry_or_exit
    fi
    wd_end_held
  }

  # Espera o prazo em fatias de 2 s. A cada fatia:
  # - o runtime dono da chamada terminou e a chamada não virou job: encerra agora (05/12: um
  #   `bun test` girou 5h45 depois de o runtime que o lançou ter acabado);
  # - nem runner nem holder provados: nada a vigiar.
  wd_reason=deadline
  wd_job=0
  wd_sleep=''
  trap 'kill "$wd_sleep" 2>/dev/null; exit 0' TERM
  while [ "$wd_left_ms" -gt 0 ]; do
    wd_slice=2000
    [ "$wd_left_ms" -lt 2000 ] && wd_slice=$wd_left_ms
    sleep "$(printf '%d.%03d' $((wd_slice / 1000)) $((wd_slice % 1000)))" &
    wd_sleep=$!
    wait "$wd_sleep" 2>/dev/null || exit 0
    wd_left_ms=$((wd_left_ms - wd_slice))
    if [ "$wd_job" = 0 ] && wd_runtime_gone; then
      if wd_take_fate; then
        wd_reason=runtime_ended
        break
      fi
      # O wrapper destacou primeiro: é um job, que só segue o próprio prazo.
      wd_job=1
    fi
    wd_runner_ok || wd_holder_ok || exit 0
  done

  if [ -s "$wd_exit" ] || ! wd_runner_ok; then
    wd_after_main
  fi

  # O prazo só vale com PROVA POSITIVA de que o comando está vivo neste instante: o pid
  # publicado pelo runner existe, não é zumbi, é filho do runner e está no grupo dele. Falha
  # de `ps`, pid ausente ou qualquer dúvida = inconclusivo: o watchdog NÃO age (nem mata, nem
  # declara 124) e deixa o runner fechar com o exit real do comando.
  wd_cmd_alive() {
    wd_cp=$(cat "$wd_exit.cmdpid" 2>/dev/null) || return 1
    case "$wd_cp" in '' | *[!0-9]*) return 1 ;; esac
    wd_row=$(ps -o stat= -o ppid= -o pgid= -p "$wd_cp" 2>/dev/null) || return 1
    case "$wd_row" in '') return 1 ;; esac
    set -- $wd_row
    case "$1" in Z* | '') return 1 ;; esac
    [ "${2:-}" = "$wd_runner_pid" ] && [ "${3:-}" = "$wd_runner_pid" ] || return 1
    kill -s 0 "$wd_cp" 2>/dev/null
  }
  wd_cmd_alive || wd_after_main
  mkdir "$wd_exit.claim" 2>/dev/null || wd_after_main
  # Prova de novo logo depois de tomar o claim: se o comando saiu neste intervalo, devolve o
  # claim e deixa o exit natural valer.
  if ! wd_cmd_alive; then
    rmdir "$wd_exit.claim" 2>/dev/null
    wd_after_main
  fi
  # CPU dos processos vivos do grupo no instante do prazo (soma de `ps time`; `d-hh:mm:ss` conta os dias).
  ps -A -o pgid= -o time= 2>/dev/null | awk -v g="$wd_runner_pid" '$1 == g { v = $2; days = 0; if (index(v, "-")) { split(v, d, "-"); days = d[1]; v = d[2] } n = split(v, a, ":"); s = 0; for (i = 1; i <= n; i++) s = s * 60 + a[i]; t += days * 86400 + s } END { printf "%.2f\n", t }' >"$wd_exit.cpu" 2>/dev/null

  # O marcador (que o runner lê como "o prazo venceu") só é publicado DEPOIS de o TERM ter sido
  # entregue ao grupo: se a identidade do runner não se confirma ou o sinal falha, nada é
  # publicado, o claim volta e o exit natural do comando vale (como no dev).
  if ! wd_runner_ok || ! kill -s TERM -- "-$wd_runner_pid" 2>/dev/null; then
    rm -f "$wd_exit.cpu" 2>/dev/null
    rmdir "$wd_exit.claim" 2>/dev/null
    wd_retry_or_exit
  fi
  # Prazo: `.deadline` (exit 124). Runtime encerrado: `.runtime_ended` (exit 143) e uma linha no registro.
  if [ "$wd_reason" = runtime_ended ]; then
    wd_code=143
    printf '%s\n' 1 >"$wd_exit.runtime_ended" 2>/dev/null
    wd_record_reap runtime_ended
  else
    wd_code=124
    printf '%s\n' "$wd_deadline_ms" >"$wd_exit.deadline" 2>/dev/null
  fi
  wd_start=$(date +%s)
  while wd_group_alive && [ $(($(date +%s) - wd_start)) -lt 5 ]; do
    sleep 0.2
  done
  # O KILL só vai se o runner ainda é o desta run (o grupo é o nosso); sem ele, o grupo pode ter
  # sido reusado por outro processo.
  if wd_group_alive && { wd_runner_ok || wd_holder_ok; }; then
    kill -s KILL -- "-$wd_runner_pid" 2>/dev/null
    wd_start=$(date +%s)
    while wd_group_alive && [ $(($(date +%s) - wd_start)) -lt 3 ]; do
      sleep 0.2
    done
  fi
  # Sobrou membro vivo (KILL falhou ou foi pulado por dúvida de identidade): fica registrado.
  wd_group_alive && printf '%s\n' 1 >"$wd_exit.survivors" 2>/dev/null

  # O runner pode ter morrido no KILL sem gravar o exit: o watchdog fecha o job (124 prazo, 143 runtime encerrado).
  printf '%s\n' "$wd_code" >"$wd_exit.part" 2>/dev/null &&
    mv "$wd_exit.part" "$wd_exit" 2>/dev/null
  if [ -e "$wd_detach" ]; then
    wd_job_id=$(cat "$wd_job_file" 2>/dev/null || true)
    if [ -n "$wd_job_id" ]; then
      run_cli jobs finish --id "$wd_job_id" >/dev/null 2>&1 || true
    fi
  fi
  exit 0
fi

# ------------------------------------------------------------------ holder (interno)
#
# Fica no grupo do runner enquanto sobrar processo do comando (`cmd &`, `( ... ) &`) depois
# que o comando principal voltou. Reserva o id do grupo (enquanto um membro vive, o id não volta
# a ser de outro processo) e, pela linha de comando com o exit desta run, prova ao watchdog que o
# grupo é o desta run. Ignora TERM: o watchdog só escala a KILL com ele provado; sai sozinho
# quando as sobras acabam.

if [ "${1:-}" = "--__holder" ]; then
  trap '' TERM HUP INT
  holder_group=$(ps -o pgid= -p "$$" 2>/dev/null | tr -d ' ')
  case "$holder_group" in '' | *[!0-9]*) exit 0 ;; esac
  while :; do
    if holder_scan=$(ps -A -o pid= -o ppid= -o pgid= -o stat= 2>/dev/null); then
      printf '%s\n' "$holder_scan" | awk -v g="$holder_group" -v me="$$" '{ pid[NR] = $1; pp[NR] = $2; pg[NR] = $3; st[NR] = $4; if ($2 == me) mine[$1] = 1 }
        END { for (i = 1; i <= NR; i++) if (pg[i] == g && st[i] !~ /^Z/ && pid[i] != g && pid[i] != me && pp[i] != me && !(pp[i] in mine)) f = 1; exit !f }' || exit 0
    fi
    sleep 1
  done
fi

# ------------------------------------------------------------------ runner (interno)
#
# Este é o processo que é pai do comando de verdade. Ele é o único que sabe o
# código de saída, e é ele que continua vivo depois que o wrapper desiste.

if [ "${1:-}" = "--__runner" ]; then
  shift
  runner_command=${1:-}
  runner_log=${2:-/dev/null}
  runner_exit=${3:-/dev/null}
  runner_detach=${4:-/dev/null}
  runner_job_file=${5:-/dev/null}
  runner_pid_file=${6:-/dev/null}

  # Este shell é quem o job deve registrar como pid.
  #
  # `$!` no wrapper é o subshell de `start_runner`, que sai assim que a função
  # termina; o runner de verdade é neto dele. Registrar o pid do subshell faria um
  # `ravi jobs kill` sinalizar um processo morto e o comando destacado continuar
  # vivo — órfão que ninguém mais alcança. Então o runner publica o próprio pid.
  printf '%s\n' "$$" >"$runner_pid_file.part" 2>/dev/null &&
    mv "$runner_pid_file.part" "$runner_pid_file" 2>/dev/null

  # stdin fechado: comando longo não pode ficar esperando terminal.
  #
  # O trap importa: quando o job é encerrado, o sinal vai para o grupo inteiro,
  # este shell incluído. Sem capturar, ele morreria antes de escrever o estado e
  # o desfecho ficaria "killed" sem exit code — justamente o código que o Ravi
  # usa para contar o que aconteceu. Capturado, ele espera o filho terminar e
  # grava `128 + n`, que é o código que o próprio shell reportaria.
  runner_signal=0
  trap 'runner_signal=143' TERM
  trap 'runner_signal=130' INT

  # Prazo de relógio: comando preso (laço sem saída, espera que nunca termina) não
  # pode ocupar CPU e uma vaga para sempre. `RAVI_JOBS_DEADLINE_MS=0` desliga. O prazo
  # conta a partir do limiar de destaque (exportado pelo wrapper), que é somado, para
  # um prazo curto não matar o caminho síncrono.
  deadline_ms=${RAVI_JOBS_DEADLINE_MS:-$DEADLINE_MS_DEFAULT}
  # O agente só alcança o comando, não o ambiente do runner: um prefixo
  # `RAVI_JOBS_DEADLINE_MS=<ms> <comando>` troca o prazo deste job (0 desliga).
  case "$runner_command" in
    RAVI_JOBS_DEADLINE_MS=[0-9]*\ *)
      deadline_prefix=${runner_command%% *}
      deadline_ms=${deadline_prefix#RAVI_JOBS_DEADLINE_MS=}
      ;;
  esac
  case "$deadline_ms" in
    '' | *[!0-9]*) deadline_ms=$DEADLINE_MS_DEFAULT ;;
  esac
  # `0080` é decimal, não octal: tira os zeros à esquerda (a aritmética leria octal).
  while case "$deadline_ms" in 0?*) true ;; *) false ;; esac; do
    deadline_ms=${deadline_ms#0}
  done
  # Teto de 30 dias: um valor maior vira o teto, nunca o padrão de 30 min.
  case "$deadline_ms" in
    ???????????*) deadline_ms=2592000000 ;;
  esac
  [ "$deadline_ms" -gt 2592000000 ] 2>/dev/null && deadline_ms=2592000000
  detach_elapsed_ms=${RAVI_JOBS_DETACH_ELAPSED_MS:-0}
  case "$detach_elapsed_ms" in
    '' | *[!0-9]*) detach_elapsed_ms=0 ;;
  esac
  rm -rf "$runner_exit.claim" "$runner_exit.deadline" "$runner_exit.runtime_ended" "$runner_exit.survivors" "$runner_exit.cpu" "$runner_exit.cmdpid" 2>/dev/null

  # Membros vivos do grupo do runner além dele mesmo (não zumbis). Falha de `ps` conta como
  # "sobrou": o watchdog fica e decide com a prova dele.
  # Os filhos e netos do runner (o `ps` desta própria amostra, dentro da subshell) não contam: depois que o comando
  # principal foi colhido, o que sobra no grupo com outro pai é sobra do comando.
  runner_leftovers_alive() {
    runner_scan=$(ps -A -o pid= -o ppid= -o pgid= -o stat= 2>/dev/null) || return 0
    printf '%s\n' "$runner_scan" | awk -v g="$$" '{ pid[NR] = $1; pp[NR] = $2; pg[NR] = $3; st[NR] = $4; if ($2 == g) mine[$1] = 1 }
      END { for (i = 1; i <= NR; i++) if (pg[i] == g && st[i] !~ /^Z/ && pid[i] != g && pp[i] != g && !(pp[i] in mine)) f = 1; exit !f }'
  }

  wd_pid=''
  if [ "$deadline_ms" -gt 0 ] 2>/dev/null; then
    # O prazo só existe com um lançador que dê sessão própria ao watchdog (setsid ou
    # perl): sem ele não há como supervisioná-lo fora do grupo que ele precisa matar,
    # e o comando NÃO é iniciado (falha com a causa).
    if ! command -v setsid >/dev/null 2>&1 && ! command -v perl >/dev/null 2>&1; then
      printf '%s\n' "ravi-jobs-exec: sem setsid nem perl: não há como supervisionar o prazo do comando, então ele não foi iniciado. Instale um dos dois ou rode com RAVI_JOBS_DEADLINE_MS=0." >&2
      printf '%s\n' 126 >"$runner_exit.part" 2>/dev/null && mv "$runner_exit.part" "$runner_exit" 2>/dev/null
      if [ -e "$runner_detach" ]; then
        runner_job_id=$(cat "$runner_job_file" 2>/dev/null || true)
        [ -n "$runner_job_id" ] && run_cli jobs finish --id "$runner_job_id" >/dev/null 2>&1
      fi
      exit 126
    fi
  fi

  # O prazo depende de `ps -ww -o command= -p`: se ele não identifica este runner (BusyBox),
  # não dá para aplicar o prazo com segurança. Em vez de calar, o aviso vai para a saída e o
  # comando roda SEM prazo.
  if [ "$deadline_ms" -gt 0 ] 2>/dev/null; then
    self_cmd=$(ps -ww -o command= -p "$$" 2>/dev/null || true)
    case "$self_cmd" in
      *" --__runner "*) ;;
      *)
        printf '%s\n' "ravi-jobs-exec: aviso: o ps deste host não identifica o runner (-ww/-p), então o prazo de ${deadline_ms} ms NÃO será aplicado a este job." >&2
        deadline_ms=0
        ;;
    esac
  fi

  # O comando é filho direto do runner e seu pid é PUBLICADO (`<exit>.cmdpid`) antes de o
  # watchdog existir: o prazo só vale com prova positiva de que ESSE pid está vivo.
  sh -c "$runner_command" </dev/null &
  runner_cmd=$!
  printf '%s\n' "$runner_cmd" >"$runner_exit.cmdpid.part" 2>/dev/null &&
    mv "$runner_exit.cmdpid.part" "$runner_exit.cmdpid" 2>/dev/null

  if [ "$deadline_ms" -gt 0 ] 2>/dev/null; then
    total_ms=$((deadline_ms + detach_elapsed_ms))
    if command -v setsid >/dev/null 2>&1; then
      setsid "$0" --__watchdog "$$" "$runner_exit" "$runner_detach" "$runner_job_file" "$deadline_ms" "$total_ms" </dev/null >/dev/null 2>&1 &
    else
      perl -MPOSIX -e 'POSIX::setsid() >= 0 or exit 111; exec @ARGV or exit 127' -- \
        "$0" --__watchdog "$$" "$runner_exit" "$runner_detach" "$runner_job_file" "$deadline_ms" "$total_ms" </dev/null >/dev/null 2>&1 &
    fi
    wd_pid=$!
  fi

  # Espera o comando como o dev (em primeiro plano): TERM/INT capturado não interrompe a
  # espera, o runner só segue quando o comando termina de fato.
  wait "$runner_cmd"
  runner_code=$?
  while kill -s 0 "$runner_cmd" 2>/dev/null; do
    wait "$runner_cmd"
    runner_code=$?
  done
  [ "$runner_signal" -ne 0 ] && runner_code=$runner_signal

  # Disputa do desfecho com o prazo: quem toma o `claim` decide. Se o prazo ganhou
  # (ou está decidindo agora), o runner espera o marcador e o fim do watchdog, e o
  # desfecho é 124; se o runner ganhou, o watchdog nunca age.
  runner_hold=0
  if [ -n "$wd_pid" ]; then
    if mkdir "$runner_exit.claim" 2>/dev/null; then
      # O comando principal saiu. Se ficou processo no grupo (`( ... ) &`, `cmd &`), o watchdog
      # segue vigiando essas sobras até o prazo ou o fim do runtime; senão, não há o que vigiar.
      if runner_leftovers_alive; then
        runner_hold=1
        rmdir "$runner_exit.claim" 2>/dev/null
      else
        kill "$wd_pid" 2>/dev/null
      fi
    else
      i=0
      while [ ! -s "$runner_exit.deadline" ] && [ ! -s "$runner_exit.runtime_ended" ] && [ "$i" -lt 10 ]; do
        sleep 0.2
        i=$((i + 1))
      done
      if [ -s "$runner_exit.deadline" ]; then
        wait "$wd_pid" 2>/dev/null
        runner_code=124
      elif [ -s "$runner_exit.runtime_ended" ]; then
        wait "$wd_pid" 2>/dev/null
        runner_code=143
      elif runner_leftovers_alive; then
        # O watchdog devolveu o claim (o comando saiu no instante do prazo): ele segue com as sobras.
        runner_hold=1
      else
        kill "$wd_pid" 2>/dev/null
      fi
    fi
  fi
  # Sobrou processo no grupo: o holder fica nele até as sobras acabarem (ou o watchdog encerrar o
  # grupo). Ele reserva o id do grupo e prova ao watchdog que o grupo ainda é desta run; o runner
  # pode sair e devolver o desfecho do comando principal sem esperar as sobras.
  if [ "$runner_hold" = 1 ]; then
    "$0" --__holder "$runner_exit" </dev/null >/dev/null 2>&1 &
  fi

  # Escrita atômica: quem lê o estado nunca pega um arquivo pela metade.
  printf '%s\n' "$runner_code" >"$runner_exit.part" 2>/dev/null &&
    mv "$runner_exit.part" "$runner_exit" 2>/dev/null

  # Se o wrapper já se comprometeu com o job, este é o processo que avisa o Ravi.
  if [ -e "$runner_detach" ]; then
    runner_job_id=$(cat "$runner_job_file" 2>/dev/null || true)
    if [ -n "$runner_job_id" ]; then
      run_cli jobs finish --id "$runner_job_id" >/dev/null 2>&1 || true
    fi
  fi

  exit "$runner_code"
fi

# ------------------------------------------------------------------ wrapper (turno)

session=''
agent=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session)
      [ "$#" -ge 2 ] || break
      session=$2
      shift 2
      ;;
    --agent)
      [ "$#" -ge 2 ] || break
      agent=$2
      shift 2
      ;;
    --)
      shift
      break
      ;;
    *)
      break
      ;;
  esac
done

if [ "$#" -eq 0 ]; then
  echo "ravi-jobs-exec: nenhum comando para rodar" >&2
  exit 2
fi

if [ "$#" -eq 1 ]; then
  command_text=$1
else
  command_text=$*
fi

if [ -z "$command_text" ]; then
  echo "ravi-jobs-exec: comando vazio" >&2
  exit 2
fi

# Quem chama pode não passar --session/--agent (caminho pi, sem hooks): o env do
# processo do provider já carrega a sessão que precisa receber o desfecho.
[ -n "$session" ] || session=${RAVI_SESSION_NAME:-}
[ -n "$agent" ] || agent=${RAVI_AGENT_ID:-}

# Desligado explicitamente: roda como se o wrapper não existisse.
if [ "${RAVI_JOBS_DETACH:-1}" = "0" ]; then
  exec sh -c "$command_text"
fi

detach_after_ms=${RAVI_JOBS_DETACH_AFTER_MS:-$DETACH_AFTER_MS_DEFAULT}
case "$detach_after_ms" in
  '' | *[!0-9]*) detach_after_ms=$DETACH_AFTER_MS_DEFAULT ;;
esac
[ "$detach_after_ms" -ge 200 ] 2>/dev/null || detach_after_ms=200
# O runner soma o limiar de destaque ao prazo: o prazo conta a partir do destaque.
export RAVI_JOBS_DETACH_ELAPSED_MS=$detach_after_ms
threshold=$(printf '%d.%03d' $((detach_after_ms / 1000)) $((detach_after_ms % 1000)))

state_root=${RAVI_STATE_DIR:-${HOME:-/tmp}/.ravi}
run_dir=$state_root/jobs/runs/run_$$_$(date +%s)
if ! mkdir -p "$run_dir" 2>/dev/null; then
  # Sem lugar para registrar o estado, o wrapper não tem como ser honesto.
  exec sh -c "$command_text"
fi
log=$run_dir/log
exit_file=$log.exit
detach_file=$run_dir/detach
job_file=$run_dir/job_id
pid_file=$run_dir/pid
: >"$log" 2>/dev/null || true

start_runner() {
  # setsid importa: abort do turno manda SIGKILL para o grupo de processos
  # inteiro do provider. Sem sessão própria, o comando morreria com o wrapper.
  if command -v setsid >/dev/null 2>&1; then
    setsid "$0" --__runner "$command_text" "$log" "$exit_file" "$detach_file" "$job_file" "$pid_file" </dev/null
  elif command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e 'POSIX::setsid() >= 0 or exit 111; exec @ARGV or exit 127' -- \
      "$0" --__runner "$command_text" "$log" "$exit_file" "$detach_file" "$job_file" "$pid_file" </dev/null
  else
    # Sem setsid nem perl este ramo só alcança quem roda com RAVI_JOBS_DEADLINE_MS=0:
    # com prazo (o padrão) o runner recusa e sai com 126 sem iniciar o comando. Sem
    # sessão própria o comando também não tem a garantia de sobreviver a um kill do
    # grupo (design/long-tool-detachment.md).
    "$0" --__runner "$command_text" "$log" "$exit_file" "$detach_file" "$job_file" "$pid_file" </dev/null
  fi
}

wrapper_pid=$$
timer_pid=''
timed_out=0
trap 'timed_out=1' USR1

start_timer() {
  (
    trap 'kill "${timer_sleep:-}" 2>/dev/null; exit 0' TERM
    sleep "$threshold" &
    timer_sleep=$!
    wait "$timer_sleep" 2>/dev/null
    kill -USR1 "$wrapper_pid" 2>/dev/null
  ) &
  timer_pid=$!
}

start_timer
start_runner >>"$log" 2>&1 &
child_pid=$!

# `wait` volta na hora quando o comando termina e também quando o timer interrompe.
wait "$child_pid"
status=$?
kill "$timer_pid" 2>/dev/null || true
timer_pid=''

if [ "$timed_out" -eq 0 ]; then
  # Caminho rápido: indistinguível de rodar o comando solto. O diretório de
  # execução é descartável: nenhum job aponta para ele.
  cat "$log" 2>/dev/null
  rm -rf "$run_dir" 2>/dev/null || true
  exit "$status"
fi

read_exit_file() {
  raw_exit=$(cat "$exit_file" 2>/dev/null || true)
  case "$raw_exit" in
    '' | *[!0-9]*) raw_exit=0 ;;
  esac
  printf '%s' "$raw_exit"
}

# O comando pode ter terminado entre o timer e este ponto. Então não há o que
# destacar: o resultado está no log e o exit code é o do comando.
if [ -s "$exit_file" ]; then
  # Lê o exit ANTES de apagar o diretório: depois de apagado, o arquivo some e a
  # leitura devolveria 0 (um 124 gravado viraria sucesso).
  natural_exit=$(read_exit_file)
  cat "$log" 2>/dev/null
  rm -rf "$run_dir" 2>/dev/null || true
  exit "$natural_exit"
fi

# Commit: daqui pra frente o comando vive fora do turno.
# Destaque x fim do runtime: quem cria `fate` primeiro decide (o watchdog faz o mesmo antes de
# encerrar a chamada por fim de runtime). Perdeu = o runtime acabou e a chamada está sendo
# encerrada: não vira job; o desfecho é o do runner.
# Só para teste (barreira determinística da corrida): espera o arquivo existir antes de decidir,
# no máximo 30 s. Sem a variável (todo uso real), nada muda.
if [ -n "${RAVI_JOBS_TEST_DETACH_BARRIER:-}" ]; then
  barrier_left=600
  while [ ! -e "$RAVI_JOBS_TEST_DETACH_BARRIER" ] && [ "$barrier_left" -gt 0 ]; do
    sleep 0.05
    barrier_left=$((barrier_left - 1))
  done
fi
if ! mkdir "$run_dir/fate" 2>/dev/null; then
  wait "$child_pid"
  status=$?
  [ -s "$exit_file" ] && status=$(read_exit_file)
  cat "$log" 2>/dev/null
  rm -rf "$run_dir" 2>/dev/null || true
  exit "$status"
fi
: >"$detach_file" 2>/dev/null || true
job_id=job_$(date +%s)_$$
printf '%s\n' "$job_id" >"$job_file" 2>/dev/null || true

# Pid do runner (ver o bloco interno). Sem ele, cai no `$!` do subshell: melhor
# um pid aproximado que nenhum, mas o normal é o arquivo já estar lá.
job_pid=$(cat "$pid_file" 2>/dev/null || true)
case "$job_pid" in
  '' | *[!0-9]*) job_pid=$child_pid ;;
esac

# Registra ANTES de sair: o agente só recebe um handle que existe de fato.
run_cli jobs register \
  --id "$job_id" \
  --pid "$job_pid" \
  --log "$log" \
  --command "$command_text" \
  --cwd "$PWD" \
  --session "$session" \
  --agent "$agent" \
  >>"$run_dir/register.log" 2>&1
register_status=$?

if [ -s "$exit_file" ]; then
  # Terminou durante o registro: o resultado é real e pertence a este turno.
  finished_code=$(read_exit_file)
  if [ "$register_status" -eq 0 ]; then
    run_cli jobs finish --id "$job_id" --exit "$finished_code" --silent >/dev/null 2>&1 || true
  fi
  cat "$log" 2>/dev/null
  exit "$finished_code"
fi

if [ "$register_status" -ne 0 ]; then
  # Não mentir: o processo está vivo, mas nenhum job existe para entregar nada.
  # O motivo vai junto: sem ele o agente não distingue recusa de falha do comando.
  register_reason=$(head -n 3 "$run_dir/register.log" 2>/dev/null | tr '\n' ' ' | cut -c1-300)
  cat <<EOF
[detached-untracked] o comando continua rodando, mas o job não foi registrado (exit $register_status).
  motivo: ${register_reason:-sem detalhe}
  log:    $log
  exit:   $exit_file (aparece quando o comando terminar)
  parar:  kill -TERM -$job_pid
O desfecho não volta para esta sessão automaticamente. Não repita o comando: leia o log e o exit.
EOF
  exit 1
fi

seconds=$(printf '%d' $((detach_after_ms / 1000)))
cat <<EOF
[detached] job $job_id — o comando passou de ${seconds}s e continua rodando fora do turno.
Você NÃO tem a saída dele neste retorno.
  log:   $log
  ver:   ravi jobs tail $job_id
  parar: ravi jobs kill $job_id
Não rode o mesmo comando de novo: o desfecho volta para esta sessão quando terminar, e o próximo passo que precisa da saída pertence ao turno seguinte.
Depois que este turno terminar, chamadas \`ravi\` de dentro do job só valem para uma lista curta de leituras e para o próprio job, por até 2 h; o resto é recusado e o job fecha como failed com o motivo.
EOF
exit 0
