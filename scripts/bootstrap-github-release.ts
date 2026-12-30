// Run only from an independently authenticated distribution of the bootstrap.
// This entry never calls a legacy updater or replaces an npm/Bun global install.
import { recoveryBroker } from "./bootstrap-env.js";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { activateFresh, bootstrapArgs, installationProcesses, launchEnv, recoveryInvocation } from "../src/distribution/lifecycle.js";
import { resolveAccountHome } from "../src/utils/account-home.js";
import { acquireUpdateSupervisorLock, managedRuntimeSnapshot, runManagedRuntimeCommand } from "../src/managed-runtime-rebind.js";
import { recoverInterrupted } from "../src/distribution/recovery.js";
import { getPm2Processes } from "../src/pm2.js";
import {
  approvalMatches,
  approvalToken,
  finish,
  legacyReturned,
  migratedPredecessor,
  pending,
  recoverable,
  requireIdle,
} from "../src/distribution/journal.js";
import {
  readUpdateSnapshot,
  storesChangedSinceSnapshot,
  updateSnapshotAside,
  updateSnapshotsDir,
} from "../src/update-snapshot.js";
import { check } from "../src/distribution/artifact.js";
import { choose, currentId, ReleaseStore } from "../src/distribution/releases.js";
import {
  firstHopRefusal,
  hostEligibilityProbe,
  pm2DaemonAlive,
  stateEnvFileSets,
} from "../src/distribution/first-hop-eligibility.js";
import { readHopSandbox, recordHopSandbox, recoverySandboxRefusal } from "../src/distribution/legacy-sandbox.js";
import { anchorGate, anchorPolicyFor } from "../src/distribution/anchor-notice.js";
import {
  bNotConfirmed,
  finishFirstHopRepair,
  pathRepairPending,
  repairUnconfirmedAfterMoveMessage,
} from "../src/distribution/first-hop-repair.js";
import { legacyTransaction } from "../src/distribution/legacy-transaction.js";
import {
  hostReferenceProbe,
  legacyPathReferences,
  legacyReferencesRefusal,
  legacyReferencesWarning,
} from "../src/distribution/legacy-references.js";
import { homedir } from "node:os";
import { getRaviStateDir } from "../src/utils/paths.js";
import {
  legacyPathLink,
  managedLauncher,
  recordedPathState,
  recordLegacyPath,
  relinkRecordedPath,
  settleFirstHopPath,
} from "../src/distribution/legacy-path.js";
import { probeChannelRunnerHealth } from "../src/channels/health.js";
import { natsConnectAuth } from "../src/nats-auth.js";
import type { RunnerProbe } from "../src/distribution/lifecycle.js";

// R is not an installed package, so the shared NATS client refuses any broker (isolation).
// The legacy runner probe gets its own connection to THIS installation's broker, chosen
// explicitly (state .env or environment; the default port only for the default state).
const RECOVER = "bun ravi-bootstrap.js --recover --execute";

