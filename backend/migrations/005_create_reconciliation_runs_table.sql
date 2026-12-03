-- Migration 005: Create reconciliation_runs table for NeonDB payment storage
-- Records payment reconciliation job runs for audit and recovery

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id VARCHAR(100) UNIQUE NOT NULL,
  start_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completion_time TIMESTAMPTZ NULL,
  transactions_checked INTEGER NOT NULL DEFAULT 0,
  discrepancies_found INTEGER NOT NULL DEFAULT 0,
  transactions_repaired INTEGER NOT NULL DEFAULT 0,
  manual_review_required INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'running',
  error_info JSONB NULL
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_run_id ON reconciliation_runs(run_id);
CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_status ON reconciliation_runs(status);
CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_start_time ON reconciliation_runs(start_time);
