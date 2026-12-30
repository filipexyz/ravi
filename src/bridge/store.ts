import type { Database } from "bun:sqlite";
import { configureStateJournalMode, initializeStateSchema } from "../db/schema-owner.js";
import { assertDatabaseTargetAllowed, isSchemaConsumer, openStateDatabase } from "../db/state-boundary.js";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { BridgeError, type BridgeConversation, type BridgeTurnStatus } from "./protocol.js";

export interface Enrollment {
  id: string;
  orgId: string;
  installationId: string;
  runtimeId: string;
  issuer: string;
  issuerPublicKey: string;
  issuerKeyId: string;
  epoch: number;
  active: boolean;
}
export interface ConversationRow {
  id: string;
  enrollment_id: string;
  subject: string;
  project_id: string;
  agent_id: string;
  session_name: string;
  session_key: string;
  title: string;
  version: number;
  updated_at: number;
}
export interface TurnRow {
  id: string;
  conversation_id: string;
  status: BridgeTurnStatus;
  cancel_requested: number;
  lease_until: number;
  authority: string;
  created_at: number;
}
export interface OperatorControl {
  enrollmentId: string;
  epoch: number;
  enabledBy: string;
  enabledAt: number;
}
export class BridgeStore {
  readonly db: Database;
  constructor(path: string) {
    this.db = openStateDatabase(path, { create: true, strict: true });
    if (!isSchemaConsumer()) {
      if (path !== ":memory:") chmodSync(path, 0o600);
    }
    configureStateJournalMode(this.db);
    this.db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    try {
      initializeStateSchema(this.db, "bridge", () => this.initializeSchema());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS enrollments(id TEXT PRIMARY KEY, document TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL, subject TEXT NOT NULL,
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_name TEXT UNIQUE NOT NULL, session_key TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        status TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL, authority TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS active_turn ON turns(conversation_id) WHERE status IN ('queued','running','awaiting_approval');
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        role TEXT NOT NULL, text TEXT NOT NULL, turn_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(enrollment_id TEXT NOT NULL, subject TEXT NOT NULL, request_id TEXT NOT NULL,
        digest TEXT NOT NULL, result TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY(enrollment_id,subject,request_id));
      CREATE TABLE IF NOT EXISTS delegation_heads(enrollment_id TEXT NOT NULL, subject TEXT NOT NULL, project_id TEXT NOT NULL,
        revision INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(enrollment_id,subject,project_id));
      CREATE TABLE IF NOT EXISTS replays(jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gateway_receipts(enrollment_id TEXT NOT NULL,subject TEXT NOT NULL,operation_id TEXT NOT NULL,
        digest TEXT NOT NULL,status INTEGER,body TEXT,PRIMARY KEY(enrollment_id,subject,operation_id));
      CREATE TABLE IF NOT EXISTS events(conversation_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL,
        data TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(conversation_id,sequence));
      CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        capability TEXT NOT NULL, description TEXT NOT NULL, action_digest TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, enrollment_id TEXT,
        subject TEXT, request_id TEXT, operation TEXT NOT NULL, target TEXT, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operator_control(enrollment_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL,
        enabled_by TEXT NOT NULL, enabled_at INTEGER NOT NULL);`);
  }
  atomic<T>(run: () => T): T {
    return this.db.transaction(run).immediate();
  }
  enrollment(id: string): Enrollment | null {
    const row = this.db.query<{ document: string }, [string]>("SELECT document FROM enrollments WHERE id=?").get(id);
    return row ? JSON.parse(row.document) : null;
  }
  putEnrollment(value: Enrollment) {
    this.db
      .query("INSERT INTO enrollments VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document")
      .run(value.id, JSON.stringify(value));
  }
  /**
   * The operator's local switch that lets the Console run any gateway command with the operator's power. It holds
   * only for the enrollment and epoch it was turned on for: a new epoch or a revoked enrollment turns it off.
   */
  operatorControl(enrollmentId: string): OperatorControl | null {
    const enrollment = this.enrollment(enrollmentId);
    if (!enrollment?.active) return null;
    const row = this.db
      .query<{ epoch: number; enabled_by: string; enabled_at: number }, [string]>(
        "SELECT epoch,enabled_by,enabled_at FROM operator_control WHERE enrollment_id=?",
      )
      .get(enrollmentId);
    if (!row || row.epoch !== enrollment.epoch) return null;
    return { enrollmentId, epoch: row.epoch, enabledBy: row.enabled_by, enabledAt: row.enabled_at };
  }
  /** One authorization per installation: turning it on for one enrollment drops any other. */
  setOperatorControl(enrollmentId: string, epoch: number, enabledBy: string): void {
    this.db.query("DELETE FROM operator_control WHERE enrollment_id<>?").run(enrollmentId);
    this.db
      .query(
        "INSERT INTO operator_control VALUES (?,?,?,?) ON CONFLICT(enrollment_id) DO UPDATE SET epoch=excluded.epoch,enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at",
      )
      .run(enrollmentId, epoch, enabledBy, Date.now());
  }
  clearOperatorControl(): number {
    return this.db.query("DELETE FROM operator_control").run().changes;
  }
  conversation(id: string): ConversationRow | null {
    return this.db.query<ConversationRow, [string]>("SELECT * FROM conversations WHERE id=?").get(id);
  }
  turn(id: string): TurnRow | null {
    return this.db.query<TurnRow, [string]>("SELECT * FROM turns WHERE id=?").get(id);
  }
  activeTurn(conversationId: string): TurnRow | null {
    return this.db
      .query<TurnRow, [string]>(
        "SELECT * FROM turns WHERE conversation_id=? AND status IN ('queued','running','awaiting_approval')",
      )
      .get(conversationId);
  }
  authorizedConversation(id: string, enrollment: Enrollment, subject: string, projectId: string): ConversationRow {
    const row = this.conversation(id);
    if (!row || row.enrollment_id !== enrollment.id || row.subject !== subject || row.project_id !== projectId)
      throw new BridgeError("NOT_FOUND_OR_DENIED");
    return row;
  }
  event(conversationId: string, type: string, data: unknown) {
    this.db
      .query(`INSERT INTO events(conversation_id,sequence,type,data,created_at)
      VALUES (?,(SELECT COALESCE(MAX(sequence),0)+1 FROM events WHERE conversation_id=?),?,?,?)`)
      .run(conversationId, conversationId, type, JSON.stringify(data), Date.now());
  }
  setTurn(id: string, status: BridgeTurnStatus) {
    const turn = this.turn(id);
    if (!turn || !["queued", "running", "awaiting_approval"].includes(turn.status)) return;
    this.atomic(() => {
      this.db.query("UPDATE turns SET status=? WHERE id=?").run(status, id);
      this.db
        .query("UPDATE conversations SET version=version+1,updated_at=? WHERE id=?")
        .run(Date.now(), turn.conversation_id);
      if (!["queued", "running", "awaiting_approval"].includes(status)) this.invalidateApprovals(id);
      this.event(turn.conversation_id, "turn.state", { id, status, cancelRequested: Boolean(turn.cancel_requested) });
    });
  }
  invalidateApprovals(turnId: string) {
    const rows = this.db
      .query<{ id: string; conversation_id: string; version: number }, [string]>(
        "SELECT id,conversation_id,version FROM approvals WHERE turn_id=? AND state='pending'",
      )
      .all(turnId);
    this.db
      .query("UPDATE approvals SET state='invalidated',version=version+1 WHERE turn_id=? AND state='pending'")
      .run(turnId);
    for (const row of rows)
      this.event(row.conversation_id, "approval.state", { id: row.id, state: "invalidated", version: row.version + 1 });
  }
  close() {
    this.db.close();
  }
}
export function conversationDto(row: ConversationRow): BridgeConversation {
  return { id: row.id, agentId: row.agent_id, title: row.title, version: row.version, updatedAt: row.updated_at };
}
let singleton: BridgeStore | undefined;
let singletonPath: string | undefined;
export function bridgeStateDir() {
  return join(getRaviStateDir(), "human-bridge");
}
export function getBridgeStore() {
  const path = join(bridgeStateDir(), "bridge.db");
  assertDatabaseTargetAllowed(path);
  if (singleton && singletonPath !== path) {
    singleton.close();
    singleton = undefined;
  }
  if (!singleton) {
    if (!isSchemaConsumer()) mkdirSync(bridgeStateDir(), { recursive: true, mode: 0o700 });
    singleton = new BridgeStore(path);
    singletonPath = path;
  }
  return singleton;
}
