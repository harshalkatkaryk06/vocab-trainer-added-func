import { getClient, query } from "../db/neon.js";
import { ApiError } from "../utils/ApiError.js";

export const reserveRefund = async ({
  transactionId,
  idempotencyKey,
  amount,
  currency,
  reason = null,
  paymentId = null,
}) => {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new ApiError("Refund amount must be a positive integer in minor units", 400);
  }

  const client = await getClient();
  try {
    await client.query("BEGIN");
    const transaction = await client.query(
      `SELECT amount_minor_units, status, razorpay_payment_id
       FROM transactions WHERE id = $1 FOR UPDATE`,
      [transactionId]
    );
    const parent = transaction.rows[0];
    if (!parent) throw new ApiError("Payment transaction not found", 404);
    if (parent.status !== "paid" && parent.status !== "refunded") {
      throw new ApiError("Only captured payments can be refunded", 409);
    }

    const existing = await client.query(
      `SELECT id, transaction_id, razorpay_refund_id, amount_minor_units, currency, status
       FROM refunds WHERE idempotency_key = $1`,
      [idempotencyKey]
    );
    if (existing.rows.length) {
      const prior = existing.rows[0];
      if (
        prior.transaction_id !== transactionId ||
        Number(prior.amount_minor_units) !== amount ||
        prior.currency !== currency
      ) {
        throw new ApiError("Refund idempotency key was already used with different values", 409);
      }
    }
    if (
      existing.rows.length &&
      (existing.rows[0].status !== "failed" || existing.rows[0].razorpay_refund_id)
    ) {
      await client.query("COMMIT");
      return { created: false, refund: existing.rows[0] };
    }

    const totals = await client.query(
      `SELECT COALESCE(SUM(amount_minor_units), 0) AS refunded
       FROM refunds
       WHERE transaction_id = $1 AND status IN ('pending', 'processed')`,
      [transactionId]
    );
    const capturedAmount = BigInt(parent.amount_minor_units);
    const alreadyRefunded = BigInt(totals.rows[0].refunded);
    if (alreadyRefunded + BigInt(amount) > capturedAmount) {
      throw new ApiError("Cumulative refunds cannot exceed the captured amount", 409);
    }

    if (existing.rows.length) {
      const retried = await client.query(
        `UPDATE refunds SET amount_minor_units = $2, currency = $3, status = 'pending',
           reason = $4,
           metadata = COALESCE(metadata, '{}'::jsonb) - 'last_error',
           updated_at = NOW()
         WHERE id = $1 AND status = 'failed' AND razorpay_refund_id IS NULL
         RETURNING id, razorpay_refund_id, amount_minor_units, currency, status`,
        [existing.rows[0].id, amount, currency, reason]
      );
      await client.query("COMMIT");
      return { created: retried.rows.length > 0, refund: retried.rows[0] || existing.rows[0] };
    }

    const inserted = await client.query(
      `INSERT INTO refunds (
        transaction_id, razorpay_refund_id, idempotency_key,
        amount_minor_units, currency, status, reason,
        razorpay_payment_id, created_at, updated_at
      ) VALUES ($1, NULL, $2, $3, $4, 'pending', $5, $6, NOW(), NOW())
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id, razorpay_refund_id, amount_minor_units, currency, status`,
      [transactionId, idempotencyKey, amount, currency, reason, paymentId || parent.razorpay_payment_id]
    );
    if (!inserted.rows.length) {
      const duplicate = await client.query(
        `SELECT id, razorpay_refund_id, amount_minor_units, currency, status
         FROM refunds WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      await client.query("COMMIT");
      return { created: false, refund: duplicate.rows[0] };
    }
    await client.query("COMMIT");
    return { created: true, refund: inserted.rows[0] };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

export const setRefundGatewayId = async (
  idempotencyKey,
  refundId,
  status = "pending"
) => {
  if (!["pending", "processed", "failed"].includes(status)) {
    throw new ApiError("Invalid Razorpay refund status", 502);
  }
  const result = await query(
    `UPDATE refunds
     SET razorpay_refund_id = $2, status = $3::text,
         metadata = CASE WHEN $3::text = 'failed'
           THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('last_error', 'Razorpay reports refund failed')
           ELSE COALESCE(metadata, '{}'::jsonb) - 'last_error' END,
         updated_at = NOW()
     WHERE idempotency_key = $1 AND status = 'pending'
       AND (razorpay_refund_id IS NULL OR razorpay_refund_id = $2)
     RETURNING id`,
    [idempotencyKey, refundId, status]
  );
  if (!result.rows.length) {
    throw new ApiError("Refund record could not be linked to the gateway refund", 409);
  }
};

export const setRefundFailure = async (idempotencyKey, message) => {
  await query(
    `UPDATE refunds
     SET status = 'failed',
         metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('last_error', $2),
         updated_at = NOW()
     WHERE idempotency_key = $1 AND status = 'pending'`,
    [idempotencyKey, String(message).slice(0, 2000)]
  );
};

export const markTransactionRefundedIfFullyProcessed = async (transactionId) => {
  const result = await query(
    `UPDATE transactions
     SET status = 'refunded', updated_at = NOW()
     WHERE id = $1 AND status = 'paid'
       AND (SELECT COALESCE(SUM(amount_minor_units), 0)
            FROM refunds
            WHERE transaction_id = $1 AND status = 'processed')
           >= amount_minor_units
     RETURNING id`,
    [transactionId]
  );
  return result.rows.length > 0;
};

