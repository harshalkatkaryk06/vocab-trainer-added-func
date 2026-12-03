-- Up Migration
ALTER TABLE refunds ADD COLUMN last_error TEXT NULL;

-- Down Migration
ALTER TABLE refunds DROP COLUMN last_error;
