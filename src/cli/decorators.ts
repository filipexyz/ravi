/**
 * CLI Decorators - Commander.js + Decorators pattern
 *
 * Provides declarative command definition similar to NestJS/oclif
 */

import type { ZodTypeAny } from "zod";

// Symbols for metadata storage
const GROUP_KEY = Symbol("cli:group");
const COMMANDS_KEY = Symbol("cli:commands");
const ARGS_KEY = Symbol("cli:args");
const OPTIONS_KEY = Symbol("cli:options");
const SCOPE_KEY = Symbol("cli:scope");
const COMMAND_ACCESS_KEY = Symbol("cli:commandAccess");
const RETURNS_KEY = Symbol("cli:returns");
const RETURNS_BINARY_KEY = Symbol("cli:returns:binary");
const CLI_ONLY_KEY = Symbol("cli:cliOnly");
const ENTRYPOINT_KEY = Symbol("cli:entrypoint");

// Types

/**
 * Legacy scope classifications retained for registry compatibility.
 *
 * Decorated commands authorize through @CommandAccess. Only "superadmin"
 * remains an additional command-pipeline boundary.
 *
 * - "superadmin"    — Requires admin relation on system:* in addition to command access.
 * - "admin"         — Legacy group-execution classification.
 * - "writeContacts" — Legacy contact-write classification.
 * - "resource"      — Marker only; method must check canAccessResource() inline.
 * - "open"          — Legacy open classification.
 */
export type ScopeType = "superadmin" | "admin" | "writeContacts" | "resource" | "open";
export type CommandAccessKind = "read" | "mutate";
export type CommandAccessRisk = "low" | "medium" | "high" | "destructive";
export type CommandAccessContextRequirement = "actor" | "surface" | "session" | "executorAgent" | "resource";

export interface CommandAccessOptions {
  kind: CommandAccessKind;
  resource: string;
  action: string;
  risk: CommandAccessRisk;
  requiresContext?: CommandAccessContextRequirement[];
  resourceId?: string;
  /** Reviewed remote execution boundary. Omitted commands are not exposed to Console authority. */
  consoleScope?: "installation" | "project" | "session";
  /** Requires signed Console authority; ordinary runtime context keys cannot invoke this command. */
  consoleOnly?: boolean;
  /** Require the concrete resource candidate; semantic and legacy command grants cannot substitute for it. */
  requireConcreteResource?: boolean;
  /**
   * Groups whose legacy `execute:group:<group>` and `<group>_<command>` grants belonged to a removed
   * command of the same name; those grants must not authorize this one.
   */
  retiredLegacyGroups?: string[];
  /** Optional anchored regular-expression source used to reject non-canonical resource refs before authorization. */
  resourceIdPattern?: string;
  input?: string[];
  redactions?: string[];
  localOperator?: boolean;
  requiresConfirmation?: boolean;
  notes?: string;
}

export interface GroupOptions {
  name: string;
  description: string;
  scope?: ScopeType;
  aliases?: string[];
  hidden?: boolean;
}

export interface CommandOptions {
  name: string;
  description: string;
  aliases?: string[];
  /** At least one of these option names is required by the command's input contract. */
  requiredAnyOfOptions?: readonly string[];
  /**
   * Optional extended help text rendered after the auto-generated usage section
   * (`commander addHelpText("after", ...)`). Use for educational examples, flag
   * groupings, or operational impact notes that go beyond the one-line description.
   */
  helpAfter?: string;
  /**
   * How long a CLI that dispatches through the remote gateway waits for this
   * command's response. Defaults to the gateway client's 30 s; set it for
   * commands that legitimately run longer (e.g. `eval run`).
   */
  remoteTimeoutMs?: number;
}

export interface ArgOptions {
  required?: boolean;
  description?: string;
  defaultValue?: unknown;
  variadic?: boolean;
  schema?: ZodTypeAny;
}

export interface OptionOptions {
  /** Kept by the local parser only. Remote invocations must reject this option. */
  localOnly?: boolean;
  flags: string;
  description?: string;
  defaultValue?: unknown;
  schema?: ZodTypeAny;
}

