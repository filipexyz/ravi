/**
 * voice.db: calls, stored call events, turns, profiles, devices, daily usage and
 * short-lived synthesized clips. Owned by the daemon like every runtime store.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { configureStateJournalMode, initializeStateSchema } from "../db/schema-owner.js";
import { assertDatabaseTargetAllowed, openStateDatabase } from "../db/state-boundary.js";
import { executeWrite } from "../db/write-retry.js";
import { getRaviStateDir } from "../utils/paths.js";
import {
  DEFAULT_VOICE_LIMITS,
  DEFAULT_VOICE_PROFILE_ID,
  emptyVoiceUsage,
  type VoiceAgentState,
  type VoiceCall,
  type VoiceCallOverrides,
  type VoiceCallState,
  type VoiceDevice,
  type VoiceEvent,
  type VoiceEventType,
  type VoiceProfile,
  type VoiceSpeaker,
  type VoiceTurn,
  type VoiceUsage,
} from "./types.js";

let db: Database | null = null;
let dbPath: string | null = null;

export function getVoiceDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "voice.db");
}

function getVoiceDb(): Database {
  const path = getVoiceDbPath();
  assertDatabaseTargetAllowed(path);
  if (db && dbPath === path) return db;
  closeVoiceDb();
  mkdirSync(dirname(path), { recursive: true });
  const opened = openStateDatabase(path);
  try {
    configureStateJournalMode(opened);
    opened.exec("PRAGMA busy_timeout = 5000");
    opened.exec("PRAGMA foreign_keys = ON");
  } catch (error) {
    try {
      opened.close();
    } catch {
      // no-cause: Cleanup must not replace the setup error rethrown below; the handle was never cached.
    }
    throw error;
  }
  db = opened;
  dbPath = path;
  return db;
}

export function closeVoiceDb(): void {
  if (!db) return;
  db.close();
  db = null;
  dbPath = null;
}

export function ensureVoiceSchema(): void {
  initializeStateSchema(getVoiceDb(), "voice", migrateVoiceSchema);
}

function migrateVoiceSchema(): void {
  getVoiceDb().exec(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      session_name TEXT NOT NULL,
      agent_id TEXT,
      mode TEXT NOT NULL,
      engine TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      state TEXT NOT NULL,
      agent_state TEXT NOT NULL,
      speaker_json TEXT NOT NULL,
      caller_context_id TEXT,
      turn_origin_json TEXT,
      connection_kind TEXT NOT NULL,
      provider_ref TEXT,
      usage_json TEXT NOT NULL,
      ended_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_voice_calls_session ON voice_calls(session_key, state);
    CREATE INDEX IF NOT EXISTS idx_voice_calls_session_name ON voice_calls(session_name, state);
    CREATE TABLE IF NOT EXISTS voice_events (
      call_id TEXT NOT NULL REFERENCES voice_calls(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      data_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (call_id, seq)
    );
    CREATE TABLE IF NOT EXISTS voice_turns (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL REFERENCES voice_calls(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      speaker_json TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_voice_turns_call ON voice_turns(call_id, created_at);
    CREATE TABLE IF NOT EXISTS voice_profiles (
      id TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS voice_devices (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      sessions_json TEXT NOT NULL,
      context_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_seen_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS voice_usage_daily (
      day TEXT PRIMARY KEY,
      cost_usd REAL NOT NULL DEFAULT 0,
      seconds REAL NOT NULL DEFAULT 0
    );
    -- The daily limit is a field of the profile, so it is metered per profile. voice_usage_daily keeps the total.
    CREATE TABLE IF NOT EXISTS voice_usage_daily_profile (
      day TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      cost_usd REAL NOT NULL DEFAULT 0,
      seconds REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (day, profile_id)
    );
    CREATE TABLE IF NOT EXISTS voice_audio (
      call_id TEXT NOT NULL REFERENCES voice_calls(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      mime TEXT NOT NULL,
      bytes BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (call_id, item_id)
    );
    -- The profile a session's calls use when the caller names none.
    CREATE TABLE IF NOT EXISTS voice_session_profiles (
      session_key TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const callColumns = getVoiceDb().prepare("PRAGMA table_info(voice_calls)").all() as Array<{ name: string }>;
  if (!callColumns.some((column) => column.name === "overrides_json")) {
    getVoiceDb().exec("ALTER TABLE voice_calls ADD COLUMN overrides_json TEXT");
  }
  const deviceColumns = getVoiceDb().prepare("PRAGMA table_info(voice_devices)").all() as Array<{ name: string }>;
  if (!deviceColumns.some((column) => column.name === "profiles_json")) {
    // Devices paired before profile lists keep every profile (`["*"]`), as they had.
    getVoiceDb().exec("ALTER TABLE voice_devices ADD COLUMN profiles_json TEXT");
  }
}

function store(): Database {
  ensureVoiceSchema();
  return getVoiceDb();
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    // no-cause: a corrupt stored JSON column falls back to its default.
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

interface CallRow {
  id: string;
  session_key: string;
  session_name: string;
  agent_id: string | null;
  mode: string;
  engine: string;
  profile_id: string;
  overrides_json: string | null;
  state: string;
  agent_state: string;
  speaker_json: string;
  caller_context_id: string | null;
  turn_origin_json: string | null;
  connection_kind: string;
  provider_ref: string | null;
  usage_json: string;
  ended_reason: string | null;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
}

function rowToCall(row: CallRow): VoiceCall {
  return {
    id: row.id,
    sessionKey: row.session_key,
    sessionName: row.session_name,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    mode: row.mode as VoiceCall["mode"],
    engine: row.engine as VoiceCall["engine"],
    profileId: row.profile_id,
    ...(row.overrides_json ? { overrides: parseJson<VoiceCallOverrides>(row.overrides_json, {}) } : {}),
    state: row.state as VoiceCallState,
    agentState: row.agent_state as VoiceAgentState,
    speaker: parseJson<VoiceSpeaker>(row.speaker_json, { kind: "operator", id: "operator" }),
    ...(row.caller_context_id ? { callerContextId: row.caller_context_id } : {}),
    ...(row.turn_origin_json ? { turnOrigin: parseJson<Record<string, unknown>>(row.turn_origin_json, {}) } : {}),
    connectionKind: row.connection_kind as VoiceCall["connectionKind"],
    ...(row.provider_ref ? { providerRef: row.provider_ref } : {}),
    usage: { ...emptyVoiceUsage(), ...parseJson<Partial<VoiceUsage>>(row.usage_json, {}) },
    ...(row.ended_reason ? { endedReason: row.ended_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {}),
  };
}

export function newVoiceCallId(): string {
  return `vc_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function insertVoiceCall(call: VoiceCall): VoiceCall {
  const database = store();
  executeWrite(
    database,
    () => {
      database
        .prepare(
          `INSERT INTO voice_calls (id, session_key, session_name, agent_id, mode, engine, profile_id, state, agent_state,
            speaker_json, caller_context_id, turn_origin_json, connection_kind, provider_ref, usage_json, ended_reason,
            created_at, updated_at, ended_at, overrides_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          call.id,
          call.sessionKey,
          call.sessionName,
          call.agentId ?? null,
          call.mode,
          call.engine,
          call.profileId,
          call.state,
          call.agentState,
          JSON.stringify(call.speaker),
          call.callerContextId ?? null,
          call.turnOrigin ? JSON.stringify(call.turnOrigin) : null,
          call.connectionKind,
          call.providerRef ?? null,
          JSON.stringify(call.usage),
          call.endedReason ?? null,
          call.createdAt,
          call.updatedAt,
          call.endedAt ?? null,
          call.overrides && Object.keys(call.overrides).length > 0 ? JSON.stringify(call.overrides) : null,
        );
    },
    { label: "voice:insertCall" },
  );
  return call;
}

export function getVoiceCall(id: string): VoiceCall | null {
  const row = store().prepare("SELECT * FROM voice_calls WHERE id = ?").get(id) as CallRow | null;
  return row ? rowToCall(row) : null;
}

export function listVoiceCalls(
  /** `limit: "all"` reads every matching call (callers that filter or page after the query). */
  options: { activeOnly?: boolean; sessionKey?: string; speakerId?: string; limit?: number | "all" } = {},
): VoiceCall[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options.activeOnly) where.push("state != 'ended'");
  if (options.sessionKey) {
    where.push("session_key = ?");
    params.push(options.sessionKey);
  }
  if (options.speakerId) {
    where.push("json_extract(speaker_json, '$.id') = ?");
    params.push(options.speakerId);
  }
  let limitClause = "";
  if (options.limit !== "all") {
    limitClause = " LIMIT ?";
    params.push(Math.max(1, Math.min(options.limit ?? 50, 500)));
  }
  const rows = store()
    .prepare(
      `SELECT * FROM voice_calls ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC${limitClause}`,
    )
    .all(...params) as CallRow[];
  return rows.map(rowToCall);
}

