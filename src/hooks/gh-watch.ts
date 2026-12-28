/**
 * GH Watch — transforma uso de `gh` em acompanhamento durável.
 *
 * O problema: a intenção de acompanhar uma PR nasce na conversa ("olha o CI
 * dessa PR"), mas o watch e o trigger só existiam se alguém digitasse
 * `ravi watch create` + `ravi triggers add` à mão. Ninguém digita. Então o watch
 * publicava no vazio, e o acompanhamento virava cron job por PR.
 *
 * Aqui a intenção vira subscrição: quando um `gh` de leitura sobre PR/repo passa
 * pela execução de comando do Ravi, garantimos (a) um watch do repo e (b) um
 * trigger filtrado naquela PR, apontando para a sessão que olhou.
 *
 * O ponto de entrada é `observeGhBashCommand`, chamado pelos três caminhos de
 * aprovação de comando do Ravi (hook in-process, CLI do codex e host services do
 * pi/grok). Não é um hook de runtime: é o próprio Ravi observando todo comando
 * que ele autoriza a rodar, independente de qual provider está no turno.
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import type { Database } from "bun:sqlite";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { dbGetAgent } from "../router/router-db.js";
import type { ContextSource } from "../router/router-db.js";
import { resolveDurableFollowOwner } from "../triggers/follow-owner.js";
import {
  dbCreateTrigger,
  dbListTriggers,
  dbUpdateTrigger,
  type Trigger,
  type TriggerInput,
} from "../triggers/index.js";
import type { TriggerReplySource } from "../triggers/types.js";
import { logger } from "../utils/logger.js";
import { parseBashCommand } from "../bash/parser.js";
import { createWatch, listWatchConnectors, listWatchRecords } from "../watch/index.js";
import { WORKFLOW_CONCLUSIONS_WITH_OUTCOME_EVENT } from "../watch/local-events.js";
import { localWatchPauseCode } from "../watch/local-state.js";
import { getWatch, retireLocalWatchIfCurrent } from "../watch/watch-db.js";
import type { WatchRecord } from "../watch/types.js";
import {
  addPendingGhFollow,
  creationCommandHash,
  GH_REPO_SLUG,
  readPendingGhFollows,
  type PendingGhFollow,
  type PendingPrHead,
} from "./gh-follow-pending.js";

const log = logger.child("gh-watch");

/** Subcomandos de `gh` que caracterizam observação, não administração. */
/**
 * Subcomandos que expressam "essa PR é minha": comandos que criam ou mutam a
 * própria PR. Só eles viram acompanhamento — visualizar uma PR não é intenção de
 * acompanhar, é consulta.
 *
 * Ficam de fora os terminais (`merge`, `close`): acompanhar algo que está
 * acabando não serve pra nada. E ficam de fora `review`/`comment`, que em geral
 * são sobre PR de outra pessoa.
 */
const GH_FOLLOW_SUBCOMMANDS = new Set(["create", "ready", "edit"]);

const GH_READ_SCOPES: Record<string, Set<string>> = {
  pr: new Set([
    "view",
    "list",
    "checks",
    "diff",
    "status",
    "merge",
    "close",
    "reopen",
    "edit",
    "review",
    "comment",
    "ready",
    "create",
  ]),
  run: new Set(["list", "view", "watch", "rerun", "cancel", "download"]),
  repo: new Set(["view"]),
  api: new Set(),
};

/** Subcomandos administrativos: mexem em conta/config, não em atividade de repo. */
const GH_ADMIN_SCOPES = new Set([
  "auth",
  "config",
  "extension",
  "alias",
  "help",
  "completion",
  "gpg-key",
  "ssh-key",
  "codespace",
  "search",
]);

/**
 * O follow precisa dos dois lados: o evento de ciclo de vida da PR e o resultado
 * de CI. `ravi.watch.github.>` cobre ambos (o filtro por repo+PR descarta o
 * resto), enquanto um tópico só de `pull_request.*` deixaria "o CI quebrou" sem
 * caminho até a sessão.
 */
// NATS '*' consumes exactly one token; event types such as workflow_run.completed consume two.
export const GH_PR_FOLLOW_TOPIC = "ravi.watch.github.>";

export interface GhWatchIntent {
  scope: "pr" | "run" | "repo" | "api";
  repo: string | null;
  prNumber: number | null;
  creating?: true;
  head?: string;
  base?: string;
  /**
   * `true` quando o comando expressa intenção de acompanhar (criar/mutar a
   * própria PR). Visualizar não acompanha.
   */
  follow: boolean;
}

export interface GhWatchFollowContext {
  agentId?: string;
  accountId?: string;
  sessionName?: string;
  sessionKey?: string;
  source?: TriggerReplySource;
}

export interface GhWatchFollowResult {
  repo: string;
  watchId: string | null;
  watchReused: boolean;
  /** Watch local que cobre CI e comentários. Sem ele o follow só vê ciclo de vida. */
  ciWatchId?: string | null;
  ciWatchReused?: boolean;
  ciWatchError?: string;
  triggerId?: string;
  triggerReused?: boolean;
  /** Acompanhamento antigo que recebeu instrução/filtro atualizados nesta passagem. */
  triggerRepaired?: boolean;
  triggerSkipped?: "no_pr_number";
}

export interface GhWatchFollowDeps {
  retireWatch?: typeof retireGhFollowWatch;
  /** Explicit publication only needs the local producer; do not introduce Console network work. */
  localOnly?: boolean;
  listWatches?: typeof listWatchRecords;
  createWatch?: typeof createWatch;
  listTriggers?: () => Trigger[];
  createTrigger?: (input: TriggerInput) => Trigger;
  updateTrigger?: (id: string, patch: Partial<TriggerInput>) => boolean | Trigger | null;
  emitTriggersRefresh?: () => Promise<void>;
  resolveAccountForAgent?: (agentId: string) => string | undefined;
}

export interface GhBashObservationContext {
  toolUseId?: string;
  agentId?: string;
  sessionName?: string;
  sessionKey?: string;
  source?: ContextSource | TriggerReplySource;
  /** cwd autoritativo da sessão. Nunca `process.cwd()`. */
  cwd?: string | null;
}

/**
 * Tokeniza o comando respeitando aspas. Não é um shell: só precisamos achar
 * argumentos inteiros, então aspas, espaços e separadores bastam.
 */
export function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    // A backslash escapes the next character outside single quotes, as in the
    // shell, so `x\;gh` stays one argument here as it does for the Bash gate.
    if (char === "\\" && quote !== "'") {
      current += command[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quoted = true;
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current || quoted) tokens.push(current);
      current = "";
      quoted = false;
      if (char === "\n") tokens.push(";");
      continue;
    }
    if (char === "|" || char === "&" || char === ";" || char === "(" || char === ")") {
      if (current || quoted) tokens.push(current);
      current = "";
      quoted = false;
      // `&&` e `||` são um separador só: manter juntos preserva a leitura de
      // "isto começa um comando novo".
      if ((char === "&" || char === "|") && command[index + 1] === char) {
        tokens.push(char + char);
        index += 1;
      } else {
        tokens.push(char);
      }
      continue;
    }
    current += char;
  }
  if (current || quoted) tokens.push(current);
  return tokens;
}