export interface ArgMetadata extends ArgOptions {
  name: string;
  index: number;
}

export interface OptionMetadata extends OptionOptions {
  propertyKey: string;
  index: number;
}

export interface CommandMetadata extends CommandOptions {
  method: string;
}

/**
 * @Group decorator - marks a class as a command group
 */
export function Group(options: GroupOptions) {
  return (target: Function) => {
    Reflect.defineMetadata(GROUP_KEY, options, target);
  };
}

/**
 * @Command decorator - marks a method as a command within a group
 */
export function Command(options: CommandOptions) {
  return (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
    const commands: CommandMetadata[] = Reflect.getMetadata(COMMANDS_KEY, target.constructor) || [];
    commands.push({ ...options, method: propertyKey });
    Reflect.defineMetadata(COMMANDS_KEY, commands, target.constructor);
  };
}

/**
 * @Scope decorator - declares the access scope for a command method.
 * Overrides the group-level scope for this specific command.
 */
export function Scope(type: ScopeType) {
  return (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
    const scopes: Map<string, ScopeType> = Reflect.getMetadata(SCOPE_KEY, target.constructor) || new Map();
    scopes.set(propertyKey, type);
    Reflect.defineMetadata(SCOPE_KEY, scopes, target.constructor);
  };
}

/**
 * @CommandAccess decorator - declares semantic operation metadata for a CLI command.
 *
 * This is not a grant and not policy. It describes the operation so runtime
 * surfaces can build a Permission Provider Runtime request before execution.
 */
export function CommandAccess(options: CommandAccessOptions) {
  return (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
    const map: Map<string, CommandAccessOptions> =
      Reflect.getMetadata(COMMAND_ACCESS_KEY, target.constructor) || new Map();
    map.set(propertyKey, options);
    Reflect.defineMetadata(COMMAND_ACCESS_KEY, map, target.constructor);
  };
}

/**
 * @Arg decorator - marks a method parameter as a positional argument
 */
export function Arg(name: string, options: ArgOptions = {}) {
  return (target: object, propertyKey: string, parameterIndex: number) => {
    const args: ArgMetadata[] = Reflect.getMetadata(ARGS_KEY, target, propertyKey) || [];
    args.push({ name, index: parameterIndex, required: true, ...options });
    Reflect.defineMetadata(ARGS_KEY, args, target, propertyKey);
  };
}

/**
 * @Option decorator - marks a method parameter as a flag option
 */
export function Option(options: OptionOptions) {
  return (target: object, propertyKey: string, parameterIndex: number) => {
    const opts: OptionMetadata[] = Reflect.getMetadata(OPTIONS_KEY, target, propertyKey) || [];
    opts.push({ ...options, propertyKey, index: parameterIndex });
    Reflect.defineMetadata(OPTIONS_KEY, opts, target, propertyKey);
  };
}

/**
 * @Returns decorator - declares the Zod schema for a command's return value.
 * Used by the schema registry to expose typed return shapes to SDK consumers.
 *
 * For commands that return binary payloads (e.g. file blobs) and cannot be
 * encoded as JSON, use `@Returns.binary()` instead. The dispatcher will skip
 * Zod return-shape validation and pass the handler's `Response` through
 * unchanged. SDK codegen emits `Promise<Response>` for these methods.
 */
export function Returns(schema: ZodTypeAny) {
  return (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
    const map: Map<string, ZodTypeAny> = Reflect.getMetadata(RETURNS_KEY, target.constructor) || new Map();
    map.set(propertyKey, schema);
    Reflect.defineMetadata(RETURNS_KEY, map, target.constructor);
  };
}

Returns.binary = () => (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
  const set: Set<string> = Reflect.getMetadata(RETURNS_BINARY_KEY, target.constructor) || new Set();
  set.add(propertyKey);
  Reflect.defineMetadata(RETURNS_BINARY_KEY, set, target.constructor);
};

