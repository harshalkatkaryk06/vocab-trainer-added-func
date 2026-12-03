-- Up Migration
-- Add the constraints intentionally deferred until the migrated data has been
-- checked. This migration aborts with counts before adding any constraint if
-- existing rows do not satisfy the payment model.

DO $$
DECLARE
  invalid_transactions BIGINT;
  invalid_refunds BIGINT;
  invalid_webhooks BIGINT;
  invalid_activation BIGINT;
BEGIN
  SELECT COUNT(*) INTO invalid_transactions
  FROM transactions
  WHERE amount_minor_units <= 0
     OR status NOT IN ('created', 'paid', 'failed', 'cancelled', 'refunded');

  SELECT COUNT(*) INTO invalid_refunds
  FROM refunds
  WHERE amount_minor_units < 0
     OR status NOT IN ('pending', 'processed', 'failed');

  SELECT COUNT(*) INTO invalid_webhooks
  FROM webhook_events
  WHERE processing_status NOT IN ('pending', 'processing', 'processed', 'failed');

  SELECT COUNT(*) INTO invalid_activation
  FROM transactions
  WHERE subscription_activation_status NOT IN ('pending', 'activated', 'failed');

  IF invalid_transactions > 0 OR invalid_refunds > 0
     OR invalid_webhooks > 0 OR invalid_activation > 0 THEN
    RAISE EXCEPTION
      'Payment constraints not applied: invalid transactions=%, refunds=%, webhook events=%, activation states=%',
      invalid_transactions, invalid_refunds, invalid_webhooks, invalid_activation;
  END IF;
END $$;

ALTER TABLE transactions
  ADD CONSTRAINT transactions_amount_positive CHECK (amount_minor_units > 0),
  ADD CONSTRAINT transactions_status_check
    CHECK (status IN ('created', 'paid', 'failed', 'cancelled', 'refunded')),
  ADD CONSTRAINT transactions_activation_status_check
    CHECK (subscription_activation_status IN ('pending', 'activated', 'failed'));

-- Zero-amount rows are used by the existing cancellation workflow to record
-- that no refund was due, so refunds allow zero while still rejecting negatives.
ALTER TABLE refunds
  ADD CONSTRAINT refunds_amount_nonnegative CHECK (amount_minor_units >= 0),
  ADD CONSTRAINT refunds_status_check
    CHECK (status IN ('pending', 'processed', 'failed'));

ALTER TABLE webhook_events
  ADD CONSTRAINT webhook_events_status_check
    CHECK (processing_status IN ('pending', 'processing', 'processed', 'failed'));

-- Down Migration
ALTER TABLE webhook_events DROP CONSTRAINT webhook_events_status_check;
ALTER TABLE refunds
  DROP CONSTRAINT refunds_amount_nonnegative,
  DROP CONSTRAINT refunds_status_check;
ALTER TABLE transactions
  DROP CONSTRAINT transactions_amount_positive,
  DROP CONSTRAINT transactions_status_check,
  DROP CONSTRAINT transactions_activation_status_check;