const PR_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;
/**
 * `&` solto também fecha o segmento. `2>&1` vira `2>`, `&`, `1`; sem o `&`
 * como separador, o `1` entra nos positionals e `gh pr create` acompanha a PR 1.
 */
const COMMAND_SEPARATORS = new Set(["&&", "||", ";", "|", "&", "(", ")"]);

/**
 * Flags booleanos do `gh` que não consomem o próximo token.
 *
 * Sem essa lista, `gh pr ready --undo 507` perderia o número: `--undo` seria
 * tratado como `--flag value` e o `507` sairia dos positionals.
 */
const GH_BOOLEAN_FLAGS = new Set([
  "--admin",
  "--approve",
  "--auto",
  "--compact",
  "--confirm",
  "--delete-branch",
  "--draft",
  "--dry-run",
  "--editor",
  "--exit-status",
  "--fill",
  "--fill-first",
  "--fill-verbose",
  "--force",
  "--help",
  "--json",
  "--merge",
  "--no-color",
  "--no-maintainer-edit",
  "--paginate",
  "--pretty",
  "--rebase",
  "--request-changes",
  "--silent",
  "--squash",
  "--undo",
  "--verbose",
  "--watch",
  "--web",
  "--yes",
  "-d",
  "-e",
  "-f",
  "-h",
  "-w",
]);

/** `--head=fix/busy-turn-honest` já traz o valor no mesmo token. */
function attachedEqualsValue(token: string): string | undefined {
  if (!token.startsWith("--")) return undefined;
  const eq = token.indexOf("=");
  return eq > 2 ? token.slice(eq + 1) : undefined;
}

/** Flags com valor separado: `--head fix/busy-turn-honest`, `-t x`. */
function consumesSeparatedFlagValue(flag: string, next: string | undefined): boolean {
  if (next === undefined || next.startsWith("-")) return false;
  return !GH_BOOLEAN_FLAGS.has(flag);
}

/** Índices em que começa um comando: o início ou logo depois de um separador. */
function commandStartIndexes(tokens: string[]): number[] {
  const starts = [0];
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (COMMAND_SEPARATORS.has(tokens[index]!)) starts.push(index + 1);
  }
  return starts;
}

function normalizeRepo(value: string | undefined): string | null {
  const trimmed = value?.trim().replace(/^\/+|\/+$/g, "") ?? "";
  if (!trimmed || !GH_REPO_SLUG.test(trimmed)) return null;
  return trimmed;
}

function commandBasename(token: string | undefined): string {
  if (!token) return "";
  return token.split("/").pop() ?? token;
}

function isGhExecutable(token: string | undefined): boolean {
  return commandBasename(token) === "gh";
}

/**
 * Prefixos cujo trabalho é rodar outro comando. `timeout 200 gh pr create`
 * continua sendo `gh`; o primeiro token sozinho não é.
 *
 * Cada spec diz como consumir os argumentos do wrapper até o executável de
 * verdade. Não é um shell — só o bastante para não perder o `gh`.
 */
interface CommandWrapper {
  /** Long options que comem o próximo token (`--user name`). `--user=name` já traz o valor. */
  valueLong: ReadonlySet<string>;
  /** Short options que comem um valor (`-u name`, `-n10`). */
  valueShort: string;
  /** Short options que só imprimem um caminho (`command -v`), sem executar. */
  lookupShort: string;
  /** Pula `NAME=value` antes do comando (`env`, `sudo`). */
  assignments: boolean;
  /** Pula uma duração (`timeout 200 cmd`). Se não for duração, já é o comando. */
  duration: boolean;
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TIMEOUT_DURATION = /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/;

function commandWrapper(overrides: Partial<CommandWrapper> = {}): CommandWrapper {
  return {
    valueLong: new Set<string>(),
    valueShort: "",
    lookupShort: "",
    assignments: false,
    duration: false,
    ...overrides,
  };
}

const COMMAND_WRAPPERS: Record<string, CommandWrapper> = {
  timeout: commandWrapper({
    valueLong: new Set(["kill-after", "signal"]),
    valueShort: "ks",
    duration: true,
  }),
  env: commandWrapper({
    valueLong: new Set(["unset", "chdir", "split-string"]),
    valueShort: "uCS",
    assignments: true,
  }),
  nice: commandWrapper({
    valueLong: new Set(["adjustment"]),
    valueShort: "n",
  }),
  sudo: commandWrapper({
    valueLong: new Set([
      "auth-type",
      "chdir",
      "chroot",
      "close-from",
      "command-timeout",
      "group",
      "host",
      "other-user",
      "prompt",
      "role",
      "type",
      "user",
    ]),
    valueShort: "aCDghpRTrtuU",
    assignments: true,
  }),
  command: commandWrapper({ lookupShort: "vV" }),
  stdbuf: commandWrapper({
    valueLong: new Set(["input", "output", "error"]),
    valueShort: "ioe",
  }),
  nohup: commandWrapper(),
  time: commandWrapper({
    valueLong: new Set(["format", "output"]),
    valueShort: "fo",
  }),
  exec: commandWrapper({ valueShort: "a" }),
};

function skipLongOption(tokens: string[], index: number, spec: CommandWrapper): number {
  const body = tokens[index]!.slice(2);
  const eq = body.indexOf("=");
  if (eq !== -1) return index + 1;
  if (!spec.valueLong.has(body)) return index + 1;
  const valueIndex = index + 1;
  if (valueIndex < tokens.length && !COMMAND_SEPARATORS.has(tokens[valueIndex]!)) return index + 2;
  return index + 1;
}

function skipShortOption(tokens: string[], index: number, spec: CommandWrapper): { index: number; lookup: boolean } {
  const body = tokens[index]!.slice(1);
  let lookup = false;
  for (let cursor = 0; cursor < body.length; cursor += 1) {
    const flag = body[cursor]!;
    if (spec.lookupShort.includes(flag)) lookup = true;
    if (!spec.valueShort.includes(flag)) continue;
    const attached = body.slice(cursor + 1);
    if (attached.length > 0) return { index: index + 1, lookup };
    const valueIndex = index + 1;
    if (valueIndex < tokens.length && !COMMAND_SEPARATORS.has(tokens[valueIndex]!)) {
      return { index: index + 2, lookup };
    }
    return { index: index + 1, lookup };
  }
  return { index: index + 1, lookup };
}

function skipWrapperOptions(tokens: string[], index: number, spec: CommandWrapper): { index: number; lookup: boolean } {
  let cursor = index;
  let lookup = false;
  while (cursor < tokens.length && !COMMAND_SEPARATORS.has(tokens[cursor]!)) {
    const token = tokens[cursor]!;
    if (token === "--") return { index: cursor + 1, lookup };
    if (token === "-") {
      cursor += 1;
      continue;
    }
    if (!token.startsWith("-")) break;
    if (token.startsWith("--")) {
      cursor = skipLongOption(tokens, cursor, spec);
      continue;
    }
    const skipped = skipShortOption(tokens, cursor, spec);
    cursor = skipped.index;
    lookup = lookup || skipped.lookup;
  }
  return { index: cursor, lookup };
}

function skipAssignments(tokens: string[], index: number): number {
  let cursor = index;
  while (cursor < tokens.length && !COMMAND_SEPARATORS.has(tokens[cursor]!) && ENV_ASSIGNMENT.test(tokens[cursor]!)) {
    cursor += 1;
  }
  return cursor;
}

/** Índice do comando embrulhado, ou `tokens.length` quando o wrapper não executa nada. */
function skipWrapperArgs(tokens: string[], wrapperIndex: number, spec: CommandWrapper): number {
  const options = skipWrapperOptions(tokens, wrapperIndex + 1, spec);
  if (options.lookup) return tokens.length;
  let index = options.index;
  if (spec.assignments) index = skipAssignments(tokens, index);
  if (
    spec.duration &&
    index < tokens.length &&
    !COMMAND_SEPARATORS.has(tokens[index]!) &&
    TIMEOUT_DURATION.test(tokens[index]!)
  ) {
    index += 1;
  }
  return index;
}

/**
 * Executável real do segmento. `timeout`, `env VAR=x`, `sudo -n` e afins são
 * saltados; o primeiro token que não é wrapper é o programa que roda.
 */
function executableIndex(tokens: string[], start: number): number {
  let index = start;
  while (index < tokens.length && !COMMAND_SEPARATORS.has(tokens[index]!)) {
    const spec = COMMAND_WRAPPERS[commandBasename(tokens[index])];
    if (!spec) return index;
    const next = skipWrapperArgs(tokens, index, spec);
    if (next <= index) return index;
    index = next;
  }
  return index;
}

/** Argumentos do executável até o próximo separador. O que vem depois de `|` ou `&` não entra. */
function segmentArgs(tokens: string[], from: number): string[] {
  const args: string[] = [];
  for (let index = from; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (COMMAND_SEPARATORS.has(token)) break;
    args.push(token);
  }
  return args;
}

// pflag consumes the next argument of a value option even when it looks
// like another flag. In a short cluster the first such option owns the rest.
const CREATE_VALUES = new Set([
  "--title",
  "--body",
  "--body-file",
  "--assignee",
  "--reviewer",
  "--label",
  "--milestone",
  "--project",
  "--template",
  "--recover",
  "--repo",
  "--head",
  "--base",
]);
const CREATE_SWITCHES = new Set([
  "--draft",
  "--fill",
  "--fill-first",
  "--fill-verbose",
  "--editor",
  "--no-maintainer-edit",
]);

function parseCreation(args: string[]): GhWatchIntent | null {
  const intent: GhWatchIntent = { scope: "pr", repo: null, prNumber: null, follow: true, creating: true };
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--" || /^\d*>/.test(token)) break;
    let key: string;
    let attached: string | undefined;
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      key = equals < 0 ? token : token.slice(0, equals);
      if (CREATE_SWITCHES.has(key)) continue;
      if (!CREATE_VALUES.has(key)) return null;
      if (equals >= 0) attached = token.slice(equals + 1);
    } else {
      const match = /^-[def]*([tbFarlmpTRHB])=?(.*)$/s.exec(token);
      if (!match) {
        if (/^-[def]+(?:=(?:true|false))?$/.test(token)) continue;
        return null;
      }
      key = "-" + match[1];
      if (match[2] || token.endsWith("=")) attached = match[2];
    }
    const value = attached ?? args[++i];
    if (value === undefined) return null;
    if (key === "--repo" || key === "-R") {
      intent.repo = normalizeRepo(value);
      if (!intent.repo) return null;
    }
    if (key === "--head" || key === "-H") intent.head = value;
    if (key === "--base" || key === "-B") intent.base = value;
  }
  return intent;
}

