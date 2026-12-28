import { randomUUID } from "node:crypto";
import { getDb } from "../router/router-db.js";
import { ensureRuntimeCredentialTables } from "./credential-store.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";

export interface QuotaOwner {
  sessionKey: string;
  agentId: string;
  runtimeProvider: string;
  model?: string;
}

interface Episode {
  episode: string;
  first_slot: string;
  turn_id: string | null;
  provider_reset: number | null;
  held: number;
}

function key(owner: QuotaOwner) {
  return [owner.sessionKey, owner.agentId, owner.runtimeProvider, owner.model ?? ""];
}

// A health badge alone cannot justify interrupting a live provider. Require
// matching, still-active account evidence from the same failure transaction.
export function activeQuotaWindow(id: string, now = Date.now()) {
  ensureRuntimeCredentialTables();
  return getDb()
    .query<{ provider_reset: number | null }, [string, number]>(`
    SELECT w.provider_reset FROM runtime_credential_windows w
    JOIN runtime_credentials c ON c.id=w.credential_id
    WHERE w.credential_id=? AND w.until_ms>? AND c.enabled=1
      AND c.status IN ('exhausted','cooldown') AND c.reset_at=w.until_ms
  `)
    .get(id, now);
}

export function quotaEpisode(owner: QuotaOwner, now = Date.now()): Episode | null {
  ensureRuntimeCredentialTables();
  return getDb()
    .query<Episode, (string | number)[]>(
      "SELECT * FROM runtime_credential_episodes WHERE session_key=? AND agent_id=? AND provider=? AND model=? AND expires_at>?",
    )
    .get(...key(owner), now);
}

// One generation per owner. A second exhausted account moves the physical
// failure forward without consuming another switch notice or renewing the TTL.
export function beginQuotaEpisode(owner: QuotaOwner, slot: string, turnId?: string, now = Date.now()) {
  ensureRuntimeCredentialTables();
  const db = getDb();
  return db
    .transaction(() => {
      const window = activeQuotaWindow(slot, now);
      if (!window) return null;
      db.run("DELETE FROM runtime_credential_episodes WHERE expires_at<=?", [now]);
      const previous = quotaEpisode(owner, now);
      if (previous) {
        if (turnId)
          db.run("UPDATE runtime_credential_episodes SET turn_id=?,held=0 WHERE episode=?", [turnId, previous.episode]);
      } else {
        db.run(
          `INSERT INTO runtime_credential_episodes
        (session_key,agent_id,provider,model,episode,turn_id,first_slot,expires_at,provider_reset)
        VALUES(?,?,?,?,?,?,?,?,?)`,
          [...key(owner), randomUUID(), turnId ?? null, slot, now + RETAINED_REQUEST_TTL_MS, window.provider_reset],
        );
      }
      return quotaEpisode(owner, now);
    })
    .immediate();
}

export function markQuotaHeld(id: string, resetAt: number | undefined) {
  getDb().run("UPDATE runtime_credential_episodes SET held=1,provider_reset=? WHERE episode=?", [resetAt ?? null, id]);
}

export function claimQuotaSwitch(id: string, selected: string, now = Date.now()) {
  return (
    getDb().run(
      `UPDATE runtime_credential_episodes SET switched=1,held=0
   WHERE episode=? AND first_slot<>? AND switched=0 AND expires_at>?`,
      [id, selected, now],
    ).changes === 1
  );
}

export function finishQuotaEpisode(id: string) {
  getDb().run("DELETE FROM runtime_credential_episodes WHERE episode=?", [id]);
}

export function acknowledgeQuotaParent(episode: string) {
  getDb().run("UPDATE runtime_credential_episodes SET parent_notified=1 WHERE episode=?", [episode]);
}

/** Between failure and a replacement start there is no terminal outcome to publish yet. */
export function quotaRestartPending(sessionKey: string, turnId: string, now: number) {
  ensureRuntimeCredentialTables();
  return !!getDb()
    .query("SELECT 1 FROM runtime_credential_episodes WHERE session_key=? AND turn_id=? AND held=0 AND expires_at>?")
    .get(sessionKey, turnId, now);
}

export function heldQuotaNotice(sessionKey: string, turnId: string, now = Date.now()) {
  ensureRuntimeCredentialTables();
  const held = getDb()
    .query<{ episode: string; parent_notified: number; provider_reset: number | null }, [string, string, number]>(
      "SELECT episode,parent_notified,provider_reset FROM runtime_credential_episodes WHERE session_key=? AND turn_id=? AND held=1 AND expires_at>?",
    )
    .get(sessionKey, turnId, now);
  if (!held) return;
  const at = held.provider_reset;
  return {
    episode: held.episode,
    notified: held.parent_notified === 1,
    text:
      "Pedido guardado. Aguardando acesso ao modelo." +
      (at && at > now
        ? " Liberação prevista em " + new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC."
        : " Sem horário confirmado."),
  };
}
