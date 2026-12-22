/**
 * Setup Command - Wizard interativo para configurar o Ravi
 */

import { which } from "bun";
import * as readline from "node:readline";
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFileSync, execSync } from "node:child_process";
import { isStateNotReadyError } from "../../db/state-readiness.js";
import { pm2ReadEnv } from "../../pm2-env-allowlist.js";
import { tightenStateDirPermissions } from "../../security/state-dir-permissions.js";

import { getRaviStateDir } from "../../utils/paths.js";
import { currentId, releaseId, ReleaseStore } from "../../distribution/releases.js";
import { check } from "../../distribution/artifact.js";
import { requireIdle } from "../../distribution/journal.js";
import { setupDaemonArgs } from "../../distribution/lifecycle.js";
import { getPm2Processes } from "../../pm2.js";
import { confirmSetup, prepareSetupEnvironment } from "../../distribution/setup.js";
import { findRaviPackageRoot } from "../../managed-runtime.js";
import { getRuntimeBootObservation } from "../../runtime-process-identity.js";

const RAVI_DOT_DIR = getRaviStateDir();
function distributionSetup() {
  requireIdle(RAVI_DOT_DIR);
  if (!currentId(RAVI_DOT_DIR) && !releaseId(RAVI_DOT_DIR, findRaviPackageRoot(process.argv[1]))) return null;
  return setupDaemonArgs(new ReleaseStore(RAVI_DOT_DIR), process.argv[1], getRuntimeBootObservation());
}
const ENV_FILE = join(RAVI_DOT_DIR, ".env");

// ============================================================================
// ANSI helpers
// ============================================================================

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
};

const ok = `${c.green}✓${c.reset}`;
const warn = `${c.yellow}⚠${c.reset}`;
const bullet = `${c.gray}›${c.reset}`;
const arrow = `${c.cyan}❯${c.reset}`;

function heading(step: number, total: number, title: string, detail: string) {
  console.log();
  console.log(`  ${c.cyan}${c.bold}[${step}/${total}]${c.reset} ${c.bold}${title}${c.reset}`);
  console.log(`  ${c.gray}${detail}${c.reset}`);
  console.log();
}

function done(msg: string) {
  console.log(`    ${ok} ${msg}`);
}

function skip(msg: string) {
  console.log(`    ${c.gray}${msg} — já configurado${c.reset}`);
}

function warning(msg: string) {
  console.log(`    ${warn} ${c.yellow}${msg}${c.reset}`);
}

function info(msg: string) {
  console.log(`    ${c.gray}${msg}${c.reset}`);
}

// ============================================================================
// Prompt helpers
// ============================================================================

async function prompt(question: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    if (hidden) {
      process.stdout.write(question);
      let input = "";

      const onData = (char: Buffer) => {
        const c = char.toString();
        if (c === "\n" || c === "\r") {
          process.stdin.removeListener("data", onData);
          process.stdin.setRawMode?.(false);
          process.stdin.pause();
          console.log();
          rl.close();
          resolve(input);
        } else if (c === "\u0003") {
          process.exit(1);
        } else if (c === "\u007F" || c === "\b") {
          if (input.length > 0) {
            input = input.slice(0, -1);
          }
        } else {
          input += c;
        }
      };

      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      process.stdin.on("data", onData);
    } else {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
    }
  });
}

async function ask(label: string, opts?: { default?: string; hidden?: boolean }): Promise<string> {
  const def = opts?.default;
  const suffix = def ? ` ${c.gray}(${def})${c.reset}` : "";
  const answer = await prompt(`    ${arrow} ${label}${suffix} `, opts?.hidden);
  return answer.trim() || def || "";
}