/**
 * Extrai uma intenção de observação de um comando Bash.
 *
 * Devolve `null` para tudo que não seja um `gh` de leitura sobre PR/repo/CI —
 * inclusive comandos que só mencionam `gh` de passagem.
 */
export function parseGhWatchIntent(command: string): GhWatchIntent | null {
  const tokens = tokenizeShellCommand(command);
  // `gh` é o executável do segmento, não só o primeiro token. `timeout 200 gh`
  // ainda é `gh`; `echo gh pr view 1` continua sendo texto.
  const ghIndex = commandStartIndexes(tokens)
    .map((start) => executableIndex(tokens, start))
    .find((index) => isGhExecutable(tokens[index]));
  if (ghIndex === undefined) return null;

  const args = segmentArgs(tokens, ghIndex + 1);
  const scopeToken = args.find((token) => !token.startsWith("-"));
  if (!scopeToken || GH_ADMIN_SCOPES.has(scopeToken)) return null;

  const subcommand = args[args.indexOf(scopeToken) + 1];
  const knownSubcommands = GH_READ_SCOPES[scopeToken];
  if (!knownSubcommands) return null;
  if (subcommand && subcommand.startsWith("-")) return null;
  if (subcommand && knownSubcommands.size > 0 && !knownSubcommands.has(subcommand)) return null;

  let repo: string | null = null;
  let prNumber: number | null = null;
  if (scopeToken === "pr" && subcommand === "create") {
    return parseCreation([...args.slice(0, args.indexOf(scopeToken)), ...args.slice(args.indexOf(scopeToken) + 2)]);
  }
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--repo" || token === "-R") {
      const value = args[index + 1];
      repo = normalizeRepo(value) ?? repo;
      if (consumesSeparatedFlagValue(token, value)) index += 1;
      continue;
    }
    if (token.startsWith("--repo=")) {
      repo = normalizeRepo(token.slice("--repo=".length)) ?? repo;
      continue;
    }
    if (token.startsWith("-R")) {
      repo = normalizeRepo(token.slice(2).replace(/^=/, "")) ?? repo;
      continue;
    }
    const url = PR_URL.exec(token);
    if (url) {
      repo = repo ?? normalizeRepo(`${url[1]}/${url[2]}`);
      prNumber = prNumber ?? Number.parseInt(url[3]!, 10);
      continue;
    }
    if (token.startsWith("-")) {
      // `--flag=value` já está consumido. Qualquer outro flag que não seja
      // booleano come o próximo token — senão `--head fix/busy-turn-honest`
      // vira positional e casa com REPO_SLUG.
      if (attachedEqualsValue(token) !== undefined) continue;
      if (consumesSeparatedFlagValue(token, args[index + 1])) index += 1;
      continue;
    }
    positionals.push(token);
  }

  // Repo só de fonte explícita: `--repo`/`-R`, URL de PR, path de `gh api`.
  // Um token com barra em positional (`fix/busy-turn-honest`) casa com
  // REPO_SLUG e criaria watch fantasma. Sem repo, o observe cai no remote do cwd.
  const scopePositionals = positionals.slice(1);
  if (scopeToken === "pr") {
    for (const token of scopePositionals) {
      const value = Number.parseInt(token, 10);
      if (Number.isFinite(value) && String(value) === token) {
        prNumber = prNumber ?? value;
        break;
      }
    }
  }
  if (scopeToken === "api") {
    const path = scopePositionals.find((token) => token.includes("/"));
    const match = /repos\/([\w.-]+)\/([\w.-]+)/.exec(path ?? "");
    if (match) {
      repo = repo ?? normalizeRepo(`${match[1]}/${match[2]}`);
      const number = /pulls\/(\d+)/.exec(path ?? "");
      if (number) prNumber = prNumber ?? Number.parseInt(number[1]!, 10);
    }
  }

  return {
    scope: scopeToken as GhWatchIntent["scope"],
    repo,
    prNumber,
    follow: scopeToken === "pr" && !!subcommand && GH_FOLLOW_SUBCOMMANDS.has(subcommand),
  };
}

