import mongoose from "mongoose";
import CancellationRequest from "../models/CancellationRequest.js";
import Subscription from "../models/Subscription.js";
import Transaction from "../models/Transaction.js";
import User from "../models/User.js";
import { query } from "../db/neon.js";
import { logAudit } from "../utils/auditLog.js";
import { createAlert } from "../services/alertService.js";
import {
  sendCancellationRequestApproved,
  sendCancellationRequestRejected,
} from "../services/cancellationEmailService.js";
import { ApiError } from "../utils/ApiError.js";
import { createRazorpayRefund } from "../services/razorpayRefundService.js";
import {
  markTransactionRefundedIfFullyProcessed,
  reserveRefund,
  setRefundFailure,
  setRefundGatewayId,
} from "../services/neonRefundService.js";
import asyncHandler from "../utils/asyncHandler.js";
import logger from "../config/logger.js";

const isMongoObjectId = (value) => mongoose.isValidObjectId(value);
const isUuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const toTransactionShape = (row) => ({
  _id: row.source_mongo_id || row.id,
  neon_id: row.id,
  source_mongo_id: row.source_mongo_id,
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
  description: row.description,
  metadata: row.metadata || {},
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const getRequestContext = async (request) => {
  const customer = await User.findById(request.userId)
    .select("username email")
    .lean();
  if (!customer) {
    throw new ApiError(
      "Cancellation request is missing its customer.",
      409
    );
  }

  let transaction = null;
  let isNeonDb = false;

  // Payment rows now live in Neon, including migrated rows identified by
  // source_mongo_id. Resolve them before consulting MongoDB's historical copy.
  const neonSql = isMongoObjectId(request.transactionId)
    ? `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
              amount_minor_units, currency, status, razorpay_order_id,
              razorpay_payment_id, paid_at, welcome_email_sent_at,
              subscription_activation_status, plan_snapshot, description,
              metadata, created_at, updated_at
       FROM transactions WHERE source_mongo_id = $1`
    : isUuid(request.transactionId)
      ? `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
              amount_minor_units, currency, status, razorpay_order_id,
              razorpay_payment_id, paid_at, welcome_email_sent_at,
              subscription_activation_status, plan_snapshot, description,
              metadata, created_at, updated_at
       FROM transactions WHERE id = $1::uuid`
      : null;
  if (neonSql) {
    const neonResult = await query(neonSql, [request.transactionId]);
    if (neonResult.rows.length > 0) {
      transaction = toTransactionShape(neonResult.rows[0]);
      isNeonDb = true;
    }
  }

  // Historical records not present in Neon remain readable from MongoDB.
  if (!transaction && isMongoObjectId(request.transactionId)) {
    transaction = await Transaction.findById(request.transactionId).lean();
  }

  if (!transaction) {
    throw new ApiError(
      "Cancellation request is missing its customer, transaction, or subscription.",
      409
    );
  }

  const subscription = await Subscription.findById(request.subscriptionId);
  if (!subscription) {
    throw new ApiError(
      "Cancellation request is missing its customer, transaction, or subscription.",
      409
    );
  }

  if (
    transaction.userId.toString() !== request.userId.toString() ||
    subscription.userId.toString() !== request.userId.toString() ||
    transaction.subscriptionId?.toString() !== request.subscriptionId.toString()
  ) {
    throw new ApiError("Cancellation request ownership data is inconsistent.", 409);
  }

  return { customer, transaction, subscription, isNeonDb };
};

const logDecision = async ({ request, req, action, customer, metadata }) => {
  try {
    await logAudit({
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action,
      targetType: "CancellationRequest",
      targetId: request._id,
      targetEmail: customer.email,
      metadata,
      ip: req.ip,
      userAgent: req.get("User-Agent") || undefined,
    });
  } catch (error) {
    logger.error(`Cancellation decision audit failed: ${error.message}`);
  }

  try {
    await createAlert({
      type: action,
      category: "payment",
      severity: "INFO",
      title:
        action === "cancellation_request_approved"
          ? "Cancellation request approved"
          : "Cancellation request rejected",
      description: `Super Admin ${req.user.email} ${action.endsWith("approved") ? "approved" : "rejected"} cancellation request ${request._id}.`,
      userId: request.userId,
      userEmail: customer.email,
      ip: req.ip,
      userAgent: req.get("User-Agent") || undefined,
      metadata: {
        requestId: request._id.toString(),
        ...metadata,
      },
      notify: false,
    });
  } catch (error) {
    logger.error(`Cancellation decision alert failed: ${error.message}`);
  }
};

const sendDecisionEmail = async ({ request, customer }) => {
  try {
    if (request.status === "rejected") {
      await sendCancellationRequestRejected({
        to: customer.email,
        userName: customer.username,
        request,
      });
    } else {
      await sendCancellationRequestApproved({
        to: customer.email,
        userName: customer.username,
        request,
      });
    }
  } catch (error) {
    logger.error(`Cancellation decision email failed: ${error.message}`);
    try {
      await createAlert({
        type: "cancellation_decision_email_failed",
        category: "payment",
        severity: "WARNING",
        title: "Cancellation decision email failed",
        description: `Could not notify ${customer.email} about cancellation request ${request._id}.`,
        userId: request.userId,
        userEmail: customer.email,
        metadata: { requestId: request._id.toString(), status: request.status },
        notify: false,
      });
    } catch (alertError) {
      logger.error(
        `Cancellation decision email failure alert failed: ${alertError.message}`
      );
    }
    return;
  }

  try {
    request.decisionEmailSentAt = new Date();
    await request.save();
  } catch (error) {
    logger.error(
      `Cancellation decision email timestamp update failed: ${error.message}`
    );
  }
};

export const listCancellationRequestsForReview = asyncHandler(
  async (req, res) => {
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 100);
    const filter = {};
    if (req.query.status) {
      if (
        !["pending_review", "approved", "rejected", "completed"].includes(
          req.query.status
        )
      ) {
        throw new ApiError("Invalid cancellation request status filter.", 400);
      }
      filter.status = req.query.status;
    }

    const [requests, total] = await Promise.all([
      CancellationRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("userId", "username email")
        .populate("subscriptionId", "status startDate expiryDate planSnapshot")
        .populate(
          "transactionId",
          "amount currency status razorpayPaymentId refundAmount refundStatus refundId paidAt planSnapshot"
        )
        .lean(),
      CancellationRequest.countDocuments(filter),
    ]);

    // Resolve NeonDB transactions for requests whose transactionId is a UUID
    // (Mongo ObjectIds are handled by the regular Mongoose populate above).
    const neonRequests = requests.filter(
      (r) => isUuid(r.transactionId)
    );
    if (neonRequests.length > 0) {
      const neonIds = neonRequests.map((r) => r.transactionId);
      const neonRows = await query(
        `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
                amount_minor_units, currency, status, razorpay_order_id,
                razorpay_payment_id, paid_at, plan_snapshot, description,
                metadata, created_at, updated_at
         FROM transactions
         WHERE id = ANY($1::uuid[]) OR source_mongo_id = ANY($2::text[])`,
        [neonIds, neonIds]
      );
      const neonMap = new Map();
      for (const row of neonRows.rows) {
        const shape = toTransactionShape(row);
        neonMap.set(shape.neon_id, shape);
        if (shape.source_mongo_id) {
          neonMap.set(shape.source_mongo_id, shape);
        }
      }
      for (const req of neonRequests) {
        const resolved = neonMap.get(req.transactionId);
        if (resolved) {
          req.transactionId = resolved;
        }
      }
    }

    return res.status(200).json({
      success: true,
      count: requests.length,
      total,
      page,
      limit,
      data: requests,
    });
  }
);

export const approveCancellationRequest = asyncHandler(async (req, res) => {
  let request = await CancellationRequest.findById(req.params.id);
  if (!request) throw new ApiError("Cancellation request not found", 404);
  const retryingRefund =
    request.status === "approved" &&
    request.refundStatus === "pending" &&
    !request.razorpayRefundId;
  if (
    !retryingRefund &&
    (request.status !== "pending_review" || !request.isOpen)
  ) {
    throw new ApiError("Only open requests pending review can be approved.", 409);
  }

  const { customer, transaction, subscription, isNeonDb } = await getRequestContext(request);
  const refundAmount = request.refundSnapshot?.refundAmount;
  if (
    !Number.isSafeInteger(refundAmount) ||
    refundAmount < 0 ||
    refundAmount > transaction.amount
  ) {
    throw new ApiError("The saved refund amount is invalid.", 409);
  }
  if (subscription.status !== "active") {
    throw new ApiError("The subscription is no longer active.", 409);
  }
  if (transaction.status !== "paid") {
    throw new ApiError("The payment is no longer eligible for cancellation.", 409);
  }
  if (!retryingRefund && (transaction.refundId || transaction.refundStatus)) {
    throw new ApiError(
      "A refund has already been initiated or processed for this payment.",
      409
    );
  }
  if (refundAmount > 0 && !transaction.razorpayPaymentId) {
    throw new ApiError("The payment has no Razorpay payment reference.", 409);
  }

  if (!retryingRefund) {
    request = await CancellationRequest.findOneAndUpdate(
      { _id: req.params.id, status: "pending_review", isOpen: true },
      {
        $set: {
          status: "approved",
          reviewedBy: req.user.userId,
          reviewedAt: new Date(),
          reviewerNote: req.body.reviewerNote || "",
          ...(refundAmount > 0
            ? { refundStatus: "pending", refundUpdatedAt: new Date(), isOpen: false }
            : {}),
        },
      },
      { new: true, runValidators: true }
    );
    if (!request) {
      throw new ApiError("Only open requests pending review can be approved.", 409);
    }
  }

  if (refundAmount > 0) {
    let refund;
    let refundAlreadyRecorded = false;
    const idempotencyKey = `cancel_${request._id}`;
    if (isNeonDb) {
      const reservation = await reserveRefund({
        transactionId: transaction.neon_id,
        idempotencyKey,
        amount: refundAmount,
        currency: transaction.currency || "INR",
        reason: `Cancellation request ${request._id} approved`,
        paymentId: transaction.razorpayPaymentId,
      });
      if (reservation.refund.razorpay_refund_id) {
        refund = {
          id: reservation.refund.razorpay_refund_id,
          status: reservation.refund.status,
        };
        refundAlreadyRecorded = true;
      }
      // A pending reservation without a gateway ID may be from an earlier
      // attempt that reached Razorpay but failed before persisting its reply.
      // Replay the identical request with the same idempotency key to recover it.
    }

    if (!refund) {
      try {
        refund = await createRazorpayRefund({
          paymentId: transaction.razorpayPaymentId,
          idempotencyKey,
          amount: refundAmount,
          receipt: `cancel_${request._id}`,
          notes: {
            cancellationRequestId: request._id.toString(),
            subscriptionId: subscription._id.toString(),
            userId: request.userId.toString(),
          },
        });
        if (!refund?.id) {
          throw new Error("Razorpay did not return a refund reference.");
        }
      } catch (error) {
        logger.error(
          `Razorpay refund request failed for cancellation request ${request._id}: status=${error.statusCode || error.status || "unknown"}, code=${error.gatewayCode || "unknown"}, message=${error.message}`
        );
        const statusCode = Number(error.statusCode || error.status);
        const definitiveRejection =
          statusCode >= 400 && statusCode < 500 && ![408, 409].includes(statusCode);
        if (isNeonDb && definitiveRejection) {
          await setRefundFailure(idempotencyKey, error.message).catch((recordError) => {
            logger.error(`Could not record failed refund reservation: ${recordError.message}`);
          });
        }
        throw new ApiError(
          definitiveRejection
            ? `Razorpay rejected the refund: ${error.message}`
            : "Refund status is not confirmed. The same request can be safely retried.",
          502
        );
      }
    }

    if (isNeonDb && !refundAlreadyRecorded) {
      const refundStatus = refund.status === "failed" ? "failed" :
        refund.status === "processed" ? "processed" : "pending";
      try {
        await setRefundGatewayId(idempotencyKey, refund.id, refundStatus);
      } catch (error) {
        logger.error(
          `Razorpay refund ${refund.id} was created but could not be linked to cancellation request ${request._id}: ${error.message}`
        );
        throw new ApiError(
          "Razorpay may have created the refund, but the app could not save its reference. Retry this same request to recover the existing refund.",
          502
        );
      }
    }

    const refundStatus = refund.status === "failed" ? "failed" :
      refund.status === "processed" ? "processed" : "pending";
    if (isNeonDb) {
      const currentRequest = await CancellationRequest.findById(request._id);
      if (!currentRequest) throw new ApiError("Cancellation request disappeared during refund", 409);
      currentRequest.razorpayRefundId = refund.id;
      currentRequest.refundStatus = refundStatus;
      currentRequest.refundUpdatedAt = new Date();
      currentRequest.isOpen = false;
      if (refundStatus === "processed") currentRequest.status = "completed";
      await currentRequest.save();
      request = currentRequest;

      if (refundStatus !== "failed") {
        subscription.status = "cancelled";
        subscription.cancelledAt = new Date();
        subscription.cancellationReason = `Cancellation request approved: ${request.reason}`;
        await subscription.save();
      }
      if (refundStatus === "processed") {
        await markTransactionRefundedIfFullyProcessed(transaction.neon_id);
      }
      transaction.refundId = refund.id;
      transaction.refundAmount = refundAmount;
      transaction.refundStatus = refundStatus;
    } else {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const currentRequest = await CancellationRequest.findById(request._id).session(session);
        const currentTransaction = await Transaction.findById(transaction._id).session(session);
        const currentSubscription = await Subscription.findById(subscription._id).session(session);
        if (!currentRequest || !currentTransaction || !currentSubscription) {
          throw new ApiError("Cancellation records changed during refund", 409);
        }
        if (currentTransaction.refundId && currentTransaction.refundId !== refund.id) {
          throw new ApiError("Payment is already linked to another refund", 409);
        }

        const effectiveStatus =
          currentTransaction.refundStatus === "processed" ? "processed" :
            currentTransaction.refundStatus === "failed" && refundStatus === "pending"
              ? "failed"
              : refundStatus;
        currentRequest.razorpayRefundId = refund.id;
        currentRequest.refundStatus = effectiveStatus;
        currentRequest.refundUpdatedAt = new Date();
        currentRequest.isOpen = false;
        if (effectiveStatus === "processed") currentRequest.status = "completed";

        currentTransaction.refundId = refund.id;
        currentTransaction.refundAmount = refundAmount;
        currentTransaction.refundStatus = effectiveStatus;
        currentTransaction.refundedAt = new Date();
        currentTransaction.refundReason = `Cancellation request ${request._id} approved`;
        if (effectiveStatus === "processed" && refundAmount >= currentTransaction.amount) {
          currentTransaction.status = "refunded";
        }

        if (effectiveStatus !== "failed") {
          currentSubscription.status = "cancelled";
          currentSubscription.cancelledAt = new Date();
          currentSubscription.cancellationReason = `Cancellation request approved: ${request.reason}`;
        }

        await currentRequest.save({ session });
        await currentTransaction.save({ session });
        await currentSubscription.save({ session });
        request = currentRequest;
        transaction.refundStatus = currentTransaction.refundStatus;
        transaction.refundId = currentTransaction.refundId;
        transaction.refundAmount = currentTransaction.refundAmount;
        subscription.status = currentSubscription.status;
      });
    } finally {
      await session.endSession();
    }
    }
  } else {
    if (isNeonDb) {
      request.status = "completed";
      request.isOpen = false;
      await request.save();
      subscription.status = "cancelled";
      subscription.cancelledAt = new Date();
      subscription.cancellationReason = `Cancellation request approved: ${request.reason}`;
      await subscription.save();
      transaction.refundAmount = 0;
      transaction.refundReason = `Cancellation request ${request._id} approved with no refund`;
    } else {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const currentRequest = await CancellationRequest.findById(request._id).session(session);
        const currentTransaction = await Transaction.findById(transaction._id).session(session);
        const currentSubscription = await Subscription.findById(subscription._id).session(session);
        if (!currentRequest || !currentTransaction || !currentSubscription) {
          throw new ApiError("Cancellation records changed during approval", 409);
        }
        currentRequest.status = "completed";
        currentRequest.isOpen = false;
        currentTransaction.refundAmount = 0;
        currentTransaction.refundReason = `Cancellation request ${request._id} approved with no refund`;
        currentSubscription.status = "cancelled";
        currentSubscription.cancelledAt = new Date();
        currentSubscription.cancellationReason = `Cancellation request approved: ${request.reason}`;
        await currentRequest.save({ session });
        await currentTransaction.save({ session });
        await currentSubscription.save({ session });
        request = currentRequest;
        transaction.refundAmount = 0;
        subscription.status = "cancelled";
      });
    } finally {
      await session.endSession();
    }
    }
  }

  const metadata = {
    subscriptionId: subscription._id.toString(),
    transactionId: transaction._id.toString(),
    refundId: request.razorpayRefundId,
    refundAmount,
  };
  await logDecision({
    request,
    req,
    action: "cancellation_request_approved",
    customer,
    metadata,
  });
  await sendDecisionEmail({ request, customer });

  return res.status(200).json({
    success: true,
    message:
      refundAmount > 0
        ? "Cancellation approved and refund initiated."
        : "Cancellation approved with no refund due.",
    data: request,
  });
});

