import mongoose from "mongoose";
import { query } from "../db/neon.js";
import Plan from "../models/Plan.js";
import Subscription from "../models/Subscription.js";
import CancellationRequest from "../models/CancellationRequest.js";
import Transaction from "../models/Transaction.js";
import { activatePurchasedSubscription } from "./subscriptionService.js";
import { ApiError } from "../utils/ApiError.js";
import { transitionPaymentToPaid, recordSubscriptionActivation } from "./paymentTransitionService.js";
import logger from "../config/logger.js";

const RECONCILIATION_BATCH_SIZE = 25;
// Leave a timer cycle for untouched payments before retrying a failed batch.
const FULFILLMENT_RETRY_DELAY_MS = 2 * 60 * 1000;

const withTransaction = async (operation) => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await operation(session);
      });
      return result;
    } catch (error) {
      if (error.code !== 11000 || attempt > 0) throw error;
    } finally {
      await session.endSession();
    }
  }
};

export const recordPaymentAndFulfill = async ({
  orderId,
  userId,
  paymentId,
  signature,
  amount,
  currency,
}) => {
  const params = [orderId];
  let ownerClause = "";
  if (userId) {
    params.push(userId.toString());
    ownerClause = " AND user_id = $2";
  }
  const found = await query(
    `SELECT id, user_id, plan_id, subscription_id, amount_minor_units, currency,
            status, razorpay_order_id, razorpay_payment_id, paid_at,
            welcome_email_sent_at, subscription_activation_status,
            plan_snapshot, description, metadata, created_at, updated_at
     FROM transactions WHERE razorpay_order_id = $1${ownerClause}`,
    params
  );
  let row = found.rows[0];
  if (!row) throw new ApiError("Transaction not found", 404);

  if (amount !== undefined &&
    (Number(row.amount_minor_units) !== amount || row.currency !== currency)) {
    throw new ApiError("Payment amount or currency does not match the order", 400);
  }
  if (row.status === "refunded" || row.status === "cancelled") {
    throw new ApiError("This payment can no longer be fulfilled", 409);
  }
  if (row.razorpay_payment_id && row.razorpay_payment_id !== paymentId) {
    throw new ApiError("Order is already associated with another payment", 409);
  }
  if (row.razorpay_payment_id !== paymentId) {
    await transitionPaymentToPaid(row.id, paymentId);
    const updated = await query(
      `UPDATE transactions SET updated_at = NOW()
       WHERE id = $1 AND razorpay_payment_id = $2
       RETURNING id, user_id, plan_id, subscription_id, amount_minor_units, currency,
         status, razorpay_order_id, razorpay_payment_id, paid_at,
         welcome_email_sent_at, subscription_activation_status, plan_snapshot,
         description, metadata, created_at, updated_at`,
      [row.id, paymentId]
    );
    row = updated.rows[0];
  }
  if (!row) throw new ApiError("Payment state changed; retry verification", 409);
  let subscription;
  let didFulfill = false;
  if (row.subscription_id) {
    subscription = await Subscription.findById(row.subscription_id);
    if (!subscription) throw new ApiError("Payment entitlement link is inconsistent", 409);
  } else {
    let plan = row.plan_snapshot;
    if (typeof plan === "string") plan = JSON.parse(plan);
    if (!plan?.displayName) plan = await Plan.findById(row.plan_id).lean();
    if (!plan) throw new ApiError("Purchase plan data is unavailable for recovery", 409);
    subscription = await activatePurchasedSubscription({
      userId: row.user_id,
      plan: { ...plan, _id: row.plan_id },
      paymentId,
    });
    await recordSubscriptionActivation(row.id, "activated", subscription._id.toString());
    didFulfill = true;
    row.subscription_id = subscription._id.toString();
    row.subscription_activation_status = "activated";
  }
  const transaction = {
    _id: row.id, id: row.id, userId: row.user_id, planId: row.plan_id,
    subscriptionId: row.subscription_id, amount: Number(row.amount_minor_units),
    currency: row.currency, status: row.status, razorpayOrderId: row.razorpay_order_id,
    razorpayPaymentId: row.razorpay_payment_id, paidAt: row.paid_at,
    welcomeEmailSentAt: row.welcome_email_sent_at, planSnapshot: row.plan_snapshot,
    fulfillmentStatus: row.subscription_activation_status === "activated" ? "complete" : "pending",
  };
  return { transaction, subscription, didFulfill };
};

