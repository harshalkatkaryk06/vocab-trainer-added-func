import Razorpay from "razorpay";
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
import asyncHandler from "../utils/asyncHandler.js";
import logger from "../config/logger.js";
import {
  markTransactionRefundedIfFullyProcessed,
  reserveRefund,
  setRefundFailure,
  setRefundGatewayId,
} from "../services/neonRefundService.js";
import { retryRazorpayRead } from "../services/razorpayReadService.js";

let razorpayClient = null;

const getRazorpay = () => {
  if (!razorpayClient) {
    razorpayClient = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return razorpayClient;
};

const isMongoObjectId = (id) => {
  return /^[0-9a-fA-F]{24}$/.test(id || "");
};
const isUuid = (id) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id || "");

const toTransactionShape = (row) => {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.source_mongo_id || row.id,
    source_mongo_id: row.source_mongo_id,
    neon_id: row.id,
    userId: row.user_id,
    planId: row.plan_id,
    subscriptionId: row.subscription_id,
    razorpayOrderId: row.razorpay_order_id,
    razorpayPaymentId: row.razorpay_payment_id,
    amount: Number(row.amount_minor_units),
    currency: row.currency,
    status: row.status,
    planSnapshot: row.plan_snapshot || {},
    description: row.description || "",
    metadata: row.metadata || {},
    paidAt: row.paid_at,
    welcomeEmailSentAt: row.welcome_email_sent_at,
    subscription_activation_status: row.subscription_activation_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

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
  const pendingRequest = await CancellationRequest.findById(req.params.id);
  if (!pendingRequest) throw new ApiError("Cancellation request not found", 404);
  const isRefundRecovery =
    pendingRequest.status === "approved" && pendingRequest.isOpen;
  if (
    (!isRefundRecovery && pendingRequest.status !== "pending_review") ||
    !pendingRequest.isOpen
  ) {
    throw new ApiError("Only open requests pending review can be approved.", 409);
  }

  const { customer, transaction, subscription, isNeonDb } =
    await getRequestContext(pendingRequest);
  const refundAmount = pendingRequest.refundSnapshot?.refundAmount;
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
  if (!isNeonDb && (transaction.refundId || transaction.refundStatus)) {
    throw new ApiError(
      "A refund has already been initiated or processed for this payment.",
      409
    );
  }
  if (refundAmount > 0 && !transaction.razorpayPaymentId) {
    throw new ApiError("The payment has no Razorpay payment reference.", 409);
  }

  let request = pendingRequest;
  if (!isRefundRecovery) {
    request = await CancellationRequest.findOneAndUpdate(
      {
        _id: req.params.id,
        status: "pending_review",
        isOpen: true,
      },
      {
        $set: {
          status: "approved",
          reviewedBy: req.user.userId,
          reviewedAt: new Date(),
          reviewerNote: req.body.reviewerNote || "",
        },
      },
      { returnDocument: "after", runValidators: true }
    );
    if (!request) {
      const existing = await CancellationRequest.findById(req.params.id)
        .select("status")
        .lean();
      if (!existing) throw new ApiError("Cancellation request not found", 404);
      throw new ApiError("Only open requests pending review can be approved.", 409);
    }
  }

  if (refundAmount > 0) {
    // Write a pending refund record BEFORE calling Razorpay so that, if
    // Razorpay accepts the refund but a subsequent DB write fails, the
    // pending record exists for reconciliation and safe retry without
    // initiating a second refund.
    let reservation = null;
    let recoveredRefund = null;
    let refundLinkStored = false;
    if (isNeonDb) {
      const pendingIdempotencyKey = `admin:${transaction.neon_id}:${request._id}`;
      try {
        reservation = await reserveRefund({
          transactionId: transaction.neon_id,
          idempotencyKey: pendingIdempotencyKey,
          amount: refundAmount,
          currency: transaction.currency || "INR",
          reason: `Cancellation request ${request._id} approved`,
          paymentId: transaction.razorpayPaymentId,
        });
      } catch (error) {
        request.status = "pending_review";
        request.reviewedBy = null;
        request.reviewedAt = null;
        await request.save();
        throw error;
      }
      if (!reservation.created && !reservation.refund.razorpay_refund_id) {
        let gatewayRefunds;
        try {
          gatewayRefunds = await retryRazorpayRead(() =>
            getRazorpay().payments.fetchMultipleRefund(transaction.razorpayPaymentId, {
              count: 100,
            })
          );
        } catch (error) {
          logger.error(`Could not reconcile Razorpay refunds for request ${request._id}: ${error.message}`);
          return res.status(202).json({
            success: true,
            message: "Refund outcome is pending gateway reconciliation; no new refund was created.",
            data: request,
          });
        }
        const matches = (gatewayRefunds.items || []).filter(
          (item) =>
            Number(item.amount) === refundAmount &&
            item.notes?.cancellationRequestId === request._id.toString()
        );
        if (matches.length !== 1) {
          return res.status(202).json({
            success: true,
            message:
              matches.length > 1
                ? "Multiple matching gateway refunds require manual review; no new refund was created."
                : "No matching gateway refund is visible yet; no new refund was created.",
            data: request,
          });
        }
        recoveredRefund = matches[0];
        await setRefundGatewayId(
          pendingIdempotencyKey,
          recoveredRefund.id,
          recoveredRefund.status || "pending"
        );
        refundLinkStored = true;
      }
      if (reservation.refund.razorpay_refund_id) {
        request.razorpayRefundId = reservation.refund.razorpay_refund_id;
      }
      if (recoveredRefund) request.razorpayRefundId = recoveredRefund.id;
    } else {
      transaction.refundStatus = "pending";
      transaction.refundReason = `Cancellation request ${request._id} approved`;
      await transaction.save();
    }

    let refund = recoveredRefund || (request.razorpayRefundId
      ? { id: request.razorpayRefundId, status: reservation?.refund?.status || "pending" }
      : null);
    try {
      if (!refund) {
        refund = await getRazorpay().payments.refund(transaction.razorpayPaymentId, {
          amount: refundAmount,
          speed: "normal",
          receipt: `cancel_${request._id}`,
          notes: {
            cancellationRequestId: request._id.toString(),
            subscriptionId: subscription._id.toString(),
            userId: request.userId.toString(),
          },
        });
      }
      if (!refund?.id) {
        throw new Error("Razorpay did not return a refund reference.");
      }
    } catch (error) {
      const statusCode = error.statusCode || error.status;
      const definitiveRejection =
        Number(statusCode) >= 400 &&
        Number(statusCode) < 500 &&
        ![408, 409].includes(Number(statusCode));
      if (isNeonDb && !definitiveRejection) {
        return res.status(202).json({
          success: true,
          message: "Refund outcome is uncertain and will be reconciled; do not retry this approval.",
          data: request,
        });
      }
      if (isNeonDb) {
        await setRefundFailure(
          `admin:${transaction.neon_id}:${request._id}`,
          `Razorpay refund initiation failed: ${error.message}`
        );
      } else {
        transaction.refundStatus = "failed";
        transaction.refundReason = `Razorpay refund initiation failed: ${error.message}`;
        await transaction.save();
      }
      request.status = "pending_review";
      request.reviewedBy = null;
      request.reviewedAt = null;
      await request.save();
      logger.error(
        `Razorpay refund initiation failed for cancellation request ${request._id}: ${error.message}`
      );
      try {
        await createAlert({
          type: "cancellation_refund_initiation_failed",
          category: "payment",
          severity: "WARNING",
          title: "Cancellation refund initiation failed",
          description: `Refund initiation failed for request ${request._id}; the request remains pending review.`,
          userId: request.userId,
          userEmail: customer.email,
          metadata: {
            requestId: request._id.toString(),
            error: error.message,
          },
          notify: false,
        });
      } catch (alertError) {
        logger.error(
          `Refund initiation failure alert failed: ${alertError.message}`
        );
      }
      throw new ApiError(
        "Refund initiation failed. The request remains pending review.",
        502
      );
    }

    // Razorpay accepted the refund. Record/update the refund with the actual ID.
    request.razorpayRefundId = refund.id;
    request.refundStatus = refund.status || "pending";
    request.refundUpdatedAt = new Date();
    request.isOpen = false;

    if (isNeonDb) {
      // Update the pending record with the actual Razorpay refund ID.
      if (!refundLinkStored) {
        await setRefundGatewayId(
          `admin:${transaction.neon_id}:${request._id}`,
          refund.id,
          request.refundStatus
        );
      }
      if (request.refundStatus === "processed") {
        await markTransactionRefundedIfFullyProcessed(transaction.neon_id);
      }
    } else {
      transaction.refundId = refund.id;
      transaction.refundAmount = refundAmount;
      transaction.refundStatus = "pending";
      transaction.refundReason = `Cancellation request ${request._id} approved`;
    }
    // Approval ends access immediately, regardless of whether Razorpay has
    // finished processing the refund. The refund status remains tracked separately.
    subscription.status = "cancelled";
    subscription.cancelledAt = new Date();
    subscription.cancellationReason = `Cancellation request approved: ${request.reason}`;

    await request.save();
    if (!isNeonDb) {
      await transaction.save();
    }
    await subscription.save();
  } else {
    request.status = "completed";
    request.isOpen = false;

    if (!isNeonDb) {
      transaction.refundAmount = 0;
      transaction.refundReason = `Cancellation request ${request._id} approved with no refund`;
    }
    subscription.status = "cancelled";
    subscription.cancelledAt = new Date();
    subscription.cancellationReason = `Cancellation request approved: ${request.reason}`;

    await request.save();
    if (!isNeonDb) {
      await transaction.save();
    }
    await subscription.save();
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
