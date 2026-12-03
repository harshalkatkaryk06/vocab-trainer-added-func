-- Migration 001: Create transactions table for NeonDB payment storage
-- user_id, plan_id, subscription_id store MongoDB ObjectId strings (no cross-DB FK)
-- amount_minor_units is already in minor units (paise for INR); do not re-multiply
-- source_mongo_id links back to the original MongoDB Transaction _id for migration mapping

CREATE TABLE IF NOT EXISTS transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_mongo_id TEXT UNIQUE,
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  subscription_id TEXT NULL,
  amount_minor_units BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  status VARCHAR(30) NOT NULL DEFAULT 'created',
  razorpay_order_id VARCHAR(100) UNIQUE,
  razorpay_payment_id VARCHAR(100) UNIQUE,
  paid_at TIMESTAMPTZ NULL,
  welcome_email_sent_at TIMESTAMPTZ NULL,
  subscription_activation_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  plan_snapshot JSONB,
  description TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_transactions_razorpay_order_id ON transactions(razorpay_order_id);
CREATE INDEX IF NOT EXISTS idx_transactions_razorpay_payment_id ON transactions(razorpay_payment_id);
CREATE INDEX IF NOT EXISTS idx_transactions_source_mongo_id ON transactions(source_mongo_id);
CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions(created_at);

-- NOTE: amount_minor_units > 0 constraint is intentionally NOT added here.
-- Verify existing data for zero-value transactions before adding this constraint.
