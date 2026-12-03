-- Migration 004: Create payment_audit_log table for NeonDB payment storage
-- Append-only audit log for payment-related events only.
-- Never store secrets, full signatures, card numbers, or CVV.
-- MongoDB AuditLog remains for unrelated application modules.

CREATE TABLE IF NOT EXISTS payment_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type VARCHAR(100) NOT NULL,
  transaction_id UUID NULL REFERENCES transactions(id) ON DELETE SET NULL,
  user_id TEXT NULL,
  previous_state JSONB NULL,
  new_state JSONB NULL,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_audit_log_event_type ON payment_audit_log(event_type);
CREATE INDEX IF NOT EXISTS idx_payment_audit_log_transaction_id ON payment_audit_log(transaction_id);
CREATE INDEX IF NOT EXISTS idx_payment_audit_log_user_id ON payment_audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_payment_audit_log_created_at ON payment_audit_log(created_at);
