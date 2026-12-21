import "reflect-metadata";
import { z } from "zod";
import { Arg, Command, CommandAccess, Group, Option, Returns, Scope } from "../decorators.js";
import { contractDryRun, contractFail } from "../agent-contract.js";
import { buildCliOffsetPagination, parseCliListLimit, parseCliListOffset } from "../pagination.js";
import { strictOffsetPaginationReturnSchema } from "./operational-return-schemas.js";
import { latestLocalInboxEventOf, markLocalInboxItem, peekLocalInboxItem } from "../../inbox/local-db.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { firstBootstrapDependent, isBootstrap, retainedBootstrap } from "../../runtime/start-admission-inbox.js";
import { publishSessionPrompt } from "../../omni/session-stream.js";
import {
  RETAINED_START_SOURCE_TYPE,
  RETAINED_START_TTL_MS,
  claimRetainedStart,
  classifyRetainedStart,
  isRetainedStartClaimed,
  listRetainedStarts,
  needsIdentityReview,
  resolveRetainedStartTarget,
} from "../../runtime/start-admission-resume.js";

const RESUME_OP = "sessions retained resume";
/** Closing events written by the daemon pass; only expired and superseded may be overridden with --force. */
const CLOSING_EVENTS = [
  "resume_resumed",
  "resume_failed",
  "resume_invalid",
  "resume_expired",
  "resume_superseded",
  "resume_requeued",
] as const;
const FORCEABLE_CLOSINGS = new Set(["resume_expired", "resume_superseded"]);

/**
 * Stable refusal codes for `resume`, so automation can tell what --force can override:
 * RETAINED_START_EXPIRED and RETAINED_START_SUPERSEDED can; NOT_FOUND, INVALID, CLAIMED and CLOSED cannot.
 */