export function ghFollowTriggerName(repo: string, prNumber: number): string {
  return `gh-follow:${repo}#${prNumber}`;
}

/**
 * Filtra por repo *e* número: número de PR sozinho colide entre repositórios.
 */
function ghFollowScope(repo: string, prNumber: number): string {
  const number = JSON.stringify(String(prNumber));
  return `data.payload.repository == ${JSON.stringify(repo)} && (data.payload.number == ${number} || data.payload.pull_request.number == ${number})`;
}

/** The workflow that checks the PR body. It reports on every body edit, and none of it is a merge gate. */
const GH_FOLLOW_PR_DESCRIPTION_WORKFLOW = "PR Description";

/**
 * Events a PR follow does not wake its owner for.
 *
 * - A `workflow_run.completed` that the local derivation (`placement == "local"`)
 *   emits beside the outcome event of the same run (`succeeded`, `failed`,
 *   `cancelled`): the derivation emits both for every such run, so the owner heard
 *   each CI result twice. `completed` stays for the conclusions that have no outcome
 *   event (`action_required`, `neutral`, `skipped`, `stale`), where it is the only
 *   signal.
 * - Every run of the PR Description workflow, whatever its outcome.
 * - A workflow run that has not concluded (`requested`, `in_progress`): the
 *   conclusion arrives as its own event, so the owner would wake twice per run.
 *
 * Bot comments are not dropped: Devin's and CodeRabbit's review findings arrive as
 * bot comments and are what the author must answer before the independent review
 * (the PR #833 fixture in runner-debounce.test.ts pins three of them). The message
 * tells the owner to stay silent on a bot comment that asks nothing.
 *
 * The exclusion is scoped to the local producer because only it emits the pair. The
 * Console reports `workflow_run.completed` and no outcome event, so a Console
 * `completed` is the only CI signal when the local poller produces nothing (the repo
 * watch was deactivated by someone else, `gh` cannot read the repo, the watch could
 * not be created). Dropping it would leave the follow deaf to every CI result. The
 * cost: with both sources active the owner can hear a run twice, the local outcome
 * and the Console completion.
 *
 * Written as `!(path == value)`, never `path != value`: a path the event does not
 * carry makes every comparison false, `!=` included, so `data.payload.name != "x"`
 * would drop each PR lifecycle and comment event (they have no `payload.name`).
 * Negating the equality keeps every event that lacks the field, a missing
 * `placement` included.
 */
function ghFollowNoiseExclusion(): string {
  const repeated = WORKFLOW_CONCLUSIONS_WITH_OUTCOME_EVENT.map(
    (conclusion) => `data.payload.conclusion == ${JSON.stringify(conclusion)}`,
  ).join(" || ");
  return [
    `!(data.placement == "local" && data.eventType == "workflow_run.completed" && (${repeated}))`,
    `!(data.payload.name == ${JSON.stringify(GH_FOLLOW_PR_DESCRIPTION_WORKFLOW)})`,
    ...GH_FOLLOW_UNCONCLUDED_RUN_EVENTS.map((eventType) => `!(data.eventType == ${JSON.stringify(eventType)})`),
  ].join(" && ");
}

/** Run events that only say a run started or is running; its conclusion comes later as its own event. */
const GH_FOLLOW_UNCONCLUDED_RUN_EVENTS = ["workflow_run.requested", "workflow_run.in_progress"] as const;

/** Generation 2: PR scope plus the local `completed` duplicate and PR Description, with no unconcluded-run exclusion. */
function ghFollowFilterGeneration2(repo: string, prNumber: number): string {
  const repeated = WORKFLOW_CONCLUSIONS_WITH_OUTCOME_EVENT.map(
    (conclusion) => `data.payload.conclusion == ${JSON.stringify(conclusion)}`,
  ).join(" || ");
  return `${ghFollowScope(repo, prNumber)} && ${[
    `!(data.placement == "local" && data.eventType == "workflow_run.completed" && (${repeated}))`,
    `!(data.payload.name == ${JSON.stringify(GH_FOLLOW_PR_DESCRIPTION_WORKFLOW)})`,
  ].join(" && ")}`;
}

export function ghFollowFilter(repo: string, prNumber: number): string {
  return `${ghFollowScope(repo, prNumber)} && ${ghFollowNoiseExclusion()}`;
}

/**
 * Canonical filters earlier releases generated for this PR.
 *
 * A follow still carrying one is stale, not customised: maintenance moves it to the
 * current form. Any other valid filter is somebody's own and stays as it is.
 *
 * Generation 1 listened to the PR and nothing else, so it heard the duplicate
 * `workflow_run.completed` of every run and the PR Description workflow.
 * Generation 2 still woke its owner for runs that had not concluded.
 */
export function supersededGhFollowFilters(repo: string, prNumber: number): string[] {
  return [ghFollowScope(repo, prNumber), ghFollowFilterGeneration2(repo, prNumber)];
}

export function isSupersededGhFollowFilter(filter: string | undefined, repo: string, prNumber: number): boolean {
  const current = filter?.trim();
  return Boolean(current) && supersededGhFollowFilters(repo, prNumber).includes(current as string);
}

/** What a PR follow tells its owner on every event. */
export function ghFollowMessage(repo: string, prNumber: number): string {
  return `Activity on ${repo}#${prNumber} (PR lifecycle, CI result, a new comment or a merge conflict). Tell the user in one short line what changed — state and title, the CI conclusion, who commented and what they said, or that the PR conflicts with its base — and include the url from this event. A \`pull_request.conflict\` event means the PR no longer merges into its base (\`baseRefName\`) and CI will not run on it until that is fixed: if you are working on this PR's branch, integrate the base with \`git merge\`, passing \`origin/\` plus the \`baseRefName\` of this event as one quoted argument and never pasting it into another command, then resolve the conflict and publish again now, without waiting for CI; if a review was already requested for the old head, request it again with \`--awaiting review\` once the quality gate of the new head succeeds; \`pull_request.conflict_resolved\` means it merges again. If you are a Slack thread that another session started, also tell that session what changes what it must do, with \`ravi sessions report\`: the CI conclusion on the head SHA, the PR merged or closed, a merge conflict, or a review that asks for changes; if you are not a thread, ignore this sentence. If you are that thread, the PR is ready for review and the quality gate of the head SHA concluded success, make that report \`ravi sessions report --awaiting review --ref <full head SHA> --pr ${repo}#${prNumber} "<one line>"\`: the runtime then opens the independent review itself. A bot comment that asks nothing of the user (author ending in [bot]): answer @@SILENT@@.`;
}

/**
 * Canonical messages earlier releases wrote. A follow still carrying one is moved to
 * the current text by maintenance, the same way a superseded filter is: otherwise a
 * follow created before the conflict event would hear it without being told to act.
 * Listed newest first: the text from #944 (23/11, no merge conflicts), from #903
 * (19/11, no review handoff) and from #735 (22/10, no thread report). Follows older
 * than that keep their text until `gh pr view` or a publish reconciles them.
 */