async function choose(label: string, options: string[], defaultIdx = 0): Promise<string> {
  const optStr = options
    .map((o, i) => (i === defaultIdx ? `${c.white}${c.bold}${o}${c.reset}` : `${c.gray}${o}${c.reset}`))
    .join(`${c.gray}/${c.reset}`);
  const answer = await prompt(`    ${arrow} ${label} ${optStr} `);
  const trimmed = answer.trim().toLowerCase();
  if (!trimmed) return options[defaultIdx];
  const match = options.find((o) => o.toLowerCase() === trimmed);
  return match || options[defaultIdx];
}

// ============================================================================
// .env helpers
// ============================================================================

function parseEnvFile(path: string): Map<string, string> {
  const env = new Map<string, string>();
  if (!existsSync(path)) return env;

  const content = readFileSync(path, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key && value) {
      env.set(key, value);
    }
  }
  return env;
}

/** .env holds credentials: owner-only, even when it already existed with a looser mode. */
function restrictEnvFile(): void {
  try {
    chmodSync(ENV_FILE, 0o600);
  } catch {
    // best-effort (e.g. file owned by another user)
  }
}

function appendEnvKey(key: string, value: string): void {
  appendFileSync(ENV_FILE, `${key}=${value}\n`, { mode: 0o600 });
  restrictEnvFile();
}

// ============================================================================
// Wizard steps
// ============================================================================

async function stepOmni(): Promise<void> {
  heading(1, 5, "Omni Infrastructure", "nats-server + omni API via PM2");

  if (distributionSetup()) {
    check(which("pm2") && which("omni"), "setup requires pre-provisioned PM2 and Omni");
    done("PM2 e Omni encontrados. Verifique a infraestrutura antes de iniciar o daemon.");
    return;
  }
  // Check pm2
  let hasPm2 = false;
  try {
    execSync("which pm2", { stdio: "pipe" });
    hasPm2 = true;
    done("pm2 encontrado");
  } catch {
    info("Instalando pm2...");
    try {
      execSync("bun add -g pm2", { stdio: "pipe" });
      done("pm2 instalado");
      hasPm2 = true;
    } catch {
      warning("Falha ao instalar pm2 — instale manualmente: bun add -g pm2");
    }
  }

  // Check omni
  let hasOmni = false;
  try {
    execSync("which omni", { stdio: "pipe" });
    hasOmni = true;
    done("omni encontrado");
  } catch {
    info("Instalando omni...");
    try {
      execSync("bun add -g @automagik/omni", { stdio: "pipe" });
      done("omni instalado");
      hasOmni = true;
    } catch {
      warning("Falha ao instalar omni — instale manualmente: bun add -g @automagik/omni");
    }
  }

  if (!hasOmni || !hasPm2) {
    warning("Omni ou PM2 não disponíveis — configure manualmente depois");
    return;
  }

  // Check if omni is already healthy
  let healthy = false;
  try {
    const res = await fetch("http://127.0.0.1:8882/health", {
      signal: AbortSignal.timeout(3000),
    });
    healthy = res.status < 500;
  } catch {
    /* not running */
  }

  if (healthy) {
    done("omni API já rodando (porta 8882)");
    return;
  }

  // Check if omni is installed but stopped
  const omniConfigPath = join(homedir(), ".omni", "config.json");
  if (existsSync(omniConfigPath)) {
    info("omni instalado mas parado — iniciando...");
    try {
      execSync("omni start", { stdio: "inherit" });
      done("omni iniciado");
    } catch {
      warning("Falha ao iniciar omni — execute: omni start");
    }
  } else {
    // Fresh install
    info("Configurando omni pela primeira vez...");
    try {
      execSync("omni install --non-interactive", { stdio: "inherit" });
      done("omni instalado e iniciado");
    } catch {
      warning("Falha ao instalar omni — execute: omni install");
    }
  }

  // Verify health after start
  await new Promise((r) => setTimeout(r, 2000));
  try {
    const res = await fetch("http://127.0.0.1:8882/health", {
      signal: AbortSignal.timeout(5000),
    });
    if (res.status < 500) {
      done("omni API respondendo");
    } else {
      warning("omni API retornou erro — verifique: omni status");
    }
  } catch {
    warning("omni API não respondeu — verifique: omni status");
  }
}

