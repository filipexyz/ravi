/**
 * Checks the update supervisor makes before it stops anything.
 *
 * A release that adopts the thread fence accepts a pre-fence state only in the
 * shape of 3.261113.2: the adoption's table inventory and the boot receipt it
 * reads both come from that release. A state last prepared by an older
 * release (3.261019.1, for example) has neither. Stopping its processes and
 * starting the new daemon on it leaves the host with a daemon that refuses to
 * adopt and nothing running.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "./update-snapshot.js";

/** The oldest release whose pre-fence state a fence-adopting release accepts. */
export const FENCE_ADOPTION_MINIMUM_RELEASE = "3.261113.2";
/**
 * The release a pre-fence state goes through (the waypoint). Not 3.261113.2: that release registers its daemon in
 * PM2 through a launcher whose path contains "bun", so PM2 runs it inside its own Bun container and the state boundary
 * of the same release refuses that process (REAL_STATE_ACCESS_REFUSED, a crash loop). 3.261113.3 registers through
 * `/bin/sh`, prepares the state the same way and writes the same boot records.
 */
export const FENCE_ADOPTION_WAYPOINT_RELEASE = "3.261113.3";
export const UPDATE_WAYPOINT_REQUIRED = "UPDATE_WAYPOINT_REQUIRED";

