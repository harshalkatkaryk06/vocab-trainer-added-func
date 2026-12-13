import mongoose from "mongoose";
import Plan from "../models/Plan.js";
import Subscription from "../models/Subscription.js";
import Transaction from "../models/Transaction.js";
import CancellationRequest from "../models/CancellationRequest.js";
import { activatePurchasedSubscription } from "./subscriptionService.js";
import { ApiError } from "../utils/ApiError.js";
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
  const query = { razorpayOrderId: orderId };
  if (userId) query.userId = userId;
  let transaction = await Transaction.findOne(query);
  if (!transaction) throw new ApiError("Transaction not found", 404);

  if (
    amount !== undefined &&
    (transaction.amount !== amount ||
      transaction.currency !== currency)
  ) {
    throw new ApiError("Payment amount or currency does not match the order", 400);
  }
  if (transaction.status === "refunded" || transaction.status === "cancelled") {
    throw new ApiError("This payment can no longer be fulfilled", 409);
  }
  if (
    transaction.razorpayPaymentId &&
    transaction.razorpayPaymentId !== paymentId
  ) {
    throw new ApiError("Order is already associated with another payment", 409);
  }

  if (transaction.fulfillmentStatus !== "complete") {
    const conflictingPayment = await Transaction.exists({
      _id: { $ne: transaction._id },
      razorpayPaymentId: paymentId,
    });
    if (conflictingPayment) {
      throw new ApiError("Payment is already associated with another order", 409);
    }

    const update = {
      status: "paid",
      razorpayPaymentId: paymentId,
      paidAt: transaction.paidAt || new Date(),
      fulfillmentStatus: "pending",
    };
    if (signature) update.razorpaySignature = signature;

    transaction = await Transaction.findOneAndUpdate(
      {
        _id: transaction._id,
        status: { $in: ["created", "failed", "paid"] },
        fulfillmentStatus: { $ne: "complete" },
        $or: [
          { razorpayPaymentId: null },
          { razorpayPaymentId: { $exists: false } },
          { razorpayPaymentId: paymentId },
        ],
      },
      { $set: update },
      { new: true, runValidators: true }
    );

    if (!transaction) {
      transaction = await Transaction.findOne(query);
      if (
        !transaction ||
        transaction.razorpayPaymentId !== paymentId ||
        transaction.status !== "paid"
      ) {
        throw new ApiError("Payment state changed; retry verification", 409);
      }
    }
  }

  const result = await completeFulfillment(transaction._id);
  return { ...result, transaction: await Transaction.findById(transaction._id) };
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

export const applyRefundWebhook = async ({ refundId, paymentId, amount, status }) =>
  withTransaction(async (session) => {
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
