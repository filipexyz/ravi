// All lifecycle scans use alias t. Filter before LIMIT so held rows never consume a batch.
export const THREAD_WORK_ELIGIBLE_SQL = `NOT EXISTS (
  SELECT 1 FROM work_pause_members m JOIN work_pauses p ON p.id=m.pause_id
  WHERE p.ended IS NULL AND (
    m.session_key=t.child_session_key OR
    (m.session_key IN (t.parent_session_key,t.initiator_session_key)
      AND (p.scope='here' OR p.root<>m.session_key OR t.created_at<=p.since))
  )
)`;