/** Numeric comparison of Ravi release versions (`3.261113.2`); a prerelease suffix is ignored. */
export function compareRaviVersions(left: string, right: string): number {
  const parts = (value: string) =>
    value
      .trim()
      .replace(/^v/, "")
      .split("-")[0]!
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The release that last prepared `ravi.db`, read from its own readiness
 * markers (`state_schema_versions`, `1:<release>`). Null when there are none:
 * the markers exist since the schema-owner releases, so a state without them
 * was last prepared by an older release. Read only; never initializes state.
 */
export function readPreparedStateRelease(stateDir: string): string | null {
  const path = join(stateDir, "ravi.db");
  if (!existsSync(path)) return null;
  const database = new Database(path, { readonly: true, create: false });
  try {
    const table = database
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'state_schema_versions'")
      .get();
    if (!table) return null;
    let latest: string | null = null;
    for (const row of database.query("SELECT version FROM state_schema_versions").all() as { version: unknown }[]) {
      const match = typeof row.version === "string" ? /^1:(\d+(?:\.\d+)+)/.exec(row.version) : null;
      if (match && (!latest || compareRaviVersions(match[1]!, latest) > 0)) latest = match[1]!;
    }
    return latest;
  } finally {
    database.close();
  }
}

export class UpdateWaypointRequiredError extends Error {
  readonly code = UPDATE_WAYPOINT_REQUIRED;
  constructor(
    readonly preparedRelease: string | null,
    readonly targetVersion: string,
    /** The checkout the runtime runs from; source installs do not accept `ravi update --version`. */
    readonly sourceCheckout: string | null = null,
    /**
     * Why the update could not tell the release of a daemon that wrote no boot record; `askOperator` when
     * `--running-release` can settle it (`resolveUnreceiptedRollbackPlan`).
     */
    readonly runningReleaseUnknown: { reason: string; askOperator: boolean } | null = null,
    /**
     * The update no longer takes the waypoint by itself (PR #1418): a target that failed after it rolled back to the
     * waypoint, not to the release running now. The refusal then says so, in Portuguese, with the steps by hand.
     */
    manualOnly = false,
  ) {
    super(
      manualOnly
        ? waypointByHandMessage(preparedRelease, targetVersion, sourceCheckout)
        : waypointRequiredMessage(preparedRelease, targetVersion, sourceCheckout, runningReleaseUnknown),
    );
    this.name = "UpdateWaypointRequiredError";
  }
}

/** The refusal while the update still took the waypoint by itself (kept for the message shape). */
function waypointRequiredMessage(
  preparedRelease: string | null,
  targetVersion: string,
  sourceCheckout: string | null,
  runningReleaseUnknown: { reason: string; askOperator: boolean } | null,
): string {
  const checkout = sourceCheckout ? shellQuote(sourceCheckout) : "";
  const steps = sourceCheckout
    ? `From a terminal, run \`git -C ${checkout} fetch --tags\` and ` +
      `\`git -C ${checkout} switch --detach v${FENCE_ADOPTION_WAYPOINT_RELEASE}\`, ` +
      "`bun install` and `bun run build` in that checkout, then " +
      '`ravi daemon restart -m "waypoint"` and `ravi channels restart`; ' +
      "confirm both processes are online on it with `ravi daemon status`, then run `ravi update --next`."
    : "No `ravi update` command takes this step for an installed Ravi (a global install is not updated from npm any " +
      "more, and `--version` is refused): ask the operator for a separately authorized waypoint " +
      "(`docs/start/install`), confirm with `ravi daemon status` that both processes are online on it, then run " +
      "`ravi update --next`.";
  return (
    `${UPDATE_WAYPOINT_REQUIRED}: this state was last prepared by ` +
    `${preparedRelease ? `Ravi ${preparedRelease}` : `a Ravi release older than ${FENCE_ADOPTION_MINIMUM_RELEASE}`}, ` +
    `and Ravi ${targetVersion} adopts a state written before the thread fence only once Ravi ` +
    `${FENCE_ADOPTION_MINIMUM_RELEASE} or later prepared it; this state goes through Ravi ` +
    `${FENCE_ADOPTION_WAYPOINT_RELEASE}. Nothing was stopped: the running daemon keeps serving, but the ` +
    `${sourceCheckout ? "checkout" : "installed package"} is already Ravi ${targetVersion}, and a restart ` +
    `before the waypoint would start it on this state. ` +
    (runningReleaseUnknown
      ? "The update takes the waypoint by itself only when it knows the release the running daemon was started " +
        "with, to roll back to it if the waypoint fails. That daemon wrote no boot record (releases before " +
        `3.261104.2), and ${runningReleaseUnknown.reason}. ` +
        (runningReleaseUnknown.askOperator
          ? "If you know that release, run the same `ravi update` from a terminal with " +
            "`--running-release <release>`, and the update takes the waypoint with a rollback to it. Otherwise: "
          : "") +
        steps
      : steps)
  );
}

/** The refusal of an update that would have to go through the waypoint: in Portuguese, with the reason and the steps. */
function waypointByHandMessage(
  preparedRelease: string | null,
  targetVersion: string,
  sourceCheckout: string | null,
): string {
  const prepared = preparedRelease
    ? `o Ravi ${preparedRelease}`
    : `uma release anterior à ${FENCE_ADOPTION_MINIMUM_RELEASE}`;
  const checkout = sourceCheckout ? shellQuote(sourceCheckout) : "";
  const steps = sourceCheckout
    ? `De um terminal: \`git -C ${checkout} fetch --tags\`, \`git -C ${checkout} switch --detach ` +
      `v${FENCE_ADOPTION_WAYPOINT_RELEASE}\`, \`bun install\` e \`bun run build\` nesse checkout, depois ` +
      '`ravi daemon restart -m "waypoint"` e `ravi channels restart`; confira com `ravi daemon status` que os dois ' +
      "processos rodam nela e só então rode `ravi update --next`."
    : "Nenhum comando `ravi update` dá esse passo num Ravi instalado (a instalação global não é mais atualizada " +
      "pelo npm e `--version` é recusado): peça ao operador um waypoint autorizado à parte (`docs/start/install`), " +
      "confira com `ravi daemon status` que os dois processos rodam nela e só então rode `ravi update --next`.";
  return (
    `${UPDATE_WAYPOINT_REQUIRED}: este estado foi preparado por ${prepared}, e o Ravi ${targetVersion} só adota um ` +
    `estado anterior à cerca de threads depois que o Ravi ${FENCE_ADOPTION_WAYPOINT_RELEASE} o preparar. O update não ` +
    "passa mais por essa versão intermediária sozinho: se o alvo falhasse depois dela, o rollback automático voltaria " +
    `para a ${FENCE_ADOPTION_WAYPOINT_RELEASE}, e não para a release que roda agora. Nada foi parado: o daemon atual ` +
    `segue servindo, mas o ${sourceCheckout ? "checkout" : "pacote instalado"} já é o Ravi ${targetVersion}; não ` +
    `reinicie nada antes dos passos abaixo. ${steps} O RUNBOOK do update (seção "Waypoint") descreve cada passo.`
  );
}

/**
 * The release a pre-fence state must go through before the target can adopt it, or null: a state written before
 * the thread fence (`adopt-on-start`) that a release older than 3.261113.2 last prepared, or that has no readiness
 * markers, needs the waypoint first (FENCE_ADOPTION_WAYPOINT_RELEASE).
 */
export function requiredFenceAdoptionWaypoint(input: {
  readiness: "ready" | "adopt-on-start";
  preparedRelease: string | null;
}): string | null {
  if (input.readiness !== "adopt-on-start") return null;
  if (input.preparedRelease && compareRaviVersions(input.preparedRelease, FENCE_ADOPTION_MINIMUM_RELEASE) >= 0)
    return null;
  return FENCE_ADOPTION_WAYPOINT_RELEASE;
}

/** Throws before any stop when a pre-fence state needs the waypoint (FENCE_ADOPTION_WAYPOINT_RELEASE) first. */
export function assertFenceAdoptionWaypoint(input: {
  readiness: "ready" | "adopt-on-start";
  preparedRelease: string | null;
  targetVersion: string;
  sourceCheckout?: string | null;
}): void {
  if (!requiredFenceAdoptionWaypoint(input)) return;
  throw new UpdateWaypointRequiredError(input.preparedRelease, input.targetVersion, input.sourceCheckout ?? null);
}