async function stepEnvironment(): Promise<void> {
  heading(2, 5, "Ambiente", "~/.ravi/.env");

  mkdirSync(RAVI_DOT_DIR, { recursive: true, mode: 0o700 });
  tightenStateDirPermissions(RAVI_DOT_DIR);

  if (!existsSync(ENV_FILE)) {
    writeFileSync(ENV_FILE, "# Ravi Daemon - Variáveis de ambiente\n\n", { mode: 0o600 });
  }
  restrictEnvFile();

  const env = parseEnvFile(ENV_FILE);

  // Claude auth
  const hasAnthropicKey = env.has("ANTHROPIC_API_KEY");
  const hasOAuthToken = env.has("CLAUDE_CODE_OAUTH_TOKEN");

  if (hasAnthropicKey || hasOAuthToken) {
    if (hasAnthropicKey) skip("ANTHROPIC_API_KEY");
    if (hasOAuthToken) skip("CLAUDE_CODE_OAUTH_TOKEN");
  } else {
    const method = await choose("Autenticação Claude", ["API key", "OAuth token"], 0);
    if (method === "OAuth token") {
      info("Execute `claude setup-token` para obter o token");
      const val = await ask("CLAUDE_CODE_OAUTH_TOKEN", { hidden: true });
      if (val) {
        appendEnvKey("CLAUDE_CODE_OAUTH_TOKEN", val);
        done("CLAUDE_CODE_OAUTH_TOKEN salvo");
      }
    } else {
      const val = await ask("ANTHROPIC_API_KEY", { hidden: true });
      if (val) {
        appendEnvKey("ANTHROPIC_API_KEY", val);
        done("ANTHROPIC_API_KEY salvo");
      }
    }
  }

  // Opcional: OPENAI_API_KEY
  if (env.has("OPENAI_API_KEY")) {
    skip("OPENAI_API_KEY");
  } else {
    const val = await ask("OpenAI key — transcrição de áudio", { hidden: true });
    if (val) {
      appendEnvKey("OPENAI_API_KEY", val);
      done("OPENAI_API_KEY salvo");
    } else {
      info("Pulado — pode configurar depois");
    }
  }

  // Opcional: RAVI_MODEL
  if (env.has("RAVI_MODEL")) {
    skip(`RAVI_MODEL (${env.get("RAVI_MODEL")})`);
  } else {
    const val = await choose("Modelo", ["sonnet", "haiku", "opus"], 0);
    if (val !== "sonnet") {
      appendEnvKey("RAVI_MODEL", val);
    }
    done(`Modelo: ${val}`);
  }
}

/**
 * The daemon starts before any step that reads state: on a new machine it is the daemon that creates the
 * state database, and the CLI never does (`db/state-boundary.ts`). `ravi daemon start` returns once the
 * daemon has prepared it, within a bound; `stateIsReady` is what the next steps rely on, not this call.
 */
async function stepDaemon(): Promise<void> {
  heading(3, 5, "Daemon", "iniciar via PM2");

  info("Aguardando o daemon preparar o estado (até 45 s na primeira vez)...");
  try {
    const args = distributionSetup();
    if (args) {
      const live = () => getPm2Processes({ strict: true });
      const existing = live().some((p) => p.name === "ravi" || p.name === "ravi-channels");
      if (!existing) execFileSync(process.execPath, args.args, { stdio: "pipe", env: args.env, cwd: args.target.cwd });
      confirmSetup(new ReleaseStore(RAVI_DOT_DIR), args.target.pin.sha256, live, () => {
        execFileSync("pm2", ["save", "--force"], { stdio: "pipe", env: pm2ReadEnv() });
      });
      done("Daemon e registro do PM2 verificados");
      return;
    } else execSync("ravi daemon start", { stdio: "pipe" });
    done("Daemon iniciado via PM2");
  } catch (err: any) {
    if (currentId(RAVI_DOT_DIR)) throw err;
    const msg = err?.stderr?.toString() || err?.stdout?.toString() || "";
    if (msg.includes("already running")) {
      done("Daemon já está rodando");
    } else {
      warning("Não foi possível iniciar — execute: ravi daemon start");
    }
  }

  // Save PM2 state
  try {
    execSync("pm2 save", { stdio: "pipe", env: pm2ReadEnv() });
    done("PM2 state salvo");
  } catch {
    info("Execute: pm2 save && pm2 startup");
  }
}

