import { afterEach, beforeEach, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { getChannelOutboundPublishOutboxSummary, PUBLISH_SUMMARY_SQL } from "./outbound-publish-outbox.js";
import { listPendingSlackInboundEnvelopes, PENDING_SLACK_ENVELOPES_SQL } from "./slack/inbound-inbox.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-queue-load-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
});

it("polls only outstanding messages and aggregates pending jobs with or without local indexes", () => {
  const db = getDb();
  const pending = () =>
    listPendingSlackInboundEnvelopes({ scopeId: "one", now: 100, limit: 3 }).map((row) => row.envelopeId);
  expect(pending()).toEqual([]);
  expect(getChannelOutboundPublishOutboxSummary()).toEqual({ pendingCount: 0 });
  db.exec(`
 WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<29000)
 INSERT INTO slack_inbound_envelopes(scope_id,envelope_id,request_fingerprint,envelope_json,state,accepted_at,updated_at)
 SELECT 'one','old-'||i,'f','{}','processed',i,i FROM seq;
 INSERT INTO slack_inbound_envelopes(scope_id,envelope_id,request_fingerprint,envelope_json,state,claim_expires_at,accepted_at,updated_at) VALUES
 ('one','b','f','{}','accepted',NULL,3,1),('one','a','f','{}','processing',100,3,1),
 ('one','c','f','{}','processing',NULL,2,1),('one','live','f','{}','processing',101,1,1),
 ('other','x','f','{}','accepted',NULL,1,1),('one','later','f','{}','accepted',NULL,4,1);
 WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<33000)
 INSERT INTO channel_outbound_publish_jobs(idempotency_key,request_fingerprint,job_id,session_name,channel_id,status,payload_json,created_at,updated_at,published_at)
 SELECT 'p'||i,'f','j','s','c','published','{}',i,i,i FROM seq;
 INSERT INTO channel_outbound_publish_jobs(idempotency_key,request_fingerprint,job_id,session_name,channel_id,status,payload_json,created_at,updated_at,next_attempt_at,last_error_at,last_error_message)
 VALUES ('a','f','a','s','c','pending','{}',4,9,10,NULL,NULL),('b','f','b','s','c','pending','{}',5,9,7,6,'retry'),
 ('c','f','c','s','c','suppressed','{}',1,1,1,NULL,NULL);
 `);
  for (const local of [false, true]) {
    if (local)
      db.exec(`
 CREATE INDEX idx_ravi_local_slack_poll ON slack_inbound_envelopes(scope_id,state,claim_expires_at) WHERE state='accepted' OR state='processing';
 CREATE INDEX idx_ravi_local_publish_summary ON channel_outbound_publish_jobs(status,next_attempt_at,created_at,published_at);
 `);
    db.exec("ANALYZE");
    expect(pending()).toEqual(["c", "a", "b"]);
    expect(getChannelOutboundPublishOutboxSummary()).toEqual({
      pendingCount: 2,
      oldestPendingAt: 4,
      nextAttemptAt: 7,
      lastPublishedAt: 33000,
      lastError: { at: 6, message: "retry" },
    });
    const poll = db.query("EXPLAIN QUERY PLAN " + PENDING_SLACK_ENVELOPES_SQL).all("one", 100, 3);
    expect(JSON.stringify(poll)).toContain("idx_slack_inbound_outstanding");
    expect(JSON.stringify(poll)).not.toMatch(/SCAN |TEMP B-TREE/);
    const summary = JSON.stringify(db.query("EXPLAIN QUERY PLAN " + PUBLISH_SUMMARY_SQL).all());
    expect(summary).toContain("COVERING INDEX");
    expect(summary).toContain("idx_channel_outbound_last_publish");
    expect(summary).not.toContain("SCAN channel_outbound_publish_jobs");
  }
});
