/**
 * `db prune` asked from a turn: deleting expired rows from the state database
 * cannot be undone, so the installation owner approves it. The card shows what
 * would go when asked (a dry run); the approval deletes what is past retention
 * at that moment, in batches that yield to the daemon, and records the outcome
 * when it finishes.
 */
import { join } from "node:path";
import { registerOwnerCommand } from "../permissions/grant-requests/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../permissions/grant-requests/types.js";
import { dbPruneStaleRows, type DbPruneResult } from "../router/router-db.js";
import { getRaviStateDir } from "../utils/paths.js";

export const DB_PRUNE_COMMAND = "db.prune";

const COUNTED = [
  ["messageMetadata", "message_metadata"],
  ["sessionEvents", "session_events"],
  ["sessionTraceBlobs", "session_trace_blobs"],
  ["auditLog", "audit_log"],
  ["costEvents", "cost_events"],
  ["expiredSessions", "ephemeral_sessions"],
] as const;

type PruneRunner = (options: {
  vacuum: boolean;
  walCheckpoint: boolean;
  dryRun: boolean;
  maxRows?: number;
}) => Promise<DbPruneResult>;

/** Tests pass their own runner; production deletes through `dbPruneStaleRows`. */
let runPrune: PruneRunner = (options) => dbPruneStaleRows(options);

export function setDbPruneRunnerForTest(runner?: PruneRunner): void {
  runPrune = runner ?? ((options) => dbPruneStaleRows(options));
}

/** The plan for pruning the state database, with what a dry run counts now. */
export async function buildDbPrunePlan(options: {
  vacuum: boolean;
  checkpoint: boolean;
}): Promise<OwnerCommandGrantPlan> {
  const counts = await runPrune({ vacuum: false, walCheckpoint: false, dryRun: true });
  const database = join(getRaviStateDir(), "ravi.db");
  return {
    profile: "owner-command",
    command: DB_PRUNE_COMMAND,
    target: database,
    pins: {
      database,
      vacuum: options.vacuum,
      checkpoint: options.checkpoint,
      ...Object.fromEntries(COUNTED.map(([key]) => [key, counts[key]])),
      ceiling: ceilingFor(COUNTED.reduce((sum, [key]) => sum + counts[key], 0)),
    },
  };
}

/**
 * The most rows an approval may delete: what the owner saw, with room for what
 * expires while the request waits (10 minutes). Above it nothing is deleted.
 */
export function ceilingFor(shown: number): number {
  return shown * 2 + 1000;
}

/** One prune at a time in this process: a second approval while one runs is refused. */
let pruneRunning = false;

function total(plan: OwnerCommandGrantPlan): number {
  return COUNTED.reduce((sum, [key]) => sum + Number(plan.pins[key] ?? 0), 0);
}

registerOwnerCommand({
  command: DB_PRUNE_COMMAND,
  describe(plan, who, language) {
    const pt = language === "pt";
    const counts = COUNTED.map(([key, table]) => `${table} ${Number(plan.pins[key] ?? 0)}`).join(", ");
    const extras = [plan.pins.checkpoint ? "checkpoint do WAL" : "", plan.pins.vacuum ? "VACUUM (lento)" : ""].filter(
      Boolean,
    );
    const extrasEn = [plan.pins.checkpoint ? "WAL checkpoint" : "", plan.pins.vacuum ? "VACUUM (slow)" : ""].filter(
      Boolean,
    );
    return pt
      ? {
          title: "Pedido para limpar o banco do Ravi",
          lines: [
            `${who} pede para apagar as linhas vencidas pelo prazo de retenção do banco de estado do Ravi.`,
            `No pedido seriam ${total(plan)} linha(s): ${counts}. Na aprovação apaga o que estiver vencido naquele momento, até ${Number(plan.pins.ceiling ?? ceilingFor(total(plan)))}; acima disso nada é apagado e o pedido tem de ser refeito.`,
            ...(extras.length > 0 ? [`Depois: ${extras.join(" e ")}.`] : []),
            "Não dá para desfazer. Roda em segundo plano; o resultado fica no pedido.",
          ],
          scope: "Escopo: banco de estado do Ravi (ravi.db)",
          applied: "As linhas vencidas do banco do Ravi foram apagadas.",
          running: "A limpeza do banco do Ravi começou; o resultado fica no pedido (ravi permissions request-status).",
        }
      : {
          title: "Ravi database prune requested",
          lines: [
            `${who} asks to delete the rows past retention from Ravi's state database.`,
            `When asked that is ${total(plan)} row(s): ${counts}. The approval deletes what is past retention at that moment, up to ${Number(plan.pins.ceiling ?? ceilingFor(total(plan)))}; above that nothing is deleted and it must be asked again.`,
            ...(extrasEn.length > 0 ? [`Then: ${extrasEn.join(" and ")}.`] : []),
            "It cannot be undone. It runs in the background; the result is recorded on the request.",
          ],
          scope: "Scope: Ravi state database (ravi.db)",
          applied: "The expired rows of Ravi's database were deleted.",
          running:
            "The Ravi database prune started; the result is recorded on the request (ravi permissions request-status).",
        };
  },
  // Nothing is ever "already in place": rows keep expiring.
  held: () => false,
  async apply(plan) {
    const database = join(getRaviStateDir(), "ravi.db");
    if (plan.pins.database !== database) {
      throw new Error(`The state database moved after the request (${database}); nothing was pruned. Ask again.`);
    }
    if (pruneRunning) {
      throw new Error("Another approved database prune is still running; nothing was pruned. Ask again after it ends.");
    }
    pruneRunning = true;
    try {
      const ceiling = Number(plan.pins.ceiling ?? ceilingFor(total(plan)));
      const now = await runPrune({ vacuum: false, walCheckpoint: false, dryRun: true });
      const due = COUNTED.reduce((sum, [key]) => sum + now[key], 0);
      if (due > ceiling) {
        throw new Error(
          `The database changed after the request: ${due} rows are past retention now, more than the ${ceiling} this approval covers. Nothing was pruned; ask again.`,
        );
      }
      // The ceiling also bounds the deletes themselves: rows that expire while this runs wait for the next prune.
      const result = await runPrune({
        vacuum: plan.pins.vacuum === true,
        walCheckpoint: plan.pins.checkpoint === true,
        dryRun: false,
        maxRows: ceiling,
      });
      const deleted = COUNTED.reduce((sum, [key]) => sum + result[key], 0);
      const changed = deleted > 0 || result.vacuumed || result.walCheckpointed;
      if (!result.limitReached) return { changed };
      const left = await runPrune({ vacuum: false, walCheckpoint: false, dryRun: true });
      const remaining = COUNTED.reduce((sum, [key]) => sum + left[key], 0);
      return {
        changed,
        note: `Deleted ${deleted} rows, the ceiling this approval covers; ${remaining} rows past retention remain. Ask again to prune them.`,
      };
    } finally {
      pruneRunning = false;
    }
  },
});