// What the operator reads after a recovery of the first hop (Portuguese, the operators' language).
function legacyRecoveryMessage(
  pair: { from: string; to: string },
  store: ReleaseStore,
  outcome: Awaited<ReturnType<typeof recoverInterrupted>>,
  approved: boolean,
): string {
  const a = store.legacy(pair.from)?.version ?? "anterior";
  if (outcome.ok) {
    const aside = outcome.candidateDir ? ` O que a versão nova escreveu ficou guardado em ${outcome.candidateDir}.` : "";
    return `ravi: voltei para o Ravi ${a} (instalação global). Ele está no ar e nenhum dado foi apagado.${aside}`;
  }
  if (pending(store.stateDir)?.repair === "pm2-save")
    return (
      `ravi: o Ravi ${a} voltou e está no ar, mas o PM2 não salvou a lista que o traz de volta num reinício. ` +
      `A volta NÃO terminou. Rode de novo: ${RECOVER}. Não reinicie o computador antes disso.`
    );
  // B19: the transaction that motivated the refusal, pending or committed: the printed command is accepted.
  const tx = recoverable(store.stateDir);
  // R:78 (Codex, 4th re-read): never a bare flag; without a transaction there is nothing to approve.
  const accept = tx ? ` --accept-discard=${approvalToken(tx)}` : "";
  if (!approved && /wrote the state before it stopped/.test(outcome.message))
    return (
      "ravi: a versão nova escreveu nos bancos enquanto parava. Ela já foi PARADA; nada foi restaurado nem descartado, " +
      `e o Ravi ${a} NÃO foi iniciado sobre esses dados. Voltar ao Ravi ${a} descarta essas escritas (elas ficam ` +
      "guardadas ao lado, no destino que a prévia mostra). Veja o que muda com: bun ravi-bootstrap.js --recover. " +
      `Para aprovar a volta: ${RECOVER}${accept}`
    );
  if (!approved && /explicit approval/.test(outcome.message))
    return (
      `ravi: a atualização foi interrompida depois de a versão nova escrever nos bancos. Voltar ao Ravi ${a} ` +
      "descarta essas escritas (elas ficam guardadas ao lado, no destino que a prévia mostra; não são apagadas). " +
      `Nada foi mudado agora. Veja o que muda com: bun ravi-bootstrap.js --recover. Para aprovar a volta: ${RECOVER}${accept}`
    );
  return (
    // N37: the technical reason goes in the JSON's `detail`, not into the operator's sentence.
    "ravi: a recuperação não terminou. Nenhum dado foi apagado. " +
    `Rode de novo: ${RECOVER}${approved ? accept : ""}. Não rode "ravi daemon start", "ravi update" nem pm2 antes disso.`
  );
}

// N15: what an approval would discard, shown before it is given (Portuguese, the operators' language).
function legacyPreview(stateDir: string, tx: NonNullable<ReturnType<typeof recoverable>>, store: ReleaseStore): string {
  const a = store.legacy(tx.pair.from)!.version;
  const committedHop = !pending(stateDir);
  const lines = [
    committedHop
      ? `ravi: a migração para a versão nova TERMINOU; voltar ao Ravi ${a} agora é um retorno depois da confirmação.`
      : `ravi: há uma atualização interrompida da instalação global (Ravi ${a}), na fase "${tx.phase}".`,
  ];
  if (tx.phase === "restored" && tx.aStart) {
    // N28: A was already started by an earlier attempt: its own writes are not B's, nothing is compared.
    lines.push(
      `  Uma tentativa anterior já começou a iniciar o Ravi ${a} (ele pode não ter subido). A recuperação inicia o que ` +
        "faltar, confere, salva e conclui: nada é copiado, restaurado ou descartado.",
    );
  } else if (tx.snapshot) {
    try {
      const manifest = readUpdateSnapshot(stateDir, tx.snapshot.id);
      const changed = storesChangedSinceSnapshot(manifest);
      lines.push(`  Cópia dos bancos do Ravi ${a}: ${manifest.createdAt} (${manifest.id}).`);
      // N28: every destination the copy-back would use, per directory (another disk gets its own).
      const parents = [...new Set(manifest.stores.map((path) => dirname(path)))];
      const snapshotDevice = statSync(join(updateSnapshotsDir(stateDir), manifest.id)).dev;
      const destinations = [
        ...new Set(
          parents.map((parent) =>
            existsSync(parent) && statSync(parent).dev !== snapshotDevice
              ? updateSnapshotAside(stateDir, manifest, parent)
              : updateSnapshotAside(stateDir, manifest),
          ),
        ),
      ];
      lines.push(
        changed
          ? `  A versão nova escreveu depois disso (${changed}). Voltar descarta essas escritas; elas ficam em ${destinations.join(" e ")}.`
          : "  Os bancos estão iguais à cópia: a volta não descarta nada.",
      );
      lines.push(`  Diretórios dos bancos: ${parents.join(", ")}.`);
    } catch (cause) {
      lines.push(`  A cópia dos bancos não pôde ser lida (${(cause as Error).message}).`);
    }
  } else lines.push("  Nenhuma cópia dos bancos foi tirada: o Ravi parou antes de copiar, nada foi escrito pela versão nova.");
  lines.push(`  Para voltar: ${RECOVER}. Se for pedida aprovação: ${RECOVER} --accept-discard=${approvalToken(tx)}`);
  return lines.join("\n");
}

