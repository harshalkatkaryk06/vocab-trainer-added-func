import { query } from "../db/neon.js";
import { ApiError } from "../utils/ApiError.js";

const getPaymentState = async (transactionId) => {
  const result = await query(
    `SELECT id, status, razorpay_payment_id, subscription_id,
            subscription_activation_status
     FROM transactions WHERE id = $1`,
    [transactionId]
  );
  return result.rows[0] || null;
};

export const transitionPaymentToPaid = async (transactionId, paymentId) => {
  try {
    const result = await query(
      `UPDATE transactions
       SET status = 'paid',
           razorpay_payment_id = $2,
           paid_at = COALESCE(paid_at, NOW()),
           subscription_activation_status =
             CASE WHEN subscription_activation_status = 'activated'
                  THEN 'activated' ELSE 'pending' END,
           updated_at = NOW()
       WHERE id = $1 AND status IN ('created', 'failed')
       RETURNING id, status, razorpay_payment_id, subscription_id,
                 subscription_activation_status`,
      [transactionId, paymentId]
    );
    if (result.rows.length) return { changed: true, ...result.rows[0] };
  } catch (error) {
    if (error.code !== "23505") throw error;
    const owner = await query(
      "SELECT id FROM transactions WHERE razorpay_payment_id = $1",
      [paymentId]
    );
    if (owner.rows[0]?.id !== transactionId) {
      throw new ApiError("Payment is already linked to another transaction", 409);
    }
  }

  const current = await getPaymentState(transactionId);
  if (!current) throw new ApiError("Transaction not found", 404);
  if (current.status === "paid" && current.razorpay_payment_id === paymentId) {
    return { changed: false, ...current };
  }
  if (current.status === "paid") {
    throw new ApiError("Transaction is already paid with a different payment", 409);
  }
  throw new ApiError(`Cannot mark a ${current.status} transaction as paid`, 409);
};

export const transitionPaymentToFailed = async (transactionId) => {
  const result = await query(
    `UPDATE transactions
     SET status = 'failed', updated_at = NOW()
     WHERE id = $1 AND status = 'created'
     RETURNING id, status`,
    [transactionId]
  );
  if (result.rows.length) return { changed: true, ...result.rows[0] };

  const current = await getPaymentState(transactionId);
  if (!current) return null;
  return { changed: false, ...current };
};

export const recordSubscriptionActivation = async (
  transactionId,
  status,
  subscriptionId = null
) => {
  if (!["pending", "activated", "failed"].includes(status)) {
    throw new Error(`Invalid subscription activation status: ${status}`);
  }
  const result = await query(
    `UPDATE transactions
     SET subscription_activation_status = $2,
         subscription_id = COALESCE($3, subscription_id),
         updated_at = NOW()
     WHERE id = $1 AND status = 'paid'
     RETURNING id`,
    [transactionId, status, subscriptionId]
  );
  if (!result.rows.length) {
    throw new ApiError("Paid transaction was not available for activation update", 409);
  }
};
