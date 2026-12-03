-- Up Migration
ALTER TABLE payment_audit_log ADD COLUMN event_id VARCHAR(100) NULL;
CREATE UNIQUE INDEX payment_audit_log_event_id_unique
  ON payment_audit_log(event_id) WHERE event_id IS NOT NULL;

-- Down Migration
DROP INDEX payment_audit_log_event_id_unique;
ALTER TABLE payment_audit_log DROP COLUMN event_id;