/** Whether the state the daemon creates can be read now. Any other failure is not this question and propagates. */
export async function stateIsReady(
  probe: () => unknown = () => import("../../router/router-db.js").then((db) => db.dbGetSetting("defaultTimezone")),
): Promise<boolean> {
  try {
    await probe();
    return true;
  } catch (error) {
    if (isStateNotReadyError(error)) return false;
    throw error;
  }
}

/**
 * The agent and settings steps write the state directly, after the daemon is already up. The daemon's config
 * store reloads on `ravi.config.changed` and otherwise only on its 30 s refresh (`config-store.ts`); the event is
 * what `ravi agents` and `ravi settings` emit after a write. Best effort: without it the refresh still happens.
 */
export async function announceConfigChanged(
  emit: (topic: string, data: Record<string, unknown>) => Promise<void> = async (topic, data) => {
    const { nats } = await import("../../nats.js");
    await nats.emit(topic, data, { quietConnect: true });
  },
): Promise<boolean> {
  try {
    await emit("ravi.config.changed", {});
    return true;
  } catch {
    // no-cause: best effort; the daemon's config store still refreshes within 30 s without the event.
    return false;
  }
}

async function stepAnnounce(): Promise<void> {
  if (!(await announceConfigChanged())) info("O daemon aplica o que foi gravado em até 30 s.");
}

async function stepAgent(): Promise<void> {
  heading(4, 5, "Agente", "~/ravi/main");

  const { dbListAgents, dbCreateAgent, dbSetSetting } = await import("../../router/router-db.js");
  const { ensureAgentDirs, loadRouterConfig } = await import("../../router/config.js");
  const { ensureAgentInstructionFiles } = await import("../../runtime/agent-instructions.js");

  const agents = dbListAgents();

  if (agents.length > 0) {
    const names = agents.map((a) => `${c.cyan}${a.id}${c.reset}`).join(", ");
    console.log(`    ${ok} Agentes existentes: ${names}`);
    return;
  }

  const id = await ask("Nome do agente", { default: "main" });
  const defaultCwd = `~/ravi/${id}`;
  const cwd = await ask("Diretório", { default: defaultCwd });

  dbCreateAgent({ id, cwd });
  dbSetSetting("defaultAgent", id);

  ensureAgentDirs(loadRouterConfig());

  const resolvedCwd = cwd.replace("~", homedir());
  ensureAgentInstructionFiles(resolvedCwd, {
    createAgentsStub: `# ${id}\n\nInstruções do agente aqui.\n`,
  });

  done(`Agente ${c.cyan}${id}${c.reset} criado em ${c.gray}${cwd}${c.reset}`);
}

async function stepSettings(): Promise<void> {
  heading(5, 5, "Configurações", "fuso horário, políticas");

  const { dbGetSetting, dbSetSetting } = await import("../../router/router-db.js");

  // defaultTimezone
  const existingTz = dbGetSetting("defaultTimezone");
  if (existingTz) {
    skip(`Fuso horário (${existingTz})`);
  } else {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tz = await ask("Fuso horário", { default: detected });
    dbSetSetting("defaultTimezone", tz);
    done(`Fuso horário: ${c.cyan}${tz}${c.reset}`);
  }

  // whatsapp.dmPolicy
  const existingDm = dbGetSetting("whatsapp.dmPolicy");
  if (existingDm) {
    skip(`DM policy (${existingDm})`);
  } else {
    const val = await choose("WhatsApp DMs", ["open", "pairing", "closed"], 1);
    dbSetSetting("whatsapp.dmPolicy", val);
    done(`DM policy: ${c.cyan}${val}${c.reset}`);
  }

  // whatsapp.groupPolicy
  const existingGroup = dbGetSetting("whatsapp.groupPolicy");
  if (existingGroup) {
    skip(`Group policy (${existingGroup})`);
  } else {
    const val = await choose("WhatsApp grupos", ["open", "allowlist", "closed"], 1);
    dbSetSetting("whatsapp.groupPolicy", val);
    done(`Group policy: ${c.cyan}${val}${c.reset}`);
  }
}