const completeFulfillment = async (transactionId) =>
  withTransaction(async (session) => {
    const transaction = await Transaction.findById(transactionId).session(session);
    if (!transaction || transaction.status !== "paid") {
      throw new ApiError("Paid transaction is unavailable for fulfillment", 409);
    }

    if (transaction.fulfillmentStatus === "complete" && transaction.subscriptionId) {
      const subscription = await Subscription.findById(
        transaction.subscriptionId
      ).session(session);
      if (!subscription || subscription.userId.toString() !== transaction.userId.toString()) {
        throw new ApiError("Payment entitlement link is inconsistent", 409);
      }
      return { transaction, subscription, didFulfill: false };
    }

    if (!transaction.razorpayPaymentId) {
      throw new ApiError("Paid transaction has no payment reference", 409);
    }

    let subscription;
    if (transaction.subscriptionId) {
      subscription = await Subscription.findById(
        transaction.subscriptionId
      ).session(session);
      if (
        !subscription ||
        subscription.userId.toString() !== transaction.userId.toString()
      ) {
        throw new ApiError("Payment entitlement link is inconsistent", 409);
      }
    } else {
      let plan = transaction.planSnapshot;
      if (!plan?.displayName) {
        plan = await Plan.findById(transaction.planId).session(session).lean();
      }
      if (!plan) {
        throw new ApiError("Purchase plan data is unavailable for recovery", 409);
      }

      subscription = await activatePurchasedSubscription({
        userId: transaction.userId,
        plan: { ...plan, _id: transaction.planId },
        paymentId: transaction.razorpayPaymentId,
        session,
      });
    }

    transaction.subscriptionId = subscription._id;
    transaction.fulfillmentStatus = "complete";
    transaction.fulfilledAt = new Date();
    await transaction.save({ session });
    return { transaction, subscription, didFulfill: true };
  });

export const reconcilePendingPaymentFulfillments = async () => {
  const now = new Date();
  const pending = await Transaction.find({
    status: "paid",
    $and: [
      {
        $or: [
          { fulfillmentStatus: { $ne: "complete" } },
          { subscriptionId: null },
          { subscriptionId: { $exists: false } },
        ],
      },
      {
        $or: [
          { fulfillmentNextAttemptAt: null },
          { fulfillmentNextAttemptAt: { $lte: now } },
        ],
      },
    ],
  })
    // MongoDB sorts null/missing retry dates first, ahead of scheduled retries.
    .sort({ fulfillmentNextAttemptAt: 1, paidAt: 1, _id: 1 })
    .limit(RECONCILIATION_BATCH_SIZE)
    .select("_id")
    .lean();

  let fulfilled = 0;
  for (const { _id } of pending) {
    try {
      const result = await completeFulfillment(_id);
      if (result.didFulfill) fulfilled += 1;
    } catch (error) {
      const attemptedAt = new Date();
      let retryState;
      try {
        retryState = await Transaction.findOneAndUpdate(
          {
            _id,
            status: "paid",
            $or: [
              { fulfillmentStatus: { $ne: "complete" } },
              { subscriptionId: null },
              { subscriptionId: { $exists: false } },
            ],
          },
          {
            $inc: { fulfillmentAttempts: 1 },
            $set: {
              fulfillmentLastAttemptAt: attemptedAt,
              fulfillmentNextAttemptAt: new Date(
                attemptedAt.getTime() + FULFILLMENT_RETRY_DELAY_MS
              ),
            },
          },
          { returnDocument: "after" }
        )
        .select("+fulfillmentAttempts +fulfillmentNextAttemptAt")
          .lean();
      } catch (retryError) {
        logger.error("Could not schedule payment fulfillment retry", {
          transactionId: _id.toString(),
          error: retryError.message,
        });
        continue;
      }

      logger.error("Payment fulfillment recovery failed", {
        transactionId: _id.toString(),
        attempt: retryState?.fulfillmentAttempts,
        nextAttemptAt: retryState?.fulfillmentNextAttemptAt,
        error: error.message,
      });
    }
  }
  return { scanned: pending.length, fulfilled };
};

