import type { DecisionChoice } from "./question.js";

export type DecisionStatus = "open" | "answered" | "superseded";
export type DecisionOwnerType = "human" | "agent" | "unassigned";

/** The origin owns authorization. A thread's chat and waiting session are distinct identities. */
export interface DecisionOrigin {
  type: "task" | "thread";
  id: string;
  chatId: string | null;
  sessionKey: string | null;
}

/**
 * Where an answered decision applies. `origin` is the asking thread or task (the default). Wider scopes need the
 * owner's verified word or the local operator; they reach every turn they cover.
 */
export type DecisionScopeType = "origin" | "agent" | "project" | "org";

export interface DecisionScope {
  type: DecisionScopeType;
  id: string | null;
}

/** Frozen by the authorized answer transaction. Never reconstructed from actor labels. */
export interface DecisionAttribution {
  kind: "owner_card" | "ravi" | "ravi_recorded" | "operator";
  model: string | null;
  /** Only for a verified message relayed by the parent. */
  sourceExtent?: "whole" | "excerpt";
}

export interface Decision {
  id: string;
  origin: DecisionOrigin;
  key: string;
  /** Proposed while open; final once answered. */
  scope: DecisionScope;
  status: DecisionStatus;
  ownerType: DecisionOwnerType;
  ownerId: string | null;
  ask: string;
  /** The structured choice the question text was generated from; null for a free-text question. */
  choice: DecisionChoice | null;
  askedBy: string | null;
  askedAt: number;
  /** When the current wording of the question was asked; a source must not predate it. */
  revisedAt: number;
  answer: string | null;
  /** The option the answer chose, when it chose one; the answer text is that option's full text. */
  answerChoiceId: string | null;
  answeredBy: string | null;
  answeredAt: number | null;
  blocks: boolean;
  /** The owner's message that holds the answer, and the excerpt of it that binds it to this decision. */
  sourceMessageId: string | null;
  sourceExcerpt: string | null;
  /** Set when a later decision replaced this one; it leaves every turn's context and keeps its history. */
  supersededBy: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface DecisionAsk {
  key: string;
  ask: string;
  /** The structured choice; when present, `ask` must be the text it generates. */
  choice?: DecisionChoice | null;
  ownerType?: DecisionOwnerType;
  ownerId?: string | null;
  blocks?: boolean;
  actor?: string;
  /** Proposed scope; the answer settles it. */
  scope?: DecisionScope;
  /**
   * Set by a wait whose `--ref` names a decision: inside the write, the open decision under `key` must be exactly this
   * one, or the ask is refused (`DECISION_REF_NOT_OPEN`) and nothing changes.
   */
  expectDecisionId?: string;
}