export function supersededGhFollowMessages(repo: string, prNumber: number): string[] {
  return [
    `Activity on ${repo}#${prNumber} (PR lifecycle, CI result or a new comment). Tell the user in one short line what changed — state and title, the CI conclusion, or who commented and what they said — and include the url from this event. If you are a Slack thread that another session started, also tell that session what changes what it must do, with \`ravi sessions report\`: the CI conclusion on the head SHA, the PR merged or closed, or a review that asks for changes; if you are not a thread, ignore this sentence. If you are that thread, the PR is ready for review and the quality gate of the head SHA concluded success, make that report \`ravi sessions report --awaiting review --ref <full head SHA> --pr ${repo}#${prNumber} "<one line>"\`: the runtime then opens the independent review itself. A bot comment that asks nothing of the user (author ending in [bot]): answer @@SILENT@@.`,
    `Activity on ${repo}#${prNumber} (PR lifecycle, CI result or a new comment). Tell the user in one short line what changed — state and title, the CI conclusion, or who commented and what they said — and include the url from this event. If you are a Slack thread that another session started, also tell that session what changes what it must do, with \`ravi sessions report\`: the CI conclusion on the head SHA, the PR merged or closed, or a review that asks for changes; if you are not a thread, ignore this sentence. A bot comment that asks nothing of the user (author ending in [bot]): answer @@SILENT@@.`,
    `Activity on ${repo}#${prNumber} (PR lifecycle, CI result or a new comment). Tell the user in one short line what changed — state and title, the CI conclusion, or who commented and what they said — and include the url from this event. A bot comment that asks nothing of the user (author ending in [bot]): answer @@SILENT@@.`,
  ];
}

export function isSupersededGhFollowMessage(message: string | undefined, repo: string, prNumber: number): boolean {
  return message !== undefined && supersededGhFollowMessages(repo, prNumber).includes(message);
}

export function buildGhFollowTriggerInput(
  repo: string,
  prNumber: number,
  context: GhWatchFollowContext = {},
): TriggerInput {
  return {
    name: ghFollowTriggerName(repo, prNumber),
    topic: GH_PR_FOLLOW_TOPIC,
    message: ghFollowMessage(repo, prNumber),
    agentId: context.agentId,
    accountId: context.accountId,
    replySession: context.sessionName ?? context.sessionKey,
    replySource: context.source,
    session: "main",
    // Every distinct review/CI event matters. Dedupe handles retries; neither
    // cooldown nor the bounded in-memory debounce can preserve every event.
    cooldownMs: 0,
    debounceMs: 0,
    filter: ghFollowFilter(repo, prNumber),
  };
}

/** The lifecycle survives pruning, including delayed `gh pr create` resolution. */
export function resolveGhFollowContext(context: GhWatchFollowContext, database?: Database): GhWatchFollowContext {
  // An open thread's PR follow addresses the thread that published; closing the thread hands it to the parent.
  return resolveDurableFollowOwner(context, "PR follow", database, { openThreadOwns: true });
}

/** Reconcile the saved owner's lifecycle; a new observer must not steal a follow. */
export function ghFollowReplyTargetPatch(trigger: Trigger): Partial<TriggerInput> {
  if (!trigger.replySession) return {};
  const resolved = resolveGhFollowContext({
    agentId: trigger.agentId,
    accountId: trigger.accountId,
    sessionName: trigger.replySession,
    source: trigger.replySource,
  });
  if (resolved.sessionName === trigger.replySession) return {};
  return {
    agentId: resolved.agentId,
    accountId: resolved.accountId,
    replySession: resolved.sessionName,
    replySource: resolved.source,
  };
}

/** Cooldown drops distinct events; the bounded in-memory debounce can too. */
export function ghFollowDeliveryPatch(trigger: Trigger): Partial<TriggerInput> {
  const patch: Partial<TriggerInput> = {};
  if (trigger.cooldownMs !== 0) patch.cooldownMs = 0;
  if ((trigger.debounceMs ?? 0) !== 0) patch.debounceMs = 0;
  return patch;
}

export function findExistingGhFollowTrigger(repo: string, prNumber: number, triggers: Trigger[]): Trigger | undefined {
  const name = ghFollowTriggerName(repo, prNumber);
  return triggers.find((trigger) => trigger.name === name);
}

/**
 * Marca de propriedade nos watches que o follow cria.
 *
 * Sem isso o watch local de CI é indistinguível de um watch que a pessoa criou, e
 * a manutenção nunca poderia removê-lo. Foi o que deixou um poller de duas
 * chamadas `gh` por minuto vivo para sempre depois que a última PR do repo fechou.
 */
export const GH_FOLLOW_MANAGED_FILTER = { managedBy: "gh-follow" } as const;

/** Um watch é nosso quando carrega a marca de propriedade. */
export function isGhFollowManagedWatch(watch: { filters?: Record<string, unknown> | null }): boolean {
  return watch.filters?.managedBy === GH_FOLLOW_MANAGED_FILTER.managedBy;
}

// Every automatic retirement, including catalog upgrades outside the sweep,
// must read a valid queue under the same writer lock as the soft delete.
export function retireGhFollowWatch(
  selected: WatchRecord,
  eligible: (current: WatchRecord, pending: PendingGhFollow[]) => boolean,
  readPending: () => PendingGhFollow[] | null = readPendingGhFollows,
): boolean {
  return retireLocalWatchIfCurrent(selected, (current) => {
    if (current.provider !== "github" || !isGhFollowManagedWatch(current)) return false;
    const pending = readPending();
    return pending !== null && eligible(current, pending);
  });
}

/** Um watch local só serve se declara tudo que a derivação sabe produzir. */
function coversLocalEventTypes(watch: WatchRecord, localEventTypes: string[]): boolean {
  return localEventTypes.every((eventType) => watch.eventTypes.includes(eventType));
}

/**
 * Eventos que o placement local sabe produzir, lidos do próprio catálogo do
 * connector.
 *
 * Não é uma lista escrita à mão de propósito: se o poller passar a derivar mais
 * eventos, o watch local criado aqui acompanha sozinho, e se um evento sair da
 * lista o watch para de assinar o que não existe.
 */
export function locallySupportedEventTypes(provider = "github"): string[] {
  const connector = listWatchConnectors(provider)[0];
  return (connector?.eventTypes ?? [])
    .filter((eventType) => eventType.localSupport === "supported")
    .map((eventType) => eventType.eventType);
}

/**
 * Um watch por repo, reaproveitando o que já existe — inclusive watch de
 * Console, que é o caminho de entrega que hoje funciona sem depender de poller.
 *
 * Além dele, garante um watch **local** com os eventos que o Console não entrega
 * (CI e comentário). São dois watches porque servem a dois produtores diferentes, e
 * o filtro do trigger não se importa de onde o evento veio.
 */
