-- Migration 002: Create refunds table for NeonDB payment storage
-- razorpay_refund_id is UNIQUE NULL: historical refunds may lack a Razorpay refund ID
-- idempotency_key is UNIQUE: deterministic key for migrated and new refunds
-- reason preserves the historical refundReason field

CREATE TABLE IF NOT EXISTS refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id UUID NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  razorpay_refund_id VARCHAR(100) UNIQUE NULL,
  idempotency_key VARCHAR(200) UNIQUE NOT NULL,
  amount_minor_units BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  reason TEXT NULL,
  razorpay_payment_id VARCHAR(100) NULL,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refunds_transaction_id ON refunds(transaction_id);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON refunds(status);
CREATE INDEX IF NOT EXISTS idx_refunds_razorpay_refund_id ON refunds(razorpay_refund_id);
CREATE INDEX IF NOT EXISTS idx_refunds_idempotency_key ON refunds(idempotency_key);

-- NOTE: status constraint values are intentionally not enforced here.
-- Verify existing refundStatus values in MongoDB before adding a CHECK constraint.
-- Cumulative refund limit is enforced in application logic with row locking.
