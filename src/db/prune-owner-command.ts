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

type PruneRunner = (options: { vacuum: boolean; walCheckpoint: boolean; dryRun: boolean }) => Promise<DbPruneResult>;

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
    },
  };
}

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
            `No pedido seriam ${total(plan)} linha(s): ${counts}. Na aprovação apaga o que estiver vencido naquele momento.`,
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
            `When asked that is ${total(plan)} row(s): ${counts}. The approval deletes what is past retention at that moment.`,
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
    const result = await runPrune({
      vacuum: plan.pins.vacuum === true,
      walCheckpoint: plan.pins.checkpoint === true,
      dryRun: false,
    });
    return { changed: COUNTED.some(([key]) => result[key] > 0) || result.vacuumed || result.walCheckpointed };
  },
});