export async function ensureRepoWatch(
  repo: string,
  deps: Pick<GhWatchFollowDeps, "listWatches" | "createWatch" | "localOnly"> & {
    localEventTypes?: () => string[];
    retireWatch?: typeof retireGhFollowWatch;
  } = {},
): Promise<LocalProducer & { watchId: string | null; reused: boolean }> {
  const create = deps.createWatch ?? createWatch;
  const watches = listRepoWatches(repo, deps.listWatches ?? listWatchRecords);
  const producer = await reconcileLocalWatch(repo, watches, deps);
  const { ciWatchId, ciWatchReused } = producer;
  if (deps.localOnly) return { watchId: ciWatchId, reused: ciWatchReused, ...producer };
  const anyWatch = watches.find(
    (watch) => watch.status === "active" && (watch.placement !== "local" || !producer.ciWatchError),
  );
  if (!anyWatch && producer.ciWatchError) return { watchId: null, reused: false, ...producer };

  if (anyWatch) return { watchId: anyWatch.id, reused: true, ...producer };

  try {
    const created = await create({ provider: "github", resourceRef: repo });
    return { watchId: created.watch.id, reused: false, ...producer };
  } catch (error) {
    // Sem login de Console, o único caminho restante é polling local: o watch
    // existe e passa a produzir assim que o runner local estiver ativo.
    log.warn("Could not create console watch, relying on local", { repo, error });
    return { watchId: ciWatchId, reused: false, ...producer };
  }
}

/**
 * Garante só o produtor local (CI e comentários), sem tocar em watch de Console.
 *
 * É o que a manutenção do follow precisa a cada tick: o watch de Console é
 * criado no nascimento do acompanhamento, mas o local é o que some e deixa o
 * trigger mudo. Repetir a criação de Console aqui seria uma chamada de rede por
 * repo por minuto.
 */
export async function ensureFollowWatchProducer(
  repo: string,
  deps: Pick<GhWatchFollowDeps, "listWatches" | "createWatch"> & {
    localEventTypes?: () => string[];
    retireWatch?: typeof retireGhFollowWatch;
  } = {},
): Promise<LocalProducer> {
  const watches = listRepoWatches(repo, deps.listWatches ?? listWatchRecords);
  return reconcileLocalWatch(repo, watches, deps);
}

// Select all rows for this repo in one read. A failed lookup must never be
// interpreted as permission to upsert a deterministic ID over an existing row.
function listRepoWatches(repo: string, listWatches: typeof listWatchRecords): WatchRecord[] {
  return listWatches({ provider: "github", status: "all", resourceRef: repo, limit: -1 }).items.filter(
    (w) => w.resourceRef === repo,
  );
}

interface LocalProducer {
  ciWatchId: string | null;
  ciWatchReused: boolean;
  ciWatchError?: string;
}

async function reconcileLocalWatch(
  repo: string,
  watches: WatchRecord[],
  deps: Pick<GhWatchFollowDeps, "createWatch"> & {
    localEventTypes?: () => string[];
    retireWatch?: typeof retireGhFollowWatch;
  },
): Promise<LocalProducer> {
  const create = deps.createWatch ?? createWatch;
  const retireWatch = deps.retireWatch ?? retireGhFollowWatch;
  const localEventTypes = (deps.localEventTypes ?? locallySupportedEventTypes)();

  // Só um watch que declara o conjunto inteiro serve. Reaproveitar um watch local
  // antigo (feito quando a derivação produzia menos eventos) deixaria o follow mudo
  // justamente no evento novo — foi o caso de CI e de comentário.
  const locals = watches.filter((w) => w.placement === "local");
  const active = locals.filter((w) => w.status === "active");
  const covers = (w: WatchRecord) => coversLocalEventTypes(w, localEventTypes);
  const reusableLocal = active.find(covers);
  const staleManagedLocal = active.find((w) => isGhFollowManagedWatch(w) && !covers(w));

  // A paused cursor belongs to its current generation, even if its event set
  // predates the current catalog. A replacement would mask the pause.
  const stalePause = staleManagedLocal && localWatchPauseCode(staleManagedLocal);
  const pause = reusableLocal ? localWatchPauseCode(reusableLocal) : stalePause;
  if (pause) return { ciWatchId: null, ciWatchReused: false, ciWatchError: pause };

  let ciWatchId: string | null = reusableLocal?.id ?? null;
  let ciWatchReused = Boolean(reusableLocal);
  if (!reusableLocal) {
    if (localEventTypes.length > 0) {
      // O id do watch local é derivado de repo + eventos, então criar aqui
      // reativaria uma linha desativada de outra pessoa e trocaria os filtros
      // dela: o sweep de órfãos poderia apagar em seguida. Watch desativado que
      // não carrega a nossa marca não é nosso para religar.
      for (const inactive of locals.filter((w) => w.status !== "active" && covers(w))) {
        if (!isGhFollowManagedWatch(inactive)) {
          log.warn("Local watch for this repo is disabled and belongs to the user; not taking it over", {
            repo,
            watchId: inactive.id,
          });
          return { ciWatchId: null, ciWatchReused: false };
        }
        const issue = localWatchPauseCode(inactive);
        if (issue) return { ciWatchId: null, ciWatchReused: false, ciWatchError: issue };
      }
      try {
        const created = await create({
          provider: "github",
          resourceRef: repo,
          placement: "local",
          eventTypes: localEventTypes,
          filters: { ...GH_FOLLOW_MANAGED_FILTER },
        });
        const issue = localWatchPauseCode(created.watch);
        if (issue) return { ciWatchId: null, ciWatchReused: false, ciWatchError: issue };
        ciWatchId = created.watch.id;
        ciWatchReused = false;
      } catch (error) {
        log.warn("Could not create local CI watch", { repo, error });
      }
    }
  }

  // O watch antigo já foi substituído por um que cobre o conjunto atual. Só
  // removemos o que carrega a nossa marca e depois que o novo existe: apagar
  // antes de ter substituto deixaria o repo sem produtor local.
  if (staleManagedLocal && !stalePause && ciWatchId && ciWatchId !== staleManagedLocal.id) {
    try {
      const replacementId = ciWatchId;
      const readReplacement = () => {
        const live = getWatch(replacementId);
        if (
          live?.provider !== "github" ||
          live.resourceRef !== repo ||
          live.placement !== "local" ||
          live.status !== "active" ||
          !covers(live)
        )
          return null;
        return live;
      };
      const retired = retireWatch(staleManagedLocal, (current) => {
        const replacement = readReplacement();
        return !covers(current) && replacement !== null && !localWatchPauseCode(replacement);
      });
      if (retired) {
        log.info("Removed outdated local CI watch", {
          repo,
          watchId: staleManagedLocal.id,
          replacement: replacementId,
        });
      } else {
        // The old generation can still be valid even if the new one disappeared
        // or paused during creation. Do not report an unavailable replacement.
        const replacement = readReplacement();
        if (!replacement) return { ciWatchId: null, ciWatchReused: false };
        const issue = localWatchPauseCode(replacement);
        if (issue) return { ciWatchId: null, ciWatchReused: false, ciWatchError: issue };
      }
    } catch (error) {
      log.warn("Could not remove outdated local CI watch", { repo, watchId: staleManagedLocal.id, error });
    }
  }

  return { ciWatchId, ciWatchReused };
}

