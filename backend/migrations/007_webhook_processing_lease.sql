-- Up Migration
ALTER TABLE webhook_events
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN processing_started_at TIMESTAMPTZ;

UPDATE webhook_events
SET processing_started_at = received_at
WHERE processing_status = 'processing';

CREATE INDEX idx_webhook_events_processing_lease
  ON webhook_events(processing_status, processing_started_at);

-- Down Migration
DROP INDEX idx_webhook_events_processing_lease;
ALTER TABLE webhook_events
  DROP COLUMN processing_started_at,
  DROP COLUMN updated_at;