// ============================================================================
// Main entry
// ============================================================================

/** The wizard's steps, injectable so their order is testable. */
export interface SetupSteps {
  omni: () => Promise<void>;
  environment: () => Promise<void>;
  daemon: () => Promise<void>;
  /** Whether the state the daemon creates can be read now; the agent and settings steps need it. */
  stateReady: () => Promise<boolean>;
  agent: () => Promise<void>;
  settings: () => Promise<void>;
  /** Tells the running daemon what the agent and settings steps wrote, so it does not wait for its 30 s refresh. */
  announce: () => Promise<void>;
}

const wizardSteps: SetupSteps = {
  omni: stepOmni,
  environment: stepEnvironment,
  daemon: stepDaemon,
  stateReady: () => stateIsReady(),
  agent: stepAgent,
  settings: stepSettings,
  announce: stepAnnounce,
};

export async function runSetup(steps: SetupSteps = wizardSteps): Promise<void> {
  console.log();
  console.log(`  ${c.bold}Ravi Bot${c.reset} ${c.gray}— setup${c.reset}`);
  console.log(`  ${c.gray}${"─".repeat(30)}${c.reset}`);

  const distribution = steps === wizardSteps && distributionSetup();
  await steps.omni();
  if (distribution) await prepareSetupEnvironment(() => getPm2Processes({ strict: true }), steps.environment);
  else await steps.environment();
  await steps.daemon();

  // The agent and settings live in the state the daemon creates. If it did not get ready, say so and
  // stop before the first read: it would end the wizard with STATE_SCHEMA_NOT_READY instead of an answer.
  const stateReady = await steps.stateReady();
  if (stateReady) {
    await steps.agent();
    await steps.settings();
    await steps.announce();
    if (steps === wizardSteps) {
      const setup = distributionSetup();
      if (setup)
        confirmSetup(
          new ReleaseStore(RAVI_DOT_DIR),
          setup.target.pin.sha256,
          () => getPm2Processes({ strict: true }),
          () => {
            execFileSync("pm2", ["save", "--force"], { stdio: "pipe", env: pm2ReadEnv() });
          },
        );
    }
  } else {
    console.log();
    warning("O daemon não preparou o estado, então o agente e as configurações ficaram para depois.");
    info("Veja o motivo em: ravi daemon logs");
    info("Quando o log mostrar 'Daemon ready', rode de novo: ravi setup");
  }

  console.log();
  if (stateReady) console.log(`  ${c.green}${c.bold}Configuração completa!${c.reset}`);
  else console.log(`  ${c.yellow}${c.bold}Configuração incompleta${c.reset}`);
  console.log();
  console.log(`  ${c.gray}Próximos passos:${c.reset}`);
  console.log(`    ${bullet} ${c.white}ravi daemon logs -f${c.reset}       ${c.gray}Ver logs do daemon${c.reset}`);
  console.log(`    ${bullet} ${c.white}ravi instances connect <name>${c.reset}  ${c.gray}Conectar WhatsApp${c.reset}`);
  console.log(`    ${bullet} ${c.white}ravi agents chat main${c.reset}     ${c.gray}Testar o agente${c.reset}`);
  console.log(`    ${bullet} ${c.white}pm2 startup${c.reset}              ${c.gray}Iniciar no boot${c.reset}`);
  console.log();
}