/**
 * @CliOnly decorator - marks a command as CLI-exclusive.
 *
 * The command is excluded from the SDK gateway route table, OpenAPI emit, and
 * client codegen. Use for handlers that have no remote-call semantics:
 *
 * - Streaming/long-lived loops (NATS subscribe, file watchers, polling) that
 *   never return a JSON-safe payload.
 * - Process-level commands (daemon bootstrap, dev watcher) that only make
 *   sense as foreground entry points.
 * - Interactive commands that exec a foreground client (tmux attach,
 *   instances connect).
 *
 * The handler stays callable via the local CLI; only the SDK surface ignores
 * it. When a streaming consumer eventually needs over-the-wire access, design
 * a dedicated SSE endpoint instead of forcing the request/response dispatcher.
 */
export function CliOnly() {
  return (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
    const set: Set<string> = Reflect.getMetadata(CLI_ONLY_KEY, target.constructor) || new Set();
    set.add(propertyKey);
    Reflect.defineMetadata(CLI_ONLY_KEY, set, target.constructor);
  };
}

export interface EntrypointOptions {
  /**
   * The command a turn, the gateway or the SDK uses to control this process,
   * for example `ravi daemon restart`. It is named in place of a refusal.
   */
  readonly control: string;
}

/**
 * @Entrypoint decorator - the command IS a process (daemon, runner, TUI) or
 * needs the operator's own screen (a QR code), so a remote call has nothing to
 * return. It is not a gateway route; what a remote caller needs is the control
 * operation it names, which is. Every other command is a gateway and SDK
 * command: nothing is "CLI-only" (decision of 02/12/2026).
 */
export function Entrypoint(options: EntrypointOptions) {
  return (target: object, propertyKey: string, _descriptor: PropertyDescriptor) => {
    const set: Set<string> = Reflect.getMetadata(CLI_ONLY_KEY, target.constructor) || new Set();
    set.add(propertyKey);
    Reflect.defineMetadata(CLI_ONLY_KEY, set, target.constructor);
    const controls: Map<string, EntrypointOptions> =
      Reflect.getMetadata(ENTRYPOINT_KEY, target.constructor) || new Map();
    controls.set(propertyKey, options);
    Reflect.defineMetadata(ENTRYPOINT_KEY, controls, target.constructor);
  };
}

// Metadata getters
export function getGroupMetadata(target: Function): GroupOptions | undefined {
  return Reflect.getMetadata(GROUP_KEY, target);
}

export function getCommandsMetadata(target: Function): CommandMetadata[] {
  return Reflect.getMetadata(COMMANDS_KEY, target) || [];
}

export function getArgsMetadata(target: object, propertyKey: string): ArgMetadata[] {
  const args = Reflect.getMetadata(ARGS_KEY, target, propertyKey) || [];
  // Sort by index to maintain parameter order
  return args.sort((a: ArgMetadata, b: ArgMetadata) => a.index - b.index);
}

export function getOptionsMetadata(target: object, propertyKey: string): OptionMetadata[] {
  return Reflect.getMetadata(OPTIONS_KEY, target, propertyKey) || [];
}

export function getScopeMetadata(target: Function): Map<string, ScopeType> {
  return Reflect.getMetadata(SCOPE_KEY, target) || new Map();
}

export function getCommandAccessMetadata(target: Function): Map<string, CommandAccessOptions> {
  return Reflect.getMetadata(COMMAND_ACCESS_KEY, target) || new Map();
}

export function getReturnsMetadata(target: Function): Map<string, ZodTypeAny> {
  return Reflect.getMetadata(RETURNS_KEY, target) || new Map();
}

export function getReturnsBinaryMetadata(target: Function): Set<string> {
  return Reflect.getMetadata(RETURNS_BINARY_KEY, target) || new Set();
}

export function getCliOnlyMetadata(target: Function): Set<string> {
  return Reflect.getMetadata(CLI_ONLY_KEY, target) || new Set();
}

/** `@Entrypoint` commands of a class and the control operation each names. */
export function getEntrypointMetadata(target: Function): Map<string, EntrypointOptions> {
  return Reflect.getMetadata(ENTRYPOINT_KEY, target) || new Map();
}