export const applyRefundWebhook = async ({ refundId, paymentId, amount, status }) => {
  if (refundId || paymentId) {
    const match = await query(
      `SELECT r.id AS refund_row_id, r.status AS refund_status,
              r.amount_minor_units AS refund_amount, r.razorpay_refund_id,
              t.id, t.source_mongo_id, t.user_id, t.plan_id, t.subscription_id,
              t.amount_minor_units, t.currency, t.status, t.razorpay_order_id,
              t.razorpay_payment_id, t.paid_at, t.plan_snapshot, t.description,
              t.metadata, t.created_at, t.updated_at
       FROM refunds r JOIN transactions t ON t.id = r.transaction_id
       WHERE ($1::text IS NOT NULL AND r.razorpay_refund_id = $1)
          OR ($2::text IS NOT NULL AND r.razorpay_payment_id = $2
              AND r.amount_minor_units = $3)
       ORDER BY r.created_at DESC LIMIT 1`,
      [refundId || null, paymentId || null, amount]
    );
    const refundRow = match.rows[0];
    if (refundRow) {
      if (!Number.isSafeInteger(amount) || amount <= 0 ||
          amount !== Number(refundRow.refund_amount) ||
          (paymentId && paymentId !== refundRow.razorpay_payment_id)) {
        throw new ApiError("Refund details do not match the payment record", 400);
      }
      const nextStatus = refundRow.refund_status === "processed" ? "processed" : status;
      const stateChanged = refundRow.refund_status !== nextStatus;
      if (stateChanged || (refundId && !refundRow.razorpay_refund_id)) {
        await query(
          `UPDATE refunds SET status = $2,
             razorpay_refund_id = COALESCE(razorpay_refund_id, $3), updated_at = NOW()
           WHERE id = $1`,
          [refundRow.refund_row_id, nextStatus, refundId || null]
        );
      }
      if (nextStatus === "processed") {
        await markNeonTransactionRefunded(refundRow.id);
      }

      const transaction = toNeonTransaction(refundRow);
      transaction.refundId = refundId || refundRow.razorpay_refund_id;
      transaction.refundAmount = amount;
      transaction.refundStatus = nextStatus;
      const request = await CancellationRequest.findOne({
        $or: [
          ...(refundId ? [{ razorpayRefundId: refundId }] : []),
          { transactionId: refundRow.id },
          ...(refundRow.source_mongo_id ? [{ transactionId: refundRow.source_mongo_id }] : []),
        ],
        status: { $in: ["approved", "completed"] },
      }).sort({ createdAt: -1 });
      let subscription = request
        ? await Subscription.findById(request.subscriptionId)
        : refundRow.subscription_id
          ? await Subscription.findById(refundRow.subscription_id)
          : null;

      if (request && (stateChanged || request.refundStatus !== nextStatus)) {
        request.refundStatus = nextStatus;
        request.refundUpdatedAt = new Date();
        if (refundId) request.razorpayRefundId = refundId;
        if (nextStatus === "processed") {
          request.status = "completed";
          request.isOpen = false;
        }
        await request.save();
      }
      if (subscription && request && stateChanged) {
        if (nextStatus === "failed") {
          const unexpired = !subscription.expiryDate || subscription.expiryDate > new Date();
          if (subscription.status === "cancelled" && unexpired) {
            subscription.status = "active";
            subscription.cancelledAt = null;
            subscription.cancellationReason = null;
            await subscription.save();
          }
        } else if (nextStatus === "processed" && subscription.status === "active") {
          subscription.status = "cancelled";
          subscription.cancelledAt = new Date();
          subscription.cancellationReason = "Subscription refund processed";
          await subscription.save();
        }
      }
      return { transaction, cancellationRequest: request, subscription, stateChanged };
    }
  }

  return withTransaction(async (session) => {
    let transaction = refundId
      ? await Transaction.findOne({ refundId }).session(session)
      : null;
    if (!transaction && paymentId) {
      transaction = await Transaction.findOne({
        razorpayPaymentId: paymentId,
      }).session(session);
    }
    if (!transaction) throw new ApiError("Refund payment was not found", 404);
    if (paymentId && transaction.razorpayPaymentId !== paymentId) {
      throw new ApiError("Refund does not match the transaction payment", 409);
    }
    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > transaction.amount
    ) {
      throw new ApiError("Refund amount is invalid", 400);
    }
    if (transaction.refundId && refundId && transaction.refundId !== refundId) {
      throw new ApiError("Transaction is linked to another refund", 409);
    }

    const nextStatus =
      transaction.refundStatus === "processed" ? "processed" : status;
    const stateChanged = transaction.refundStatus !== nextStatus;
    if (stateChanged) {
      transaction.refundStatus = nextStatus;
      transaction.refundId ||= refundId;
      transaction.refundAmount = amount;
      transaction.refundedAt = new Date();
      if (
        nextStatus === "processed" &&
        amount >= transaction.amount
      ) {
        transaction.status = "refunded";
      }
      await transaction.save({ session });
    }

    const cancellationRequest = await CancellationRequest.findOne({
      transactionId: transaction._id,
      status: { $in: ["approved", "completed"] },
    }).sort({ createdAt: -1 }).session(session);
    let subscription = cancellationRequest
      ? await Subscription.findById(cancellationRequest.subscriptionId).session(session)
      : transaction.subscriptionId
        ? await Subscription.findById(transaction.subscriptionId).session(session)
        : null;

    if (cancellationRequest && stateChanged) {
      cancellationRequest.refundStatus = nextStatus;
      cancellationRequest.refundUpdatedAt = new Date();
      if (refundId) cancellationRequest.razorpayRefundId = refundId;
      if (nextStatus === "processed") {
        cancellationRequest.status = "completed";
        cancellationRequest.isOpen = false;
      }
      await cancellationRequest.save({ session });
    }

    if (subscription && cancellationRequest && stateChanged) {
      if (nextStatus === "failed") {
        const unexpired = !subscription.expiryDate || subscription.expiryDate > new Date();
        if (subscription.status === "cancelled" && unexpired) {
          subscription.status = "active";
          subscription.cancelledAt = null;
          subscription.cancellationReason = null;
          await subscription.save({ session });
        }
      } else if (nextStatus === "processed" && subscription.status === "active") {
        subscription.status = "cancelled";
        subscription.cancelledAt = new Date();
        subscription.cancellationReason = "Subscription refund processed";
        await subscription.save({ session });
      }
    }

    return { transaction, cancellationRequest, subscription, stateChanged };
  });
};

const toNeonTransaction = (row) => ({
  _id: row.source_mongo_id || row.id,
  neon_id: row.id,
  userId: row.user_id,
  planId: row.plan_id,
  subscriptionId: row.subscription_id,
  amount: Number(row.amount_minor_units),
  currency: row.currency,
  status: row.status,
  razorpayOrderId: row.razorpay_order_id,
  razorpayPaymentId: row.razorpay_payment_id,
  paidAt: row.paid_at,
  planSnapshot: row.plan_snapshot || {},
  createdAt: row.created_at,
});

const markNeonTransactionRefunded = async (transactionId) => {
  await query(
    `UPDATE transactions SET status = 'refunded', updated_at = NOW()
     WHERE id = $1 AND status = 'paid'
       AND (SELECT COALESCE(SUM(amount_minor_units), 0) FROM refunds
            WHERE transaction_id = $1 AND status = 'processed') >= amount_minor_units`,
    [transactionId]
  );
};