function refuse(
  code: string,
  message: string,
  itemId: string,
  asJson: boolean | undefined,
  suggestedAction?: string,
): never {
  return contractFail(RESUME_OP, code, message, {
    asJson,
    diagnostic: errorDiagnostic(message, { operation: RESUME_OP, code }),
    details: { itemId, ...(suggestedAction ? { suggestedAction } : {}) },
  });
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

const retainedStartReturnSchema = z.object({
  itemId: z.string(),
  sessionName: z.string(),
  status: z.string(),
  refusedAt: z.string(),
  ageMinutes: z.number(),
  /** What the daemon will do on its next pass; `claimed` = a resume owns it and it never runs again. */
  plan: z.enum(["resumed", "superseded", "expired", "deferred", "failed", "invalid", "claimed"]),
  preview: z.string(),
});

const retainedListReturnSchema = z.object({
  ttlMinutes: z.number(),
  total: z.number(),
  pagination: strictOffsetPaginationReturnSchema,
  items: z.array(retainedStartReturnSchema),
});

const retainedResumeReturnSchema = z.object({
  ok: z.boolean(),
  itemId: z.string(),
  sessionName: z.string(),
  requeuedAt: z.string(),
});

function describe(item: ReturnType<typeof listRetainedStarts>[number], now: number) {
  const decision = classifyRetainedStart(item, now);
  const prompt = decision.envelope?.prompt.prompt ?? "";
  const dependency = item.metadata.waitingForBootstrap;
  if (dependency && decision.envelope && decision.outcome === "resumed") {
    const root = retainedBootstrap(decision.envelope.sessionKey);
    if (!root || root.ended || root.receipt !== dependency) decision.outcome = "invalid";
    else if (!root.admitted || firstBootstrapDependent(root.receipt)?.id !== item.id) decision.outcome = "deferred";
  }
  return {
    itemId: item.id,
    sessionName: decision.sessionName,
    status: item.status,
    refusedAt: new Date(decision.occurredAt).toISOString(),
    ageMinutes: Math.round((now - decision.occurredAt) / 60_000),
    // A claimed item may already have reached the provider; it is listed but never run again.
    plan: item.status === "assigned" || isRetainedStartClaimed(item.id) ? ("claimed" as const) : decision.outcome,
    preview:
      (needsIdentityReview(item) ? "[Verify original session before resubmitting] " : "") +
      prompt.replace(/\s+/g, " ").slice(0, 120),
  };
}

@Group({
  name: "sessions.retained",
  description: "Requests refused for lack of runtime capacity and saved for resume",
})
export class SessionRetainedCommands {
  constructor(
    private readonly dependencies: {
      publishSessionPrompt: (sessionName: string, payload: Record<string, unknown>) => Promise<void>;
    } = { publishSessionPrompt },
  ) {}

  @Scope("admin")
  @Command({ name: "list", description: "List saved capacity refusals and what the daemon will do with each" })
  @CommandAccess({ kind: "read", resource: "sessions.retained", action: "list", risk: "low" })
  @Returns(retainedListReturnSchema)
  list(
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of saved refusals to skip" }) offset?: string,
  ) {
    const now = Date.now();
    const all = listRetainedStarts();
    const pageLimit = parseCliListLimit(limit);
    const pageOffset = parseCliListOffset(offset);
    const items = all.slice(pageOffset, pageOffset + pageLimit).map((item) => describe(item, now));
    const pagination = buildCliOffsetPagination({
      baseCommand: ["ravi", "sessions", "retained", "list"],
      limit: pageLimit,
      offset: pageOffset,
      returned: items.length,
      total: all.length,
    });
    const payload = { ttlMinutes: RETAINED_START_TTL_MS / 60_000, total: all.length, pagination, items };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    if (items.length === 0) {
      console.log("No saved capacity refusals.");
      return payload;
    }
    console.log(`\nSaved capacity refusals (${items.length}), oldest first:\n`);
    for (const item of items) {
      console.log(`- ${item.itemId}  ${item.sessionName}  ${item.ageMinutes} min  → ${item.plan}`);
      console.log(`  ${item.preview}`);
    }
    return payload;
  }

  @Scope("admin")
  @Command({
    name: "resume",
    description: "Put one saved request back on its session's prompt queue (dry-run unless --execute)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions.retained",
    action: "resume",
    risk: "medium",
    requiresConfirmation: true,
  })
  @Returns(retainedResumeReturnSchema)
  async resume(
    @Arg("item", { description: "Inbox item id of the saved request" }) itemId: string,
    @Option({
      flags: "--force",
      description:
        "Override supersession or expiry for ordinary requests. Cannot renew an expired first instruction or detach a supplement.",
    })
    force?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Requeue the request; default is a dry-run (exit 3)" })
    execute?: boolean,
  ) {
    const item = peekLocalInboxItem(itemId);
    if (!item || item.sourceDomain !== "system" || item.sourceType !== RETAINED_START_SOURCE_TYPE) {
      refuse(
        "RETAINED_START_NOT_FOUND",
        `No saved capacity refusal with id ${itemId}.`,
        itemId,
        asJson,
        "ravi sessions retained list",
      );
    }
    if (needsIdentityReview(item)) {
      refuse(
        "RETAINED_START_UNVERIFIED",
        "The original session cannot be verified. Check the saved request and destination before submitting a new request. Archive the old receipt after review.",
        itemId,
        asJson,
        "ravi sessions retained list",
      );
    }
    // Republishing strips the dependency and the original FIFO position. Only
    // the ordered pass may run this receipt, even when --force was requested.
    if (item.metadata.waitingForBootstrap) {
      refuse(
        "RETAINED_START_DEPENDENT",
        "A saved supplement cannot run independently. Resume its first instruction or archive this supplement.",
        itemId,
        asJson,
      );
    }
    const now = Date.now();
    const plan = describe(item, now);
    const decision = classifyRetainedStart(item, now);
    if (!decision.envelope) {
      refuse("RETAINED_START_INVALID", `Saved request ${itemId} has no usable prompt envelope.`, itemId, asJson);
    }
    if (isBootstrap(decision.envelope.prompt)) {
      if (decision.outcome === "expired" || latestLocalInboxEventOf(item.id, ["resume_expired"])) {
        refuse(
          "RETAINED_BOOTSTRAP_EXPIRED",
          "The first instruction expired. Force cannot renew its deadline. Check prior effects before issuing a new request.",
          itemId,
          asJson,
        );
      }
      const root = retainedBootstrap(decision.envelope.sessionKey);
      if (root?.item.id === item.id && root.abandoned)
        refuse("RETAINED_START_CLOSED", "The original receipt was abandoned.", itemId, asJson);
    }
    const open = item.status === "open" || item.status === "seen" || item.status === "assigned";
    let blocker: "expired" | "superseded" | null = null;
    if (open) {
      if (item.status === "assigned" || isRetainedStartClaimed(item.id)) {
        refuse(
          "RETAINED_START_CLAIMED",
          `Saved request ${itemId} was already claimed by a resume and may have run; it is not run twice.`,
          itemId,
          asJson,
        );
      }
      if (decision.outcome === "expired" || decision.outcome === "superseded") blocker = decision.outcome;
    } else {
      // Closed by the daemon: only an expired or superseded outcome can be overridden, and only with --force.
      const closing = latestLocalInboxEventOf(item.id, CLOSING_EVENTS);
      if (!closing || !FORCEABLE_CLOSINGS.has(closing)) {
        refuse(
          "RETAINED_START_CLOSED",
          `Saved request ${itemId} is closed (${closing ?? item.status}); it cannot be requeued.`,
          itemId,
          asJson,
        );
      }
      if (isRetainedStartClaimed(item.id)) {
        refuse(
          "RETAINED_START_CLAIMED",
          `Saved request ${itemId} was already claimed by a resume and may have run; it is not run twice.`,
          itemId,
          asJson,
        );
      }
      blocker = closing === "resume_expired" ? "expired" : "superseded";
    }
    if (blocker && !force) {
      refuse(
        blocker === "expired" ? "RETAINED_START_EXPIRED" : "RETAINED_START_SUPERSEDED",
        `Saved request ${itemId} is ${blocker}; pass --force to requeue it anyway.`,
        itemId,
        asJson,
        `ravi sessions retained resume ${itemId} --force --execute`,
      );
    }
    const envelope = decision.envelope!;
    const target = resolveRetainedStartTarget(envelope);
    if ("invalid" in target) refuse("RETAINED_START_INVALID", target.invalid, itemId, asJson);
    if (execute !== true) {
      contractDryRun(RESUME_OP, { ...plan, sessionName: target.sessionName, action: "requeue_prompt" }, { asJson });
    }
    // Win the same claim the daemon pass uses before publishing, so the two never both run the request.
    if (
      !claimRetainedStart(item.id, [item.status], "resume_requeue_claimed", {
        forced: Boolean(force),
        sessionName: target.sessionName,
      })
    ) {
      refuse(
        "RETAINED_START_CLAIMED",
        `Saved request ${itemId} was claimed by another resume while this one ran; it is not run twice.`,
        itemId,
        asJson,
      );
    }
    // Bound generations were requeued atomically by the claim. Other inputs use normal transport intake.
    try {
      if (envelope.sessionCreatedAt === undefined)
        await this.dependencies.publishSessionPrompt(
          target.sessionName,
          envelope.prompt as unknown as Record<string, unknown>,
        );
    } catch (error) {
      // The publish may have reached the broker: keep the claim so nothing runs the request a second time.
      markLocalInboxItem(item.id, "assigned", {
        preserveAbandonment: true,
        eventType: "resume_requeue_failed",
        actorType: "unknown",
        payload: { status: "assigned", error: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
    const requeuedAt = new Date().toISOString();
    markLocalInboxItem(item.id, "done", {
      preserveAbandonment: true,
      eventType: "resume_requeued",
      actorType: "unknown",
      payload: { status: "done", outcome: "requeued", requeuedAt, forced: Boolean(force) },
    });
    const result = { ok: true, itemId: item.id, sessionName: target.sessionName, requeuedAt };
    if (asJson) printJson(result);
    else console.log(`✓ Requeued ${item.id} on ${target.sessionName}.`);
    return result;
  }
}