/** Nothing could be confirmed because PM2 could not be read (or its daemon is not running): nothing was decided. */
function unconfirmedMessage(pathRepair: boolean, why: string): string {
  return (
    (pathRepair
      ? 'ravi: a migração parou só na troca do "ravi" do PATH, e não consegui confirmar se a versão nova está no ar '
      : "ravi: não consegui confirmar o que está rodando ") +
    `(${why}). Nada foi mudado. Restabeleça o PM2 (rode "pm2 ping" e confira "pm2 jlist") e repita a prévia: ` +
    "bun ravi-bootstrap.js --recover"
  );
}

function recoveryRunnerProbe(state: string): RunnerProbe {
  const servers = recoveryBroker(process.env, state);
  return async ({ pid }) => {
    const { connect } = await import("nats");
    const auth = natsConnectAuth("cli", state);
    let nc: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      return await probeChannelRunnerHealth({
        pid,
        connect: async () => {
          nc = await connect({ servers, user: auth.user, pass: auth.pass, reconnect: false, ignoreClusterUpdates: true, timeout: 5_000 });
          return nc;
        },
      });
    } finally {
      await nc?.close().catch(() => {});
    }
  };
}

if (import.meta.main) {
  // N13: any error that escapes (lock, PM2 read, recovery) reaches the operator in Portuguese, with the
  // next step; the original reason follows for whoever debugs it.
  process.on("uncaughtException", (error) => {
    console.error(
      `ravi: o bootstrap parou com um erro e não fez mais nada depois desse ponto. Confira com "bun ravi-bootstrap.js --recover" ` +
        `(prévia, sem efeito) e, se houver uma atualização interrompida, rode ${RECOVER}. Detalhe: ${(error as Error).message}`,
    );
    process.exit(1);
  });
  const [selector, ...args] = process.argv.slice(2);
  // The account's home from the password database, looked up once (the only process before a refusal): the
  // anchor's home, and what the first hop compares HOME with (Bun's userInfo() can inherit HOME).
  const accountHome = selector === "--recover" || selector === "--next" || selector === "--stable" ? resolveAccountHome() : null;
  if (selector === "--recover" || selector === "--next" || selector === "--stable") {
    // B2 (3rd security re-read): the trust anchor's fingerprint, before any effect, for the operator to compare
    // with the one noted at key generation. An unreadable anchor (or one without a valid key) refuses --next
    // and --stable here; --recover only warns and goes on (the return to A never uses the anchor, B6).
    anchorGate(accountHome, anchorPolicyFor(selector));
  }
  if (selector === "--recover") {
    const flags = new Set(args.map((a) => (a.startsWith("--accept-discard") ? "--accept-discard" : a)));
    const acceptArg = args.find((a) => a.startsWith("--accept-discard"));
    check(
      flags.size === args.length &&
        args.every((a) => a === "--execute" || a === "--accept-discard" || /^--accept-discard=[a-f0-9]{8,64}$/.test(a)),
      "invalid recovery selector",
    );
    const stateDir = resolve(getRaviStateDir());
    const tx = recoverable(stateDir);
    const done = !tx ? legacyReturned(stateDir) : null;
    if (done) {
      // N14: a repeated recovery after a finished return confirms it instead of failing.
      console.error(`ravi: nada a recuperar: a volta para a instalação global já terminou em ${done.at}.`);
      process.exit(0);
    }
    // B6: the return to a recorded legacy A reads only local facts; the catalog is never loaded.
    const offline = ReleaseStore.recovery(stateDir);
    // B21: the modality is the journal's; a legacy journal without its local record refuses before any catalog.
    let legacyTx = false;
    try {
      legacyTx = Boolean(tx && legacyTransaction(stateDir, tx));
    } catch (cause) {
      console.error((cause as Error).message);
      process.exit(1);
    }
    if (tx && legacyTx) {
      const store = offline;
      // B1 (30/12): a return starts the legacy daemon again from THIS shell. It must have the IS_SANDBOX the hop
      // checked, or a root Ravi comes back without it; refused before any read of PM2, lock or write.
      const sandbox = recoverySandboxRefusal({
        uid: process.getuid?.() ?? -1,
        to: tx.pair.to,
        record: readHopSandbox(stateDir),
        stateEnvSets: stateEnvFileSets(stateDir, "IS_SANDBOX"),
        env: process.env,
      });
      if (sandbox) {
        console.error(sandbox);
        process.exit(1);
      }
      // First hop from a legacy global install: A predates protocol v3 and cannot recover
      // itself. This bootstrap (R) runs the recovery in-process, under the update lock, and is
      // idempotent: it acts only on the retained transaction and the processes it proves.
      if (!flags.has("--execute")) {
        const repair = pathRepairPending(stateDir);
        if (repair) {
          // B22: the preview says which way the recovery will TRY to go: finish B (B confirmed, only the PATH is
          // missing) or return to A (B not confirmed). N40: PM2 is read only when its daemon is alive (no `pm2 jlist`
          // that could start one), and an unreadable PM2 is "could not confirm", never a direction.
          let lost: string | null = null;
          let pm2Read: string | null = null;
          if (!pm2DaemonAlive(process.env.PM2_HOME || join(homedir(), ".pm2"))) pm2Read = "o PM2 deste usuário não está no ar";
          else
            try {
              lost = bNotConfirmed(stateDir, repair, getPm2Processes({ strict: true, once: true }), { bunPath: process.execPath, getProcesses: () => [] });
            } catch (cause) {
              // no-cause: an unreadable PM2 cannot confirm B; the preview says so.
              pm2Read = `não consegui ler o PM2 (${(cause as Error).message})`;
            }
          if (pm2Read) {
            console.error(unconfirmedMessage(true, pm2Read));
            console.log(JSON.stringify({ action: "unconfirmed", pair: repair.pair, phase: repair.phase, dryRun: true }));
            process.exit(3);
          }
          if (!lost) {
            console.error(
              `ravi: a migração parou só na troca do "ravi" do PATH e a versão nova está confirmada no ar. O próximo ` +
                `"${RECOVER}" TENTA CONCLUIR a migração (troca o "ravi" do PATH; se a troca falhar de novo, nada muda); ` +
                "nada é parado.",
            );
            console.log(JSON.stringify({ action: "finish-first-hop", pair: repair.pair, phase: repair.phase, dryRun: true }));
            process.exit(3);
          }
          console.error(
            `ravi: a migração parou só na troca do "ravi" do PATH, mas a versão nova não está confirmada no ar (${lost}). ` +
              `O próximo "${RECOVER}" TENTA VOLTAR para a instalação global (se a versão nova escreveu nos bancos, a ` +
              "volta pede a aprovação abaixo):",
          );
        }
        console.error(legacyPreview(stateDir, tx, store));
        console.log(JSON.stringify({ action: "recover-legacy-first-hop", pair: tx.pair, phase: tx.phase, dryRun: true }));
        process.exit(3);
      }
      if (acceptArg && !approvalMatches(tx, acceptArg)) {
        // N15: an approval names the transaction it was shown for; an old or bare one approves nothing.
        console.error(
          "ravi: esta aprovação não corresponde à atualização interrompida de agora (a aprovação muda a cada " +
            `transação). Nada foi mudado. Veja o que será descartado com: bun ravi-bootstrap.js --recover`,
        );
        process.exit(1);
      }
      // V8: like the preview, the execution never reads PM2 (a `pm2 jlist` could start an empty daemon) when this user's
      // PM2 daemon is not running: nothing is read, decided, locked or written.
      if (!pm2DaemonAlive(process.env.PM2_HOME || join(homedir(), ".pm2"))) {
        console.error(unconfirmedMessage(Boolean(pathRepairPending(stateDir)), "o PM2 deste usuário não está no ar"));
        process.exit(1);
      }
      const lock = acquireUpdateSupervisorLock(store.stateDir);
      try {
        if (pathRepairPending(stateDir)) {
          // B5/B22: B is active; only the PATH move is pending. Finish B (or accept a link the operator changed)
          // ONLY with B confirmed; the close consumes the mark. Without B confirmed, the transaction is recovered as
          // an ordinary interrupted one below (the return to A).
          const repaired = finishFirstHopRepair(stateDir, {
            getProcesses: () => getPm2Processes({ strict: true }),
            bunPath: process.execPath,
          });
          if (repaired.ok) {
            console.error(
              repaired.outcome === "changed"
                ? 'ravi: a migração foi concluída; o "ravi" do PATH foi mudado por você e ficou como está.'
                : 'ravi: a migração foi concluída: o "ravi" do PATH agora usa a versão nova.',
            );
            process.exit(0);
          }
          if (repaired.kind === "unconfirmed" && repaired.pathMayHaveMoved) {
            // The second read failed after the PATH move: nothing is decided, but the link may already point to B.
            console.error(repairUnconfirmedAfterMoveMessage(repaired.reason, RECOVER));
            process.exit(1);
          }
          if (repaired.kind === "unconfirmed") {
            // N40: without reading PM2 nothing is decided: no finish, no return.
            console.error(
              `ravi: não consegui ler o PM2 para confirmar a versão nova (${repaired.reason}). Nada foi mudado. ` +
                'Restabeleça o PM2 (rode "pm2 ping" e confira "pm2 jlist"), veja a prévia com "bun ravi-bootstrap.js --recover" ' +
                `e rode de novo: ${RECOVER}`,
            );
            process.exit(1);
          }
          if (repaired.kind === "path") {
            console.error(
              `ravi: a versão nova está no ar e confirmada, mas o comando "ravi" do PATH ainda não pôde ser trocado ` +
                `(${repaired.reason}). Nada foi parado. Corrija a causa (espaço, permissão) e rode de novo: ${RECOVER}`,
            );
            process.exit(1);
          }
          console.error(
            `ravi: a versão nova não está confirmada no ar (${repaired.reason}), então a migração não pode ser concluída. ` +
              "A recuperação segue como uma atualização interrompida: volta para a instalação global.",
          );
        }
        const outcome = await recoverInterrupted(store, tx, {
          getProcesses: () => getPm2Processes({ strict: true }),
          run: runManagedRuntimeCommand,
          bunPath: process.execPath,
          pidAlive: (pid) => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              // no-cause: a signal probe that fails means the process is gone.
              return false;
            }
          },
          env: { ...process.env, RAVI_STATE_DIR: store.stateDir },
          discardWritesApproved: Boolean(acceptArg && approvalMatches(tx, acceptArg)),
          runnerProbe: recoveryRunnerProbe(store.stateDir),
        });
        // N37: the operator's message (Portuguese) in `message`, the technical reason in its own field.
        const told = legacyRecoveryMessage(tx.pair, store, outcome, flags.has("--accept-discard"));
        console.log(JSON.stringify({ recovered: outcome.ok, message: told, ...(outcome.ok ? {} : { detail: outcome.message }) }));
        console.error(told);
        process.exit(outcome.ok ? 0 : 1);
      } finally {
        lock.release();
      }
    }
    check(!flags.has("--accept-discard"), "--accept-discard applies only to the first hop from a legacy install");
    const store = new ReleaseStore(stateDir);
    const command = recoveryInvocation(store, process.execPath, flags.has("--execute"));
    const result = spawnSync(process.execPath, command.args, { env: command.env, cwd: command.cwd, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  }
  const fresh = args[0] === "--fresh";
  const [execute, ...extra] = fresh ? args.slice(1) : args;
  check((selector === "--stable" || selector === "--next") && (!execute || execute === "--execute") &&
    !extra.length, "choose --stable or --next, with optional --fresh and --execute");
  const stateDir = resolve(getRaviStateDir());
  if (!fresh && !pending(stateDir) && !currentId(stateDir)) {
    // First hop: refused before ANY effect (no catalog read, staging, fetch, spawn or write).
    const refusal = firstHopRefusal(
      hostEligibilityProbe(
        stateDir,
        () => {
          try {
            // B15: one read, never retried, before the eligibility is decided.
            return getPm2Processes({ strict: true, once: true }).map((p) => ({
              name: p.name,
              execPath: p.execPath,
              args: p.args,
              status: p.status,
              pid: p.pid,
            }));
          } catch {
            // no-cause: an unreadable PM2 is reported as such by the refusal.
            return null;
          }
        },
        () => {
          const found = legacyPathLink();
          if (!found) return { resolved: null, writable: false };
          let writable = true;
          try {
            accessSync(dirname(found.link), constants.W_OK);
          } catch {
            // no-cause: a directory the user cannot write is reported by the refusal itself.
            writable = false;
          }
          let dir: { uid: number; openToOthers: boolean } | null = null;
          try {
            const info = statSync(dirname(found.link));
            dir = { uid: info.uid, openToOthers: Boolean(info.mode & 0o022) };
          } catch {
            // no-cause: an unreadable directory is refused for root by the eligibility itself.
          }
          return { resolved: found.resolved, writable, dir };
        },
        accountHome,
      ),
    );
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    // V2: callers of the legacy package by its absolute path would start the old Ravi on B's state.
    const scanned = legacyPathReferences(hostReferenceProbe(homedir()));
    const references = legacyReferencesRefusal(scanned);
    if (references) {
      console.error(references);
      process.exit(1);
    }
    const unchecked = legacyReferencesWarning(scanned);
    if (unchecked) console.error(unchecked);
  }
  const interrupted = pending(stateDir);
  let interruptedLegacy = false;
  try {
    interruptedLegacy = Boolean(interrupted && legacyTransaction(stateDir, interrupted));
  } catch (cause) {
    console.error((cause as Error).message);
    process.exit(1);
  }
  if (interrupted && interruptedLegacy) {
    // An interrupted first hop is resolved only by the recovery, never by a new update.
    console.error(
      "ravi: a atualização anterior foi interrompida e o Ravi pode estar parado. Nada foi apagado. " +
        'Veja com "bun ravi-bootstrap.js --recover" (prévia) o que a recuperação vai fazer (concluir a migração ou ' +
        `voltar à instalação global) e rode: ${RECOVER}`,
    );
    process.exit(1);
  }
  const store = new ReleaseStore(stateDir);
  const active = store.current();
  requireIdle(stateDir);
  check(!active || fresh || migratedPredecessor(stateDir, active.sha256), "already managed, use the active Ravi installation");
  const pin = choose(store.policy, undefined, { stable: selector === "--stable", next: selector === "--next" });
  if (!execute) {
    console.log(JSON.stringify({ action: "install-or-migrate", pin, stateDir, fresh, dryRun: true }));
    process.exitCode = 3;
  } else {
    const target = await store.stage(pin.sha256);
    const env = launchEnv(target, stateDir, process.execPath, process.env);
    const probe = () => {
      const result = spawnSync(process.execPath, ["--no-install", "--no-env-file", "--config=/dev/null",
        target.bundlePath, "--ravi-github-probe-v1", pin.sha256],
        { cwd: target.cwd, env, timeout: 30_000, encoding: "utf8" });
      return result.status === 0 && result.stdout.trim() === pin.sha256;
    };
    if (fresh) {
      const read = () => installationProcesses(store, true, Boolean(Bun.which("pm2")),
        () => getPm2Processes({ strict: true }), resolveAccountHome(), env);
      const lock = acquireUpdateSupervisorLock(stateDir);
      try {
        activateFresh(store, pin.sha256, read, probe, active?.sha256 ?? null);
        console.log(JSON.stringify({ active: pin, executable: resolve(store.base, "current/bin/ravi") }));
      } finally {
        lock.release();
      }
    } else {
      check(probe(), "release cannot perform authenticated migration");
      // Resolved before the hop: afterwards this PATH may already point elsewhere.
      const link = legacyPathLink();
      // Recorded now; the supervisor moves it once B is active, before the journal closes.
      if (link && !active) recordLegacyPath(stateDir, link);
      // B1: the IS_SANDBOX this hop checked, bound to its target, for a later recovery run by another process.
      if (!active) recordHopSandbox(stateDir, pin.sha256, process.env);
      if (!active) {
        // The hop stops A, copies its databases and starts B; meanwhile PM2's saved list has no Ravi.
        console.error(
          "ravi: o Ravi vai parar, copiar os bancos e subir a versão nova. " +
            "Não rode outros comandos ravi ou pm2 neste host durante a migração. " +
            `Se o computador reiniciar durante esta etapa, rode: ${RECOVER}`,
        );
      }
      // N14: a return recorded by an EARLIER attempt is not this attempt's outcome.
      const returnedBefore = legacyReturned(stateDir)?.nonce ?? null;
      const result = spawnSync(process.execPath, bootstrapArgs(target.bundlePath, pin.sha256, selector, "managed"),
        { cwd: target.cwd, env, stdio: "inherit" });
      if (result.error) throw result.error;
      if (!(result.status === 0 && currentId(stateDir) === pin.sha256)) {
        // N13: the effective result, said by what is on disk now, not by the child's exit alone.
        const back = legacyReturned(stateDir);
        console.error(
          pending(stateDir)?.pathPending
            ? 'ravi: a versão nova está no ar, mas o comando "ravi" do PATH não pôde ser trocado, então a migração NÃO ' +
                `foi concluída. Nada foi parado. Corrija a causa (espaço, permissão) e rode: ${RECOVER}`
            : pending(stateDir)
            ? "ravi: a migração NÃO terminou e o Ravi pode estar parado. Os bancos continuam guardados. " +
                `Rode: ${RECOVER}. Não inicie o daemon manualmente nem rode pm2 antes disso.`
            : back && back.pair.to === pin.sha256 && back.nonce !== returnedBefore
              ? `ravi: a versão nova não ficou de pé e o Ravi voltou sozinho para a instalação global (${back.at}). ` +
                "Nada foi perdido; a migração pode ser tentada de novo depois."
              : "ravi: a migração não foi confirmada. Confira com: ravi daemon status",
        );
        process.exit(1);
      }
      if (link) {
        // Idempotent repeat of the supervisor's move; "managed" is said only after reading where it resolves now.
        const settled = settleFirstHopPath(stateDir, (state) => {
          recordLegacyPath(state, link);
          return relinkRecordedPath(state);
        });
        const now = recordedPathState(stateDir);
        if (now === "managed") console.log(JSON.stringify({ path: link.link, now: "managed", previous: link.target }));
        else
          console.error(
            `ravi: a migração terminou, mas o comando "ravi" do PATH (${link.link}) não aponta para a versão nova` +
              (settled.ok ? " (foi mudado por você; não mexi)." : ` (${settled.reason}).`) +
              ` Use ${managedLauncher(stateDir)} ou corrija o link.`,
          );
      }
    }
  }
}