export async function ensureGhWatchFollow(
  input: { repo: string; prNumber: number | null; context?: GhWatchFollowContext; reconcile?: boolean },
  deps: GhWatchFollowDeps = {},
): Promise<GhWatchFollowResult> {
  const context = input.context ?? {};
  const watch = await ensureRepoWatch(input.repo, deps);
  const result: GhWatchFollowResult = {
    repo: input.repo,
    watchId: watch.watchId,
    watchReused: watch.reused,
    ciWatchId: watch.ciWatchId,
    ciWatchReused: watch.ciWatchReused,
    ...(watch.ciWatchError ? { ciWatchError: watch.ciWatchError } : {}),
  };

  if (input.prNumber === null) {
    result.triggerSkipped = "no_pr_number";
    return result;
  }

  // A follow created from inside a thread belongs to the durable parent, so closing
  // the child cannot take down the only recipient of the PR's lifecycle and CI.
  const resolved: GhWatchFollowContext = resolveGhFollowContext({ ...context });
  if (!resolved.accountId && resolved.agentId) {
    try {
      const { getAccountForAgent } = await import("../router/router-db.js");
      resolved.accountId = (deps.resolveAccountForAgent ?? getAccountForAgent)(resolved.agentId);
    } catch {
      // Optional: fire-time routing can still resolve the account.
    }
  }
  const desired = buildGhFollowTriggerInput(input.repo, input.prNumber, resolved);
  const listTriggers = deps.listTriggers ?? dbListTriggers;
  const existing = findExistingGhFollowTrigger(input.repo, input.prNumber, listTriggers());
  if (existing) {
    result.triggerId = existing.id;
    result.triggerReused = true;
    // A instrução envelhece: quando a declaração de eventos cresce (comentário),
    // o trigger antigo continua mandando o agente ler só ciclo de vida e CI. Sem
    // atualizar aqui, acompanhamentos existentes nunca recebem o texto novo.
    const patch: Partial<TriggerInput> = ghFollowDeliveryPatch(existing);
    if (existing.message !== desired.message) patch.message = desired.message;
    if (existing.filter !== desired.filter) patch.filter = desired.filter;
    if (existing.topic !== desired.topic) patch.topic = desired.topic;
    // A closed owner thread must not take the follow down with it: always repoint
    // the saved owner to its live lifecycle target, even when only observing.
    Object.assign(patch, ghFollowReplyTargetPatch(existing));
    // Explicit publication owns this follow; automatic observation does not
    // steal another session's subscription or re-enable a deliberately paused one.
    if (input.reconcile) {
      for (const key of ["agentId", "accountId", "replySession", "replySource", "session"] as const) {
        if (desired[key] !== undefined && JSON.stringify(existing[key]) !== JSON.stringify(desired[key])) {
          Object.assign(patch, { [key]: desired[key] });
        }
      }
      if (!existing.enabled) patch.enabled = true;
    }
    if (Object.keys(patch).length > 0) {
      try {
        const updated = (deps.updateTrigger ?? dbUpdateTrigger)(existing.id, patch);
        if (!updated) throw new Error(`Could not reconcile gh follow ${existing.id}`);
        result.triggerRepaired = true;
        await (deps.emitTriggersRefresh ?? defaultEmitTriggersRefresh)();
      } catch (error) {
        if (input.reconcile) throw error;
        log.warn("Could not refresh gh follow instructions", { triggerId: existing.id, error });
      }
    }
    if (result.triggerRepaired || input.reconcile) {
      // Retry refresh even when the DB already matches: an earlier publication
      // may have failed after persisting its trigger but before notifying the runner.
      try {
        await (deps.emitTriggersRefresh ?? defaultEmitTriggersRefresh)();
      } catch (error) {
        if (input.reconcile) throw error;
      }
    }
    return result;
  }

  const trigger = (deps.createTrigger ?? dbCreateTrigger)(desired);
  result.triggerId = trigger.id;
  result.triggerReused = false;

  try {
    await (deps.emitTriggersRefresh ?? defaultEmitTriggersRefresh)();
  } catch (error) {
    if (input.reconcile) throw error;
    // Durable: o daemon recarrega no próximo refresh/restart.
  }
  return result;
}

async function defaultEmitTriggersRefresh(): Promise<void> {
  const { nats } = await import("../nats.js");
  await nats.emit("ravi.triggers.refresh", {});
}

const repoCache = new Map<string, string | null>();
const ensured = new Set<string>();

export function resetGhWatchCaches(): void {
  repoCache.clear();
  ensured.clear();
}

function defaultResolveRepoFromCwd(cwd: string): string | null {
  const cached = repoCache.get(cwd);
  if (cached !== undefined) return cached;
  let resolved: string | null = null;
  try {
    const raw = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], {
      cwd,
      encoding: "utf8",
      timeout: 4_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    resolved = normalizeRepo(String(raw).trim());
  } catch {
    resolved = null;
  }
  repoCache.set(cwd, resolved);
  return resolved;
}

/**
 * cwd da sessão, nunca o do processo: criar watch pro repo errado é pior que não
 * criar nada.
 */
function resolveCwd(ctx: GhBashObservationContext): string | null {
  if (ctx.cwd) return ctx.cwd;
  if (!ctx.agentId) return null;
  try {
    return dbGetAgent(ctx.agentId)?.cwd ?? null;
  } catch {
    return null;
  }
}

/**
 * Diretório em que o `gh` do comando roda: os `cd` que o antecedem, aplicados
 * em ordem sobre o cwd da sessão. `cd /srv && cd checkout/repo` termina em
 * `/srv/checkout/repo`, não em `<cwd>/checkout/repo`.
 *
 * Se houve cd, o repo da sessão não identifica o destino do comando.
 */
function shellCdTarget(command: string, base: string | null): string | null {
  const tokens = tokenizeShellCommand(command);
  // Mesma descoberta de executável do parser de intenção: `cd /repo && env gh pr ...`
  // também é `gh`, e um `gh` bruto no começo de segmento não acharia isso.
  const ghIndex = commandStartIndexes(tokens)
    .map((start) => executableIndex(tokens, start))
    .find((index) => isGhExecutable(tokens[index]));
  if (ghIndex === undefined) return null;
  let dir: string | null = base;
  let changed = false;
  for (const start of commandStartIndexes(tokens)) {
    if (start >= ghIndex) break;
    const executable = executableIndex(tokens, start);
    if (tokens[executable] !== "cd") continue;
    const next = tokens[executable + 1];
    if (!next || next.startsWith("-") || COMMAND_SEPARATORS.has(next)) continue;
    dir = isAbsolute(next) || !dir ? next : resolvePath(dir, next);
    changed = true;
  }
  return changed ? dir : null;
}

const gitAsync = promisify(execFile);

/** Match gh pr create's tracking preference at observation time. Never guess
 * between remotes or reuse an upstream whose commit differs from HEAD. */