export type VoiceCallPatch = Partial<
  Pick<VoiceCall, "state" | "agentState" | "connectionKind" | "providerRef" | "usage" | "endedReason" | "endedAt">
>;

export function updateVoiceCall(id: string, patch: VoiceCallPatch, now = Date.now()): VoiceCall | null {
  const current = getVoiceCall(id);
  if (!current) return null;
  // A call that is ending or ended stays that way: a late write (a provider
  // connect that finished after `end`) never brings it back.
  const terminal = current.state === "ending" || current.state === "ended";
  const effective: VoiceCallPatch = { ...patch };
  if (
    terminal &&
    patch.state !== undefined &&
    patch.state !== "ended" &&
    !(patch.state === "ending" && current.state === "ending")
  ) {
    effective.state = current.state;
    effective.agentState = current.agentState;
  }
  const next: VoiceCall = { ...current, ...effective, updatedAt: now };
  const database = store();
  executeWrite(
    database,
    () => {
      database
        .prepare(
          `UPDATE voice_calls SET state = ?, agent_state = ?, connection_kind = ?, provider_ref = ?, usage_json = ?,
            ended_reason = ?, ended_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          next.state,
          next.agentState,
          next.connectionKind,
          next.providerRef ?? null,
          JSON.stringify(next.usage),
          next.endedReason ?? null,
          next.endedAt ?? null,
          next.updatedAt,
          id,
        );
    },
    { label: "voice:updateCall" },
  );
  return next;
}

const OPEN_CALL_COLUMNS: Record<keyof VoiceCallOpenPatch, string> = {
  state: "state",
  agentState: "agent_state",
  connectionKind: "connection_kind",
  providerRef: "provider_ref",
};

export type VoiceCallOpenPatch = Partial<Pick<VoiceCall, "state" | "agentState" | "connectionKind" | "providerRef">>;

/**
 * Compare-and-set for a call that must still be open: one UPDATE guarded by
 * `state NOT IN ('ending','ended')`, so an `end` that lands at any point wins.
 * Returns the updated call, or null when the call is gone, ending or ended.
 * Only the patched columns are written.
 */
export function updateOpenVoiceCall(id: string, patch: VoiceCallOpenPatch, now = Date.now()): VoiceCall | null {
  const keys = (Object.keys(patch) as Array<keyof VoiceCallOpenPatch>).filter((key) => patch[key] !== undefined);
  const database = store();
  const applied = executeWrite(
    database,
    () => {
      const sets = [...keys.map((key) => `${OPEN_CALL_COLUMNS[key]} = ?`), "updated_at = ?"];
      const values = [...keys.map((key) => patch[key] as string), now, id];
      const result = database
        .prepare(`UPDATE voice_calls SET ${sets.join(", ")} WHERE id = ? AND state NOT IN ('ending', 'ended')`)
        .run(...values);
      return result.changes > 0;
    },
    { label: "voice:updateOpenCall" },
  );
  return applied ? getVoiceCall(id) : null;
}

/**
 * End a call only if nothing has ended it yet: one UPDATE guarded by
 * `state NOT IN ('ending','ended')`, so an end the daemon already wrote keeps
 * its reason. Returns true when this call ended it.
 */
export function endOpenVoiceCall(id: string, endedReason: string, now = Date.now()): boolean {
  const database = store();
  return executeWrite(
    database,
    () =>
      database
        .prepare(
          `UPDATE voice_calls SET state = 'ended', agent_state = 'idle', ended_reason = ?, ended_at = ?, updated_at = ?
           WHERE id = ? AND state NOT IN ('ending', 'ended')`,
        )
        .run(endedReason, now, now, id).changes > 0,
    { label: "voice:endOpenCall" },
  );
}

/**
 * Longest a call keeps its session's runtime held. The door's limit sweep ends calls at the profile's
 * `maxCallMinutes` (default 30); this ceiling does not depend on that sweep, so a call left `active` while the
 * door is down (push and handsfree calls survive a restart, and the daemon serves chats without the door) stops
 * holding a runtime slot on its own. Past it the session is reclaimable again, as before calls held anything.
 */
export const VOICE_CALL_HOLD_CEILING_MS = 4 * 60 * 60 * 1000;

/**
 * A person may be on the line with this session right now: an `active` call on a real engine, younger than
 * `VOICE_CALL_HOLD_CEILING_MS`. The runtime keeps such a session's process up while it is idle between turns
 * (see `RuntimeSessionDispatcherOptions.isRuntimeSessionHeld`). A `mock` call costs nothing and speaks to no one,
 * and a call still `starting` has not connected, so neither holds a runtime slot.
 */
export function sessionHasLiveVoiceCall(sessionName: string, now = Date.now()): boolean {
  const row = store()
    .prepare(
      "SELECT 1 AS live FROM voice_calls WHERE session_name = ? AND state = 'active' AND mode != 'mock' AND created_at > ? LIMIT 1",
    )
    .get(sessionName, now - VOICE_CALL_HOLD_CEILING_MS);
  return Boolean(row);
}

/** Active call for one (session, speaker): the spec allows one. */
export function findActiveVoiceCall(sessionKey: string, speakerId: string): VoiceCall | null {
  return listVoiceCalls({ activeOnly: true, sessionKey, speakerId, limit: 1 })[0] ?? null;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

interface EventRow {
  call_id: string;
  seq: number;
  type: string;
  data_json: string;
  created_at: number;
}

function rowToEvent(row: EventRow): VoiceEvent {
  return {
    callId: row.call_id,
    seq: row.seq,
    type: row.type as VoiceEventType,
    data: parseJson<Record<string, unknown>>(row.data_json, {}),
    createdAt: row.created_at,
  };
}

export function appendVoiceEvent(
  callId: string,
  type: VoiceEventType,
  data: Record<string, unknown>,
  now = Date.now(),
): VoiceEvent {
  const database = store();
  return executeWrite(
    database,
    () => {
      const row = database
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM voice_events WHERE call_id = ?")
        .get(callId) as {
        seq: number;
      };
      const seq = row.seq + 1;
      database
        .prepare("INSERT INTO voice_events (call_id, seq, type, data_json, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(callId, seq, type, JSON.stringify(data), now);
      return { callId, seq, type, data, createdAt: now };
    },
    { label: "voice:appendEvent" },
  );
}

export function listVoiceEvents(callId: string, options: { after?: number; limit?: number } = {}): VoiceEvent[] {
  const rows = store()
    .prepare("SELECT * FROM voice_events WHERE call_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
    .all(callId, Math.max(0, options.after ?? 0), Math.max(1, Math.min(options.limit ?? 500, 5000))) as EventRow[];
  return rows.map(rowToEvent);
}

export function lastVoiceEventSeq(callId: string): number {
  const row = store()
    .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM voice_events WHERE call_id = ?")
    .get(callId) as {
    seq: number;
  };
  return row.seq;
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

interface TurnRow {
  id: string;
  call_id: string;
  text: string;
  speaker_json: string;
  state: string;
  created_at: number;
  completed_at: number | null;
}

function rowToTurn(row: TurnRow): VoiceTurn {
  return {
    id: row.id,
    callId: row.call_id,
    text: row.text,
    speaker: parseJson<VoiceSpeaker>(row.speaker_json, { kind: "operator", id: "operator" }),
    state: row.state as VoiceTurn["state"],
    createdAt: row.created_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

export function insertVoiceTurn(turn: VoiceTurn): VoiceTurn {
  const database = store();
  executeWrite(
    database,
    () => {
      database
        .prepare(
          "INSERT INTO voice_turns (id, call_id, text, speaker_json, state, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          turn.id,
          turn.callId,
          turn.text,
          JSON.stringify(turn.speaker),
          turn.state,
          turn.createdAt,
          turn.completedAt ?? null,
        );
    },
    { label: "voice:insertTurn" },
  );
  return turn;
}

export function updateVoiceTurnState(id: string, state: VoiceTurn["state"], now = Date.now()): void {
  const database = store();
  const terminal = state === "done" || state === "failed" || state === "cancelled";
  executeWrite(
    database,
    () => {
      database
        .prepare("UPDATE voice_turns SET state = ?, completed_at = COALESCE(completed_at, ?) WHERE id = ?")
        .run(state, terminal ? now : null, id);
    },
    { label: "voice:updateTurn" },
  );
}

export function getVoiceTurn(id: string): VoiceTurn | null {
  const row = store().prepare("SELECT * FROM voice_turns WHERE id = ?").get(id) as TurnRow | null;
  return row ? rowToTurn(row) : null;
}

export function listVoiceTurns(callId: string): VoiceTurn[] {
  const rows = store()
    .prepare("SELECT * FROM voice_turns WHERE call_id = ? ORDER BY created_at ASC")
    .all(callId) as TurnRow[];
  return rows.map(rowToTurn);
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

export function defaultVoiceProfile(now = Date.now()): VoiceProfile {
  return {
    id: DEFAULT_VOICE_PROFILE_ID,
    label: "Padrão",
    mode: "push",
    language: "pt",
    delivery: "speak",
    allowGuests: false,
    ...DEFAULT_VOICE_LIMITS,
    createdAt: now,
    updatedAt: now,
  };
}

export function getVoiceProfile(id: string): VoiceProfile | null {
  const row = store().prepare("SELECT json FROM voice_profiles WHERE id = ?").get(id) as { json: string } | null;
  if (row) return { ...defaultVoiceProfile(0), ...parseJson<Partial<VoiceProfile>>(row.json, {}), id };
  return id === DEFAULT_VOICE_PROFILE_ID ? defaultVoiceProfile(0) : null;
}

export function listVoiceProfiles(): VoiceProfile[] {
  const rows = store().prepare("SELECT id, json FROM voice_profiles ORDER BY id").all() as Array<{
    id: string;
    json: string;
  }>;
  const profiles = rows.map((row) => ({
    ...defaultVoiceProfile(0),
    ...parseJson<Partial<VoiceProfile>>(row.json, {}),
    id: row.id,
  }));
  if (!profiles.some((profile) => profile.id === DEFAULT_VOICE_PROFILE_ID)) profiles.unshift(defaultVoiceProfile(0));
  return profiles;
}

export function saveVoiceProfile(profile: VoiceProfile): VoiceProfile {
  const database = store();
  executeWrite(
    database,
    () => {
      database
        .prepare(
          `INSERT INTO voice_profiles (id, json, created_at, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
        )
        .run(profile.id, JSON.stringify(profile), profile.createdAt, profile.updatedAt);
    },
    { label: "voice:saveProfile" },
  );
  return profile;
}

export function deleteVoiceProfile(id: string): boolean {
  const database = store();
  return executeWrite(
    database,
    () => {
      database.prepare("DELETE FROM voice_session_profiles WHERE profile_id = ?").run(id);
      return database.prepare("DELETE FROM voice_profiles WHERE id = ?").run(id).changes > 0;
    },
    { label: "voice:deleteProfile" },
  );
}

/** The profile bound to a session, used when a call names none. */
export function getVoiceSessionProfile(sessionKey: string): string | null {
  const row = store()
    .prepare("SELECT profile_id FROM voice_session_profiles WHERE session_key = ?")
    .get(sessionKey) as { profile_id: string } | null;
  return row?.profile_id ?? null;
}

/** Bind a profile to a session (`null` unbinds). Returns whether anything changed. */
export function setVoiceSessionProfile(sessionKey: string, profileId: string | null, now = Date.now()): boolean {
  const database = store();
  return executeWrite(
    database,
    () => {
      if (profileId === null) {
        return database.prepare("DELETE FROM voice_session_profiles WHERE session_key = ?").run(sessionKey).changes > 0;
      }
      return (
        database
          .prepare(
            `INSERT INTO voice_session_profiles (session_key, profile_id, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(session_key) DO UPDATE SET profile_id = excluded.profile_id, updated_at = excluded.updated_at`,
          )
          .run(sessionKey, profileId, now).changes > 0
      );
    },
    { label: "voice:setSessionProfile" },
  );
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

interface DeviceRow {
  id: string;
  label: string;
  contact_id: string;
  sessions_json: string;
  profiles_json: string | null;
  context_id: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  last_seen_at: number | null;
}

function rowToDevice(row: DeviceRow): VoiceDevice {
  return {
    id: row.id,
    label: row.label,
    contactId: row.contact_id,
    sessions: parseJson<string[]>(row.sessions_json, []),
    profiles: row.profiles_json ? parseJson<string[]>(row.profiles_json, ["*"]) : ["*"],
    contextId: row.context_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
  };
}

export function newVoiceDeviceId(): string {
  return `vd_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function insertVoiceDevice(device: VoiceDevice): VoiceDevice {
  const database = store();
  executeWrite(
    database,
    () => {
      database
        .prepare(
          `INSERT INTO voice_devices (id, label, contact_id, sessions_json, profiles_json, context_id, created_at, expires_at, revoked_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          device.id,
          device.label,
          device.contactId,
          JSON.stringify(device.sessions),
          JSON.stringify(device.profiles ?? ["*"]),
          device.contextId,
          device.createdAt,
          device.expiresAt,
          device.revokedAt ?? null,
          device.lastSeenAt ?? null,
        );
    },
    { label: "voice:insertDevice" },
  );
  return device;
}

