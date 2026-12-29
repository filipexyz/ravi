import { runThreadMutation } from "../threads/schema-fence.js";
import { randomUUID } from "node:crypto";
import { executeWrite } from "../db/write-retry.js";
import { getDb } from "../router/router-db.js";
import { DecisionError, normalizeDecisionKey, parseDecisionOwner, sameDecisionScope } from "./model.js";
import {
  parseDecisionChoice,
  formatDecisionChoice,
  readStoredDecisionChoice,
  serializeDecisionChoice,
} from "./question.js";
import type { Decision, DecisionAttribution, DecisionAsk, DecisionOrigin, DecisionScope } from "./types.js";

export interface DecisionRow {
  id: string;
  origin_type: DecisionOrigin["type"];
  origin_id: string;
  chat_id: string | null;
  session_key: string | null;
  key: string;
  status: Decision["status"];
  owner_type: Decision["ownerType"];
  owner_id: string | null;
  ask: string;
  asked_by: string | null;
  asked_at: number;
  answer: string | null;
  answered_by: string | null;
  answered_at: number | null;
  blocks: number;
  revised_at: number | null;
  scope_type: DecisionScope["type"] | null;
  scope_id: string | null;
  source_message_id: string | null;
  source_excerpt: string | null;
  superseded_by: string | null;
  choice_json: string | null;
  answer_choice_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

export function decisionFromRow(row: DecisionRow): Decision {
  return {
    id: row.id,
    origin: { type: row.origin_type, id: row.origin_id, chatId: row.chat_id, sessionKey: row.session_key },
    key: row.key,
    scope: { type: row.scope_type ?? "origin", id: row.scope_id ?? null },
    status: row.status,
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    ask: row.ask,
    choice: readStoredDecisionChoice(row.choice_json),
    askedBy: row.asked_by,
    askedAt: row.asked_at,
    // Rows from before `revised_at` existed: a re-asked one (revision > 1) takes its last change as the cutoff.
    revisedAt: row.revised_at ?? (row.revision > 1 ? row.updated_at : row.asked_at),
    answer: row.answer,
    answerChoiceId: row.answer_choice_id ?? null,
    answeredBy: row.answered_by,
    answeredAt: row.answered_at,
    blocks: row.blocks === 1,
    sourceMessageId: row.source_message_id ?? null,
    sourceExcerpt: row.source_excerpt ?? null,
    supersededBy: row.superseded_by ?? null,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getDecision(id: string): Decision | null {
  const row = getDb().query("SELECT * FROM decisions WHERE id=?").get(id) as DecisionRow | null;
  return row ? decisionFromRow(row) : null;
}

export function listDecisions(origin?: Pick<DecisionOrigin, "type" | "id">, openOnly = false): Decision[] {
  const where = ["1=1"];
  const params: string[] = [];
  if (origin) {
    where.push("origin_type=? AND origin_id=?");
    params.push(origin.type, origin.id);
  }
  if (openOnly) where.push("status='open'");
  return (
    getDb()
      .query(`SELECT * FROM decisions WHERE ${where.join(" AND ")} ORDER BY status='open' DESC,asked_at,id`)
      .all(...params) as DecisionRow[]
  ).map(decisionFromRow);
}

export interface DecisionWaitSummary {
  openDecisionCount: number;
  pendingAnswerCount: number;
  uncertainAnswerCount: number;
}

const PENDING_ANSWER_SQL = `SELECT 1 FROM decision_deliveries x
          WHERE x.decision_id=d.id AND x.kind='answer' AND x.status NOT IN ('delivered','superseded')`;

/** A task may own a decision without a thread session key. */
export function hasSessionDecisionWait(sessionKey: string, taskId?: string | null): boolean {
  return Boolean(
    getDb()
      .query(`SELECT 1 FROM decisions d WHERE
    (d.session_key=? OR (d.origin_type='task' AND d.origin_id=?)) AND
    (d.status='open' OR EXISTS (${PENDING_ANSWER_SQL})) LIMIT 1`)
      .get(sessionKey, taskId ?? null),
  );
}

/** Read-only counts per origin; answer delivery means dispatcher admission, not completed work. */
export function getDecisionWaitSummary(origin: Pick<DecisionOrigin, "type" | "id">): DecisionWaitSummary {
  return getDb()
    .query<DecisionWaitSummary, [string, string]>(`
      SELECT
        COUNT(CASE WHEN d.status='open' THEN 1 END) AS openDecisionCount,
        COUNT(CASE WHEN EXISTS (
          ${PENDING_ANSWER_SQL}
        ) THEN 1 END) AS pendingAnswerCount,
        COUNT(CASE WHEN EXISTS (
          SELECT 1 FROM decision_deliveries x
          WHERE x.decision_id=d.id AND x.kind='answer' AND x.status='uncertain'
        ) THEN 1 END) AS uncertainAnswerCount
      FROM decisions d WHERE d.origin_type=? AND d.origin_id=?
    `)
    .get(origin.type, origin.id)!;
}

export function validateDecisionAsk(input: DecisionAsk): DecisionAsk {
  const key = normalizeDecisionKey(input.key);
  const ask = input.ask?.trim();
  if (!ask) throw new DecisionError("DECISION_INVALID_ASK", "A non-empty question is required.", { exitCode: 2 });
  const owner = parseDecisionOwner(
    input.ownerType && input.ownerType !== "unassigned" ? `${input.ownerType}:${input.ownerId ?? ""}` : "unassigned",
  );
  const choice = input.choice ?? null;
  // The text every reader sees is generated from the choice; a different text would show one thing and accept another.
  // Whoever built the choice (CLI, card, a future adapter), it is written only in its canonical, valid form: the same
  // rules as --choice-json, so what is stored always reads back as written.
  if (choice) {
    let canonical: string;
    try {
      canonical = serializeDecisionChoice(parseDecisionChoice(serializeDecisionChoice(choice)));
    } catch (error) {
      const invalid = new DecisionError(
        "DECISION_INVALID_ASK",
        error instanceof Error ? error.message : String(error),
        { exitCode: 2 },
      );
      invalid.cause = error;
      throw invalid;
    }
    if (canonical !== serializeDecisionChoice(choice))
      throw new DecisionError("DECISION_INVALID_ASK", "The choice is not in its canonical form (one-line texts).", {
        exitCode: 2,
      });
  }
  if (choice && formatDecisionChoice(choice) !== ask)
    throw new DecisionError("DECISION_INVALID_ASK", "The question text must be the one its choice generates.", {
      exitCode: 2,
    });
  return { ...input, ...owner, key, ask, choice, scope: input.scope ?? { type: "origin", id: null } };
}

export function validateDecisionAnswer(answer: string): string {
  const text = answer?.trim();
  if (!text) throw new DecisionError("DECISION_INVALID_ANSWER", "A non-empty answer is required.", { exitCode: 2 });
  return text;
}

export function askDecisionRecord(origin: DecisionOrigin, raw: DecisionAsk): { decision: Decision; created: boolean } {
  const input = validateDecisionAsk(raw);
  return decisionWrite((db) => {
    const existing = listDecisions(origin, true).find((d) => d.key === input.key);
    // A wait that named a decision updates that decision only: answered or replaced since the check, it is refused here.
    if (input.expectDecisionId !== undefined && existing?.id !== input.expectDecisionId)
      throw new DecisionError(
        "DECISION_REF_NOT_OPEN",
        `--ref names ${input.expectDecisionId}, which is not an open decision of this thread.`,
        { exitCode: 2 },
      );
    if (existing && (existing.origin.chatId !== origin.chatId || existing.origin.sessionKey !== origin.sessionKey))
      throw new DecisionError("DECISION_ORIGIN_MISMATCH", "Decision origin changed.");
    const now = Date.now();
    const id = existing?.id ?? `dec_${randomUUID().replaceAll("-", "")}`;
    if (
      existing &&
      existing.ask === input.ask &&
      // Same text, different choices (ids, risk, recommended option) is a new revision: the card would differ.
      choiceText(existing.choice) === choiceText(input.choice ?? null) &&
      existing.ownerType === input.ownerType &&
      existing.ownerId === (input.ownerId ?? null) &&
      existing.blocks === Boolean(input.blocks) &&
      sameDecisionScope(existing.scope, input.scope!)
    ) {
      return { decision: existing, created: false };
    }
    if (existing) {
      runThreadMutation(
        db,
        "UPDATE decisions SET ask=?,choice_json=?,owner_type=?,owner_id=?,blocks=?,scope_type=?,scope_id=?,revised_at=?,updated_at=?,revision=revision+1 WHERE id=?",
        input.ask,
        choiceText(input.choice ?? null),
        input.ownerType!,
        input.ownerId ?? null,
        input.blocks ? 1 : 0,
        input.scope!.type,
        input.scope!.id,
        now,
        now,
        id,
      );
    } else {
      runThreadMutation(
        db,
        `INSERT INTO decisions(id,origin_type,origin_id,chat_id,session_key,key,status,owner_type,owner_id,ask,choice_json,asked_by,asked_at,revised_at,blocks,scope_type,scope_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'open',?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        origin.type,
        origin.id,
        origin.chatId,
        origin.sessionKey,
        input.key,
        input.ownerType!,
        input.ownerId ?? null,
        input.ask,
        choiceText(input.choice ?? null),
        input.actor ?? null,
        now,
        now,
        input.blocks ? 1 : 0,
        input.scope!.type,
        input.scope!.id,
        now,
        now,
      );
    }
    const decision = getDecision(id)!;
    appendHistory(decision, "asked", input.actor);
    if (origin.type === "thread") enqueueDelivery(decision, "question");
    return { decision, created: !existing };
  });
}

/**
 * Open thread decisions with no owner, oldest first: each one reaches nobody until it gets one. Only a thread that is
 * still there and not closed: a thread cannot close with an open decision (`THREAD_DECISIONS_PENDING`), but a row from
 * before that rule could, and it gets no card it could never answer; filtered here, so such rows never take the batch
 * (review N3 #1604).
 */
export function listUnownedOpenThreadDecisions(limit = 25): Decision[] {
  const rows = getDb()
    .query(
      `SELECT * FROM decisions WHERE origin_type='thread' AND status='open' AND (owner_type='unassigned' OR owner_id IS NULL)
        AND EXISTS (SELECT 1 FROM slack_thread_lifecycle l WHERE l.request_id=decisions.origin_id AND l.closed_at IS NULL
          AND l.status NOT IN ('closed','failed'))
      ORDER BY created_at LIMIT ?`,
    )
    .all(limit) as DecisionRow[];
  return rows.map(decisionFromRow);
}

/**
 * Give an open thread decision that has no owner its human owner, as a new revision delivered again (thread card and
 * the owner's direct copy). The wording and the time it was asked stay: a message the owner wrote after the question
 * still answers it. Returns null when the decision is no longer open or already has an owner.
 */
export function assignUnownedThreadDecisionOwner(id: string, ownerId: string, actor: string): Decision | null {
  return decisionWrite((db) => {
    const now = Date.now();
    const changed = runThreadMutation(
      db,
      // The answer cutoff stays where it was: a row from before `revised_at` existed reads it from `asked_at` (revision 1)
      // or `updated_at` (re-asked), so it is written down before this update moves `updated_at` (review B1 #1604).
      `UPDATE decisions SET owner_type='human',owner_id=?,updated_at=?,revision=revision+1,
        revised_at=COALESCE(revised_at, CASE WHEN revision>1 THEN updated_at ELSE asked_at END)
      WHERE id=? AND origin_type='thread' AND status='open' AND (owner_type='unassigned' OR owner_id IS NULL)`,
      ownerId,
      now,
      id,
    ).changes;
    if (!changed) return null;
    const decision = getDecision(id)!;
    appendHistory(decision, "asked", actor);
    enqueueDelivery(decision, "question");
    return decision;
  });
}

const ORIGIN_SCOPE: DecisionScope = { type: "origin", id: null };

/** The stored form of a choice: canonical text, or null for a free-text question. */
function choiceText(choice: Decision["choice"] | null | undefined): string | null {
  return choice ? serializeDecisionChoice(choice) : null;
}

/**
 * Record the answer. The scope it settles is explicit: a caller that does not pass one leaves the decision in its
 * origin, so a proposed wide scope never takes effect without the path that checked its authority.
 */
export function answerDecisionRecord(
  id: string,
  raw: string,
  actor?: string,
  scope: DecisionScope = ORIGIN_SCOPE,
  choiceId: string | null = null,
  attribution?: DecisionAttribution,
): Decision {
  const answer = validateDecisionAnswer(raw);
  return decisionWrite((db) => {
    const old = getDecision(id);
    if (!old) throw new DecisionError("DECISION_NOT_FOUND", "Decision not found.");
    if (old.status !== "open") throw new DecisionError("DECISION_NOT_OPEN", "Answered decisions are immutable.");
    const now = Date.now();
    runThreadMutation(
      db,
      "UPDATE decisions SET status='answered',answer=?,answer_choice_id=?,answered_by=?,answered_at=?,scope_type=?,scope_id=?,updated_at=?,revision=revision+1 WHERE id=? AND status='open'",
      answer,
      choiceId,
      actor ?? null,
      now,
      scope.type,
      scope.id,
      now,
      id,
    );
    const decision = getDecision(id)!;
    appendHistory(decision, "answered", actor, { ...decision, attribution });
    if (old.origin.type === "thread") enqueueDelivery(decision, "answer");
    return decision;
  });
}

/** Read only the matching transition on an already authorized decision. Actor text is never proof. */
function transitionSnapshot(decision: Decision, type: "answered" | "superseded") {
  const row = getDb()
    .query("SELECT snapshot_json FROM decision_history WHERE decision_id=? AND type=? ORDER BY id LIMIT 1")
    .get(decision.id, type) as { snapshot_json: string } | null;
  if (!row) return null;
  try {
    const recorded = JSON.parse(row.snapshot_json);
    if (
      recorded?.id !== decision.id ||
      recorded.status !== type ||
      recorded.answeredAt !== decision.answeredAt ||
      recorded.revision !== decision.revision
    )
      return null;
    return recorded;
  } catch {
    // no-cause: Unreadable history supplies no proof. Never display or infer its contents.
    return null;
  }
}

export function decisionAttribution(decision: Decision): DecisionAttribution | null {
  if (decision.origin.type !== "thread" || decision.answeredAt === null) return null;
  const attribution = transitionSnapshot(decision, "answered")?.attribution;
  if (!attribution) return null;
  const { kind, model, sourceExtent } = attribution;
  if (kind === "operator") return { kind, model: null };
  if (kind === "owner_card") return decision.sourceMessageId ? { kind, model: null } : null;
  if (kind !== "ravi" && kind !== "ravi_recorded") return null;
  if ((kind === "ravi_recorded") !== Boolean(decision.sourceMessageId)) return null;
  const safeModel = decisionModelName(model);
  if (kind === "ravi_recorded") {
    if (sourceExtent !== "whole" && sourceExtent !== "excerpt") return null;
    return { kind, model: safeModel, sourceExtent };
  }
  return { kind, model: safeModel };
}

type WaitRetirement = "closed" | "acknowledged" | "replaced";

/** An old or unverifiable snapshot proves only that this unanswered wait ended. */
export function decisionRetirement(decision: Decision): WaitRetirement | null {
  if (decision.origin.type !== "thread" || decision.status !== "superseded" || decision.answeredAt !== null)
    return null;
  const snapshot = transitionSnapshot(decision, "superseded");
  if (snapshot?.updatedAt !== decision.updatedAt) return "closed";
  const kind = snapshot.retirement;
  return kind === "acknowledged" || kind === "replaced" ? kind : "closed";
}

export function decisionModelName(value: unknown): string | null {
  return typeof value === "string" && value.length <= 64 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\[1m\])?$/.test(value)
    ? value
    : null;
}

function appendHistory(
  decision: Decision,
  type: "asked" | "answered" | "superseded" | "answer-source" | "card-form-opened" | "card-click",
  actor?: string,
  snapshot: unknown = decision,
): void {
  runThreadMutation(
    getDb(),
    "INSERT INTO decision_history(decision_id,type,actor,snapshot_json,created_at) VALUES (?,?,?,?,?)",
    decision.id,
    type,
    actor ?? null,
    JSON.stringify(snapshot),
    Date.now(),
  );
}

/** The verified source of an answer, kept as structured history so a free-text label can never imitate it. */
export function recordDecisionAnswerSource(
  decision: Decision,
  source: { contactId: string; messageId: string; excerpt: string },
  actor: string,
): void {
  runThreadMutation(
    getDb(),
    "UPDATE decisions SET source_message_id=?,source_excerpt=? WHERE id=?",
    source.messageId,
    source.excerpt,
    decision.id,
  );
  appendHistory(decision, "answer-source", actor, { decisionId: decision.id, ...source });
}

/** The task path answers through the task projection (origin scope); the checked scope is settled right after. */
export function settleAnsweredDecisionScope(id: string, scope: DecisionScope): void {
  runThreadMutation(
    getDb(),
    "UPDATE decisions SET scope_type=?,scope_id=? WHERE id=? AND status='answered'",
    scope.type,
    scope.id,
    id,
  );
}

/**
 * A later answered decision replaces an earlier one: the old leaves every turn's context and keeps its answer and
 * history, pointing at its replacement. Both must be answered; a decision never replaces itself.
 */
export function supersedeDecisionRecord(oldId: string, newId: string, actor: string, now = Date.now()): Decision {
  return decisionWrite((db) => {
    const old = getDecision(oldId);
    const replacement = getDecision(newId);
    if (!old || !replacement) throw new DecisionError("DECISION_NOT_FOUND", "Decision not found.");
    if (oldId === newId)
      throw new DecisionError("DECISION_NOT_ANSWERED", "A decision cannot replace itself.", { exitCode: 2 });
    if (old.status !== "answered" || replacement.status !== "answered")
      throw new DecisionError(
        "DECISION_NOT_ANSWERED",
        "Only an answered decision replaces another answered decision.",
        {
          exitCode: 2,
        },
      );
    if ((replacement.answeredAt ?? 0) < (old.answeredAt ?? 0))
      throw new DecisionError(
        "DECISION_NOT_ANSWERED",
        "The replacement must be answered after the decision it replaces.",
        {
          exitCode: 2,
        },
      );
    runThreadMutation(
      db,
      "UPDATE decisions SET status='superseded',superseded_by=?,updated_at=? WHERE id=? AND status='answered'",
      newId,
      now,
      oldId,
    );
    // An answer not yet admitted is withdrawn, including one being published: the publication's completion only
    // updates a row still `publishing`, and admission refuses a superseded decision.
    runThreadMutation(
      db,
      "UPDATE decision_deliveries SET status='superseded' WHERE decision_id=? AND kind='answer' AND status IN ('pending','failed','publishing','published')",
      oldId,
    );
    const superseded = getDecision(oldId)!;
    appendHistory(superseded, "superseded", actor, { ...superseded, supersededBy: newId });
    return superseded;
  });
}

/** Most decisions a turn carries; the newest win. */
export const DECISIONS_IN_FORCE_LIMIT = 20;

/**
 * Answered decisions that cover a turn: org, the turn's agent, the session's project and the thread whose waiting
 * session this is. Superseded decisions and open questions never count. Newest first.
 */
export function listDecisionsInForce(input: {
  /** Org decisions only reach agents that work for the org (see the prompt section); false leaves them out. */
  includeOrg?: boolean;
  agentId?: string | null;
  projectId?: string | null;
  sessionKey?: string | null;
  limit?: number;
}): Decision[] {
  const clauses = input.includeOrg === false ? ["0"] : ["scope_type = 'org'"];
  const params: string[] = [];
  if (input.agentId) {
    clauses.push("(scope_type = 'agent' AND scope_id = ?)");
    params.push(input.agentId);
  }
  if (input.projectId) {
    clauses.push("(scope_type = 'project' AND scope_id = ?)");
    params.push(input.projectId);
  }
  if (input.sessionKey) {
    clauses.push("(scope_type = 'origin' AND origin_type = 'thread' AND session_key = ?)");
    params.push(input.sessionKey);
  }
  const limit = Math.max(1, Math.min(input.limit ?? DECISIONS_IN_FORCE_LIMIT, DECISIONS_IN_FORCE_LIMIT));
  return (
    getDb()
      .query(
        `SELECT * FROM decisions WHERE status = 'answered' AND (${clauses.join(" OR ")})
         ORDER BY answered_at DESC, id DESC LIMIT ${limit}`,
      )
      .all(...params) as DecisionRow[]
  ).map(decisionFromRow);
}

/**
 * A wait that asked this decision was retired without an answer (a newer report replaced it, or the parent
 * acknowledged it): the open question is superseded so it no longer blocks the thread, and its unsent question
 * notice is dropped. History keeps the question. A no-op when the decision is no longer open.
 */
export function retireDecisionForWait(
  decisionId: string,
  reason: string,
  now = Date.now(),
  retirement: WaitRetirement = "closed",
  detail?: Record<string, string>,
): boolean {
  return decisionWrite((db) => {
    const current = getDecision(decisionId);
    if (!current || current.status !== "open") return false;
    runThreadMutation(
      db,
      "UPDATE decisions SET status='superseded', updated_at=? WHERE id=? AND status='open'",
      now,
      decisionId,
    );
    runThreadMutation(
      db,
      "UPDATE decision_deliveries SET status='superseded' WHERE decision_id=? AND kind='question' AND status IN ('pending','failed')",
      decisionId,
    );
    const retired = getDecision(decisionId)!;
    appendHistory(retired, "superseded", reason, { ...retired, retirement, ...(detail ? { detail } : {}) });
    return true;
  });
}

function enqueueDelivery(decision: Decision, kind: "question" | "answer"): void {
  runThreadMutation(
    getDb(),
    "INSERT INTO decision_deliveries(id,decision_id,kind,revision,created_at) VALUES (?,?,?,?,?)",
    `decision:${decision.id}:${kind}:${decision.revision}`,
    decision.id,
    kind,
    decision.revision,
    Date.now(),
  );
}

export function decisionWrite<T>(fn: (db: ReturnType<typeof getDb>) => T): T {
  const db = getDb();
  return db.inTransaction ? fn(db) : executeWrite(db, fn);
}

/**
 * A card form a channel opened for the decision's owner: the platform's id of that form, who it was opened for and the
 * card it came from. A submitted form counts only when it matches one of these (`findDecisionCardForm`), so a form
 * the channel did not open from the real card (another app's, an agent's) never answers.
 */
export interface DecisionCardForm {
  /** Structured effects offered when the form opened, bound to this revision. */
  visibleOptionIds?: readonly string[];
  formId: string;
  revision: number;
  /** The platform sender the form was opened for. */
  senderId: string;
  channel: string;
  chatId: string;
  threadId: string;
}

export function recordDecisionCardForm(decision: Decision, form: DecisionCardForm): void {
  appendHistory(decision, "card-form-opened", `${form.channel}:${form.senderId}`, form);
}

export function findDecisionCardForm(decisionId: string, formId: string): DecisionCardForm | null {
  const rows = getDb()
    .query(
      "SELECT snapshot_json AS snapshot FROM decision_history WHERE decision_id=? AND type='card-form-opened' ORDER BY id DESC LIMIT 50",
    )
    .all(decisionId) as Array<{ snapshot: string }>;
  for (const row of rows) {
    let form: Partial<DecisionCardForm>;
    try {
      form = JSON.parse(row.snapshot) as Partial<DecisionCardForm>;
    } catch {
      // no-cause: A history row that is not a card form never binds a submission.
      continue;
    }
    if (form.formId === formId) return form as DecisionCardForm;
  }
  return null;
}

/**
 * A click on one of the card's option buttons, recorded by the channel adapter that received it from the platform
 * (after checking the clicked message is the decision's real card, the revision is current and the person is its
 * owner). The process that records the answer accepts a click only when it matches one of these
 * (`findDecisionCardClick`), so a click event published on the local bus by anyone else never answers.
 */
export interface DecisionCardClick {
  /** The platform's identity of this click (Slack: channel, message ts, action ts and user). Never leaves the record. */
  clickId: string;
  /**
   * The local, opaque reference of this click (`card-click:<uuid>`): the only one the answer carries, so reading the
   * decision never shows the conversation, the card, the moment or the person of the click.
   */
  ref: string;
  revision: number;
  optionId: string;
  /** The platform sender who clicked. */
  senderId: string;
  channel: string;
  /** The account and instance of the channel the click came through: part of the click's destination. */
  accountId: string;
  instanceId: string;
  chatId: string;
  threadId: string;
}

/**
 * Records a click once per click id, in one statement (a redelivered click, or the same click handled twice at the
 * same time, never adds a second row), and returns the stored click: the new one, or the one already recorded with
 * its original reference.
 */
export function recordDecisionCardClick(decision: Decision, click: Omit<DecisionCardClick, "ref">): DecisionCardClick {
  const stored: DecisionCardClick = { ...click, ref: `card-click:${randomUUID()}` };
  runThreadMutation(
    getDb(),
    `INSERT INTO decision_history(decision_id,type,actor,snapshot_json,created_at)
     SELECT ?,'card-click',?,?,? WHERE NOT EXISTS (
       SELECT 1 FROM decision_history WHERE decision_id=? AND type='card-click' AND json_extract(snapshot_json,'$.clickId')=?
     )`,
    decision.id,
    `${click.channel}:${click.senderId}`,
    JSON.stringify(stored),
    Date.now(),
    decision.id,
    click.clickId,
  );
  const found = findDecisionCardClick(decision.id, click.clickId);
  if (!found) throw new Error("The card click was not recorded.");
  return found;
}

/** The click recorded for this decision under this click id, however many other clicks the decision has. */
export function findDecisionCardClick(decisionId: string, clickId: string): DecisionCardClick | null {
  const row = getDb()
    .query(
      "SELECT snapshot_json AS snapshot FROM decision_history WHERE decision_id=? AND type='card-click' AND json_extract(snapshot_json,'$.clickId')=? ORDER BY id LIMIT 1",
    )
    .get(decisionId, clickId) as { snapshot: string } | null;
  if (!row) return null;
  try {
    const click = JSON.parse(row.snapshot) as Partial<DecisionCardClick>;
    return typeof click.ref === "string" ? (click as DecisionCardClick) : null;
  } catch {
    // no-cause: A history row that is not a card click never binds an answer.
    return null;
  }
}