export const rejectCancellationRequest = asyncHandler(async (req, res) => {
  const pendingRequest = await CancellationRequest.findById(req.params.id);
  if (!pendingRequest) throw new ApiError("Cancellation request not found", 404);
  if (pendingRequest.status !== "pending_review" || !pendingRequest.isOpen) {
    throw new ApiError("Only open requests pending review can be rejected.", 409);
  }
  const { customer, subscription } = await getRequestContext(pendingRequest);
  if (subscription.status !== "active") {
    throw new ApiError("The subscription is no longer active.", 409);
  }

  const request = await CancellationRequest.findOneAndUpdate(
    {
      _id: req.params.id,
      status: "pending_review",
      isOpen: true,
    },
    {
      $set: {
        status: "rejected",
        isOpen: false,
        reviewedBy: req.user.userId,
        reviewedAt: new Date(),
        reviewerNote: req.body.reviewerNote || "",
      },
    },
    { new: true, runValidators: true }
  );
  if (!request) {
    const existing = await CancellationRequest.findById(req.params.id)
      .select("status")
      .lean();
    if (!existing) throw new ApiError("Cancellation request not found", 404);
    throw new ApiError("Only open requests pending review can be rejected.", 409);
  }

  await logDecision({
    request,
    req,
    action: "cancellation_request_rejected",
    customer,
    metadata: {
      subscriptionId: subscription._id.toString(),
      reviewerNote: request.reviewerNote,
    },
  });
  await sendDecisionEmail({ request, customer });

  return res.status(200).json({
    success: true,
    message: "Cancellation request rejected. The subscription remains active.",
    data: request,
  });
});