export function getVoiceDevice(id: string): VoiceDevice | null {
  const row = store().prepare("SELECT * FROM voice_devices WHERE id = ?").get(id) as DeviceRow | null;
  return row ? rowToDevice(row) : null;
}

export function getVoiceDeviceByContextId(contextId: string): VoiceDevice | null {
  const row = store().prepare("SELECT * FROM voice_devices WHERE context_id = ?").get(contextId) as DeviceRow | null;
  return row ? rowToDevice(row) : null;
}

export function listVoiceDevices(options: { includeRevoked?: boolean } = {}): VoiceDevice[] {
  const rows = store()
    .prepare(
      `SELECT * FROM voice_devices ${options.includeRevoked ? "" : "WHERE revoked_at IS NULL"} ORDER BY created_at DESC`,
    )
    .all() as DeviceRow[];
  return rows.map(rowToDevice);
}

export function markVoiceDeviceRevoked(id: string, now = Date.now()): VoiceDevice | null {
  const database = store();
  executeWrite(
    database,
    () => {
      database.prepare("UPDATE voice_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(now, id);
    },
    { label: "voice:revokeDevice" },
  );
  return getVoiceDevice(id);
}

export function touchVoiceDevice(id: string, now = Date.now()): void {
  const database = store();
  executeWrite(
    database,
    () => {
      database.prepare("UPDATE voice_devices SET last_seen_at = ? WHERE id = ?").run(now, id);
    },
    { label: "voice:touchDevice" },
  );
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

export function voiceUsageDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Add usage to the day's total and to the day's meter of the profile the call runs on. */
export function addVoiceDailyUsage(profileId: string, costUsd: number, seconds: number, now = Date.now()): void {
  if (costUsd <= 0 && seconds <= 0) return;
  const database = store();
  const day = voiceUsageDay(now);
  const cost = Math.max(0, costUsd);
  const secs = Math.max(0, seconds);
  executeWrite(
    database,
    () => {
      database
        .prepare(
          `INSERT INTO voice_usage_daily (day, cost_usd, seconds) VALUES (?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd, seconds = seconds + excluded.seconds`,
        )
        .run(day, cost, secs);
      database
        .prepare(
          `INSERT INTO voice_usage_daily_profile (day, profile_id, cost_usd, seconds) VALUES (?, ?, ?, ?)
           ON CONFLICT(day, profile_id) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd,
             seconds = seconds + excluded.seconds`,
        )
        .run(day, profileId, cost, secs);
    },
    { label: "voice:addDailyUsage" },
  );
}

/** Today's usage of one profile: what its `maxDailyCostUsd` is checked against. */
export function getVoiceProfileDailyUsage(
  profileId: string,
  now = Date.now(),
): { day: string; profileId: string; costUsd: number; seconds: number } {
  const day = voiceUsageDay(now);
  const row = store()
    .prepare("SELECT cost_usd, seconds FROM voice_usage_daily_profile WHERE day = ? AND profile_id = ?")
    .get(day, profileId) as { cost_usd: number; seconds: number } | null;
  return { day, profileId, costUsd: row?.cost_usd ?? 0, seconds: row?.seconds ?? 0 };
}

/** Today's usage across every profile. Reporting only: no limit reads it. */
export function getVoiceDailyUsage(now = Date.now()): { day: string; costUsd: number; seconds: number } {
  const day = voiceUsageDay(now);
  const row = store().prepare("SELECT cost_usd, seconds FROM voice_usage_daily WHERE day = ?").get(day) as {
    cost_usd: number;
    seconds: number;
  } | null;
  return { day, costUsd: row?.cost_usd ?? 0, seconds: row?.seconds ?? 0 };
}

// ---------------------------------------------------------------------------
// Synthesized clips (kept only while the call lives)
// ---------------------------------------------------------------------------

export function saveVoiceAudio(
  callId: string,
  itemId: string,
  mime: string,
  bytes: Uint8Array,
  now = Date.now(),
): void {
  const database = store();
  executeWrite(
    database,
    () => {
      database
        .prepare(
          "INSERT OR REPLACE INTO voice_audio (call_id, item_id, mime, bytes, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(callId, itemId, mime, bytes, now);
    },
    { label: "voice:saveAudio" },
  );
}

export function getVoiceAudio(callId: string, itemId: string): { mime: string; bytes: Uint8Array } | null {
  const row = store()
    .prepare("SELECT mime, bytes FROM voice_audio WHERE call_id = ? AND item_id = ?")
    .get(callId, itemId) as {
    mime: string;
    bytes: Uint8Array;
  } | null;
  return row ? { mime: row.mime, bytes: new Uint8Array(row.bytes) } : null;
}

export function deleteVoiceAudioForCall(callId: string): void {
  const database = store();
  executeWrite(
    database,
    () => {
      database.prepare("DELETE FROM voice_audio WHERE call_id = ?").run(callId);
    },
    { label: "voice:deleteAudio" },
  );
}
