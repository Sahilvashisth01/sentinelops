-- Node edition addition (not in the Java schema): index for the alert dispatcher's claim query, which also
-- re-claims SENDING rows whose lease expired. ix_notification_due (PENDING, FAILED) cannot serve that predicate,
-- so the Java dispatcher scanned notification_events sequentially on every poll.
BEGIN;
CREATE INDEX IF NOT EXISTS ix_notification_claim ON notification_events (next_attempt_at)
  WHERE status IN ('PENDING', 'FAILED', 'SENDING') AND next_attempt_at IS NOT NULL;
COMMIT;