async function trackedPrHead(cwd: string): Promise<PendingPrHead | undefined> {
  const git = async (args: string[]) => (await gitAsync("git", args, { cwd, encoding: "utf8", timeout: 4000 })).stdout;
  try {
    const raw = await git([
      "for-each-ref",
      "--points-at=HEAD",
      "--format=%(HEAD)%09%(refname)%09%(upstream)%09%(symref)",
      "refs/heads",
      "refs/remotes",
    ]);
    const refs = raw.split("\n").map((row) => row.split("\t"));
    const current = refs.find(([marker]) => marker === "*");
    if (!current?.[1]?.startsWith("refs/heads/")) return undefined;
    const local = current[1].slice("refs/heads/".length);
    const remotes = refs.flatMap(([, ref, , symbolic]) => (ref?.startsWith("refs/remotes/") && !symbolic ? [ref] : []));
    const upstream = current[2];
    const candidates =
      upstream && remotes.includes(upstream)
        ? [upstream]
        : remotes.filter((ref) => ref.slice("refs/remotes/".length).split("/").slice(1).join("/") === local);
    if (candidates.length !== 1) return undefined;
    const tracking = candidates[0]!.slice("refs/remotes/".length);
    const slash = tracking.indexOf("/");
    if (slash <= 0) return undefined;
    const url = (await git(["remote", "get-url", "--", tracking.slice(0, slash)])).trim();
    const match =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
        url,
      );
    if (!match) return undefined;
    return { owner: match[1]!, repository: match[2]!, branch: tracking.slice(slash + 1) };
  } catch {
    // no-cause: Unborn or unavailable checkout. Keep the intent unbound until expiry.
    return undefined;
  }
}

async function capturePrHead(
  repo: string,
  cwd: string | null,
  intent: GhWatchIntent,
): Promise<PendingPrHead | undefined> {
  const [baseOwner, repository] = repo.split("/");
  let head: PendingPrHead | undefined;
  if (intent.head !== undefined) {
    const parts = intent.head.split(":");
    if (parts.length === 1) head = { owner: baseOwner!, repository, branch: parts[0]! };
    if (parts.length === 2) head = { owner: parts[0]!, branch: parts[1]! };
  } else if (cwd) {
    head = await trackedPrHead(cwd);
  }
  if (!head || !/^[\w.-]+$/.test(head.owner) || !head.branch) return undefined;
  return intent.base === undefined ? head : { ...head, base: intent.base };
}

export interface GhWatchObservationDeps extends GhWatchFollowDeps {
  resolveRepoFromCwd?: (cwd: string) => string | null;
  addPending?: (entry: PendingGhFollow) => void;
}

/**
 * Ponto único de observação. Chamado pelos três caminhos que autorizam comando
 * no Ravi, depois do "pode rodar" e antes de devolver a decisão.
 *
 * Só comando que **cria ou muta a própria PR** vira acompanhamento. Visualizar
 * uma PR é consulta, não intenção — e `gh pr create` ainda traz um problema
 * próprio: o número da PR não está no comando, nasce durante a execução. Por isso
 * a intenção é enfileirada e resolvida no tick seguinte.
 *
 * Nunca lança: um observador que derruba a tool call é pior que não existir.
 */
export async function observeGhBashCommand(
  command: string,
  ctx: GhBashObservationContext = {},
  deps: GhWatchObservationDeps = {},
): Promise<void> {
  try {
    if (process.env.RAVI_WATCH_GH_AUTODETECT === "0") return;
    if (!command.includes("gh")) return;
    // Observe only what the Bash gate approved: its parser must see `gh` (or a
    // wrapper this observer looks through) run in this command, or text that
    // never runs gh could still create a follow.
    const parsed = parseBashCommand(command);
    if (!parsed.success || !parsed.executables.some((exec) => exec === "gh" || Object.hasOwn(COMMAND_WRAPPERS, exec)))
      return;

    const intent = parseGhWatchIntent(command);
    if (!intent?.follow) return;

    const cwd = resolveCwd(ctx);
    // O `cd` que antecede o `gh` é o diretório onde ele rodou: o sweep precisa
    // dele para resolver a PR recém-criada, mesmo quando o repo veio de `--repo`.
    const cdTarget = shellCdTarget(command, cwd);
    const effectiveCwd = cdTarget ?? cwd;
    const resolveRepo = deps.resolveRepoFromCwd ?? defaultResolveRepoFromCwd;
    const repo = intent.repo ?? (effectiveCwd ? resolveRepo(effectiveCwd) : null);
    if (!repo) {
      // Silêncio aqui foi o que escondeu a PR que nunca ganhou follow: o cwd do
      // agent não era repo e nada foi registrado. Um miss precisa de rastro.
      log.warn("gh watch observation skipped", { reason: "no_repo", cwd, cdTarget, session: ctx.sessionName });
      return;
    }

    const key = `${repo}#${intent.prNumber ?? "*"}`;

    const context = {
      agentId: ctx.agentId,
      sessionName: ctx.sessionName,
      sessionKey: ctx.sessionKey,
      source: ctx.source,
    };

    // Sem número: registra a intenção e garante o watch. O tick de manutenção
    // só resolve a criação após o resultado do comando confirmar a URL.
    //
    // Este caminho **não** memoriza. A chave seria `repo#*`, então a primeira PR
    // criada travaria o resto da vida do processo: a segunda PR do mesmo repo
    // nunca entraria na fila. Quem deduplica aqui é a própria fila.
    if (intent.prNumber === null) {
      // Git in a preceding segment can change the checkout before gh runs.
      const tokens = tokenizeShellCommand(command);
      const executables = commandStartIndexes(tokens).map((start) =>
        commandBasename(tokens[executableIndex(tokens, start)]),
      );
      const gitIndex = executables.indexOf("git");
      const priorGit = gitIndex !== -1 && gitIndex < executables.indexOf("gh");
      const head = await capturePrHead(repo, priorGit ? null : effectiveCwd, intent);
      const watch = await ensureRepoWatch(repo, deps);
      // A local cursor pause blocks CI confirmation, not the intent to follow.
      // Keep the original owner even if the PR number resolves before recovery.
      if (watch.watchId || watch.ciWatchError) {
        (deps.addPending ?? ((entry: PendingGhFollow) => addPendingGhFollow(entry)))({
          repo,
          cwd: effectiveCwd,
          head,
          target: intent.creating
            ? {
                kind: "create",
                toolUseId: ctx.toolUseId?.trim() ? ctx.toolUseId : undefined,
                commandHash: creationCommandHash(command),
                base: intent.base,
              }
            : { kind: "existing" },
          ...context,
          createdAt: Date.now(),
        });
        if (!head && !intent.creating) log.warn("Pending PR has no verified head", { repo, cwd: effectiveCwd });
        else log.info("gh follow pending queued", { repo, cwd: effectiveCwd });
      } else {
        // Sem watch não há pendente: logar "queued" aqui mentia e escondia o miss.
        log.warn("gh follow pending not queued", { repo, reason: "no_watch" });
      }
      return;
    }

    if (ensured.has(key)) return;

    const result = await ensureGhWatchFollow({ repo, prNumber: intent.prNumber, context }, deps);
    // Só memoriza quando algo foi de fato garantido: uma falha de DB não pode
    // virar "já tratei" para o resto da vida do processo.
    if (result.watchId && result.triggerId) {
      ensured.add(key);
    }
    log.info("gh watch follow ensured", { prNumber: intent.prNumber, ...result });
  } catch (error) {
    log.warn("gh watch observation failed", { error });
  }
}

/** Assinatura de watch usada só em teste: mantém o tipo explícito no lugar. */
export type { WatchRecord };
