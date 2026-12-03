import crypto from "crypto";
import Razorpay from "razorpay";
import { query } from "../db/neon.js";
import Subscription from "../models/Subscription.js";
import CancellationRequest from "../models/CancellationRequest.js";
import Plan from "../models/Plan.js";
import User from "../models/User.js";
import {
  activatePurchasedSubscription,
  findActivePurchasedSubscription,
} from "../services/subscriptionService.js";
import { calculateRefund } from "../services/refundService.js";
import { logAudit, logSecurityEvent } from "../utils/auditLog.js";
import { createAlert } from "../services/alertService.js";
import {
  transitionPaymentToFailed,
  transitionPaymentToPaid,
  recordSubscriptionActivation,
} from "../services/paymentTransitionService.js";
import {
  sendSubscriptionWelcomeEmail,
  sendSubscriptionCancellationEmail,
} from "../services/subscriptionEmailService.js";
import { ApiError } from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import logger from "../config/logger.js";
import { toMinorUnits } from "../utils/money.js";
import {
  matchesCapturedPayment,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from "../utils/razorpayVerification.js";
import { retryRazorpayRead } from "../services/razorpayReadService.js";
import { claimWebhookEvent } from "../services/webhookEventService.js";
import {
  reserveRefund,
  markTransactionRefundedIfFullyProcessed,
  setRefundFailure,
  setRefundGatewayId,
} from "../services/neonRefundService.js";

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

const reqMeta = (req) => ({
  ip: req.ip,
  userAgent: req.get("User-Agent") || undefined,
});

/**
 * Fetch a transaction from NeonDB by Razorpay order ID.
 * Returns null if not found.
 */
const getTransactionByOrderId = async (razorpayOrderId, userId) => {
  const userFilter = userId ? "AND user_id = $2" : "";
  const result = await query(
    `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
            amount_minor_units, currency, status, razorpay_order_id,
            razorpay_payment_id, paid_at, welcome_email_sent_at,
            subscription_activation_status, plan_snapshot, description,
            metadata, created_at, updated_at
     FROM transactions
     WHERE razorpay_order_id = $1 ${userFilter}`,
    userId ? [razorpayOrderId, userId.toString()] : [razorpayOrderId]
  );
  if (result.rows.length === 0) return null;
  return result.rows[0];
};

/**
 * Fetch a transaction from NeonDB by Razorpay payment ID.
 * Returns null if not found.
 */
const getTransactionByPaymentId = async (razorpayPaymentId) => {
  if (!razorpayPaymentId) return null;
  const result = await query(
    `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
            amount_minor_units, currency, status, razorpay_order_id,
            razorpay_payment_id, paid_at, welcome_email_sent_at,
            subscription_activation_status, plan_snapshot, description,
            metadata, created_at, updated_at
     FROM transactions
     WHERE razorpay_payment_id = $1`,
    [razorpayPaymentId]
  );
  if (result.rows.length === 0) return null;
  return result.rows[0];
};

/**
 * Convert a NeonDB transaction row into the legacy Mongoose document shape
 * used by the rest of the application and API responses.
 */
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

/**
 * Fetch refunds for a given transaction from NeonDB.
 */
const getRefundsForTransaction = async (transactionNeonId) => {
  const result = await query(
    `SELECT id, razorpay_refund_id, idempotency_key, amount_minor_units,
            currency, status, reason, razorpay_payment_id,
            metadata, created_at, updated_at
     FROM refunds
     WHERE transaction_id = $1
     ORDER BY created_at DESC`,
    [transactionNeonId]
  );
  return result.rows;
};

const activatePaidSubscription = async ({ transaction, transactionId, paymentId }) => {
  try {
    const plan = await Plan.findById(transaction.planId);
    if (!plan) throw new ApiError("Plan not found for verified payment", 409);
    const subscription = await activatePurchasedSubscription({
      userId: transaction.userId,
      plan,
      paymentId,
    });
    await recordSubscriptionActivation(
      transactionId,
      "activated",
      subscription._id.toString()
    );
    return { plan, subscription };
  } catch (error) {
    try {
      await recordSubscriptionActivation(transactionId, "failed");
    } catch (statusError) {
      logger.error(
        `Could not record failed subscription activation for transaction ${transactionId}: ${statusError.message}`
      );
    }
    throw error;
  }
};

/**
 * POST /api/v1/payments/order
 * Create a Razorpay order for a plan. Amount computed entirely on backend.
 * Transaction record written to NeonDB.
 */
export const createOrder = asyncHandler(async (req, res) => {
  const { planId } = req.body;

  if (!planId) {
    throw new ApiError("Plan ID is required", 400);
  }

  const plan = await Plan.findById(planId);
  if (!plan || !plan.isActive || !plan.isPublic) {
    throw new ApiError("Invalid or inactive plan", 404);
  }

  if (plan.name === "free") {
    throw new ApiError("Free plan does not require payment", 400);
  }

  let amount;
  try {
    amount = Number.isSafeInteger(plan.priceMinorUnits)
      ? plan.priceMinorUnits
      : toMinorUnits(plan.price);
  } catch {
    throw new ApiError("Plan price is invalid; update it to a two-decimal amount", 409);
  }
  if (amount <= 0) throw new ApiError("Paid plan amount must be greater than zero", 409);

  let order;
  try {
    order = await getRazorpay().orders.create({
      amount,
      currency: plan.currency || "INR",
      receipt: `vocab_${req.user.userId}_${Date.now()}`,
      notes: {
        userId: req.user.userId.toString(),
        planId: plan._id.toString(),
      },
    });
  } catch (error) {
    const gatewayStatus = error?.statusCode;
    logger.error(
      `Razorpay order creation failed (status ${gatewayStatus || "unknown"}): ${
        error?.error?.description || error?.message || "Unknown gateway error"
      }`
    );

    if (gatewayStatus === 401) {
      throw new ApiError(
        "Razorpay rejected the server credentials. Check that the backend is using a matching Razorpay test-mode key ID and secret.",
        502
      );
    }

    throw new ApiError("Unable to create a Razorpay order. Please try again.", 502);
  }

  // Write transaction to NeonDB (payment record lives here now)
  await query(
    `INSERT INTO transactions (
      source_mongo_id, user_id, plan_id, subscription_id,
      amount_minor_units, currency, status, razorpay_order_id,
      razorpay_payment_id, paid_at, welcome_email_sent_at,
      subscription_activation_status, plan_snapshot, description, metadata,
      created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      null, // source_mongo_id - no MongoDB record for this transaction
      req.user.userId.toString(),
      plan._id.toString(),
      null, // subscription_id - set at activation
      amount,
      plan.currency || "INR",
      "created",
      order.id,
      null, // razorpay_payment_id - set at verification
      null, // paid_at
      null, // welcome_email_sent_at
      "pending", // subscription_activation_status
      JSON.stringify({
        name: plan.name,
        displayName: plan.displayName,
        aiCalls: plan.aiCalls,
        durationDays: plan.durationDays,
        price: plan.price,
        currency: plan.currency,
      }),
      `Subscription to ${plan.displayName}`,
      JSON.stringify({}),
      new Date(),
      new Date(),
    ]
  );

  logger.info(`Razorpay order created: ${order.id} for user ${req.user.userId}`);

  return res.status(200).json({
    success: true,
    data: {
      orderId: order.id,
      amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      plan: {
        id: plan._id,
        displayName: plan.displayName,
        price: plan.price,
        durationDays: plan.durationDays,
      },
    },
  });
});

/**
 * POST /api/v1/payments/verify
 * Verify Razorpay payment signature and activate subscription.
 *
 * Security:
 * - Constant-time signature comparison (timingSafeEqual)
 * - Fetches payment from Razorpay SDK to verify amount/currency/status
 * - Verifies transaction belongs to authenticated user
 * - Never trusts frontend-declared payment success
 */
export const verifyPayment = asyncHandler(async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
    req.body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new ApiError("Missing payment verification fields", 400);
  }

  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret || secret.includes("your_") || secret.includes("_here")) {
    throw new ApiError("Payment verification is not configured", 500);
  }

  const transactionRow = await getTransactionByOrderId(
    razorpay_order_id,
    req.user.userId
  );
  if (!transactionRow) {
    throw new ApiError("Transaction not found", 404);
  }

  const transaction = toTransactionShape(transactionRow);

  // User ownership: order must belong to the authenticated user
  if (transaction.userId !== req.user.userId.toString()) {
    throw new ApiError("Transaction does not belong to the authenticated user", 403);
  }

  // Idempotency: already processed — only return success if the submitted
  // payment ID matches the transaction's stored payment ID.
  if (transaction.status === "paid") {
    if (
      !transaction.razorpayPaymentId ||
      transaction.razorpayPaymentId !== razorpay_payment_id
    ) {
      await logSecurityEvent({
        type: "payment_verification_failure",
        severity: "WARNING",
        userId: transaction.userId,
        metadata: {
          orderId: razorpay_order_id,
          paymentId: razorpay_payment_id,
          storedPaymentId: transaction.razorpayPaymentId,
          reason: "payment_id_mismatch_on_duplicate_verify",
        },
        ...reqMeta(req),
      });
      throw new ApiError("Payment ID does not match the verified transaction", 409);
    }
    if (transaction.subscription_activation_status === "activated") {
      return res.status(200).json({
        success: true,
        message: "Payment already processed",
        data: transaction,
      });
    }
  }

  // Constant-time signature verification
  if (!verifyPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, secret)) {
    await logSecurityEvent({
      type: "payment_verification_failure",
      severity: "WARNING",
      userId: transaction.userId,
      metadata: {
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        reason: "signature_mismatch",
      },
      ...reqMeta(req),
    });

    throw new ApiError("Payment verification failed", 400);
  }

  // Fetch payment details from Razorpay SDK to verify amount/currency/status
  let razorpayPayment;
  try {
    razorpayPayment = await retryRazorpayRead(() =>
      getRazorpay().payments.fetch(razorpay_payment_id)
    );
  } catch (fetchError) {
    logger.error(
      `Razorpay payment fetch failed for ${razorpay_payment_id}: ${fetchError.message}`
    );
    // Do not mark failed if gateway is temporarily unreachable
    throw new ApiError("Unable to verify payment with gateway. Please try again.", 502);
  }

  if (!razorpayPayment) {
    throw new ApiError("Payment not found at gateway", 404);
  }

  // Verify payment matches the local transaction
  const gatewayOrderId = razorpayPayment.order_id;
  const gatewayPaymentId = razorpayPayment.id;
  // Razorpay reports amount in minor units (paise for INR); NeonDB stores
  // amount_minor_units in the same minor units — compare directly, no conversion.
  const gatewayAmount = razorpayPayment.amount; // in minor units (paise)
  const gatewayCurrency = razorpayPayment.currency;
  const gatewayStatus = razorpayPayment.status;

  if (gatewayOrderId !== razorpay_order_id) {
    throw new ApiError("Payment order ID mismatch", 400);
  }

  if (gatewayPaymentId !== razorpay_payment_id) {
    throw new ApiError("Payment ID mismatch", 400);
  }

  if (gatewayAmount !== transaction.amount) {
    throw new ApiError("Payment amount mismatch", 400);
  }

  if (gatewayCurrency !== transaction.currency) {
    throw new ApiError("Payment currency mismatch", 400);
  }

  if (gatewayStatus !== "captured") {
    throw new ApiError("Payment not captured at gateway", 400);
  }

  await transitionPaymentToPaid(transactionRow.id, razorpay_payment_id);
  const { plan, subscription } = await activatePaidSubscription({
    transaction,
    transactionId: transactionRow.id,
    paymentId: razorpay_payment_id,
  });

  // Claim the welcome email atomically in NeonDB
  const claimed = await query(
    `UPDATE transactions
     SET welcome_email_sent_at = $1,
         updated_at = $2
     WHERE id = $3 AND welcome_email_sent_at IS NULL
     RETURNING id`,
    [new Date(), new Date(), transactionRow.id]
  );

  if (claimed.rows.length > 0) {
    try {
      const user = await User.findById(transaction.userId);
      await sendSubscriptionWelcomeEmail({
        user,
        plan,
        transaction,
        subscription,
      });
      logger.info(
        `Welcome email sent for subscription ${subscription._id} to user ${user.email}`
      );
    } catch (error) {
      // Reset claim so a retry is possible
      await query(
        `UPDATE transactions
         SET welcome_email_sent_at = NULL,
             updated_at = $1
         WHERE id = $2`,
        [new Date(), transactionRow.id]
      );
      logger.error(
        `Welcome email failed for subscription ${subscription._id}: ${error.message}`
      );
      await logSecurityEvent({
        type: "welcome_email_failed",
        severity: "WARNING",
        category: "payment",
        title: "Welcome email failed",
        description: `Welcome email failed for subscription ${subscription._id}: ${error.message}`,
        userId: transaction.userId,
        userEmail: (await User.findById(transaction.userId)).email,
        metadata: {
          orderId: razorpay_order_id,
          paymentId: razorpay_payment_id,
          subscriptionId: subscription._id,
        },
        ...reqMeta(req),
        notify: false,
      });
    }
  }

  await logAudit({
    actorId: transaction.userId,
    actorEmail: (await User.findById(transaction.userId)).email,
    actorRole: (await User.findById(transaction.userId)).role,
    action: "payment_activated_subscription",
    targetType: "Subscription",
    targetId: subscription._id,
    targetEmail: (await User.findById(transaction.userId)).email,
    metadata: {
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      planId: plan._id,
      amount: transaction.amount,
      type: "purchase",
    },
    ...reqMeta(req),
  });

  logger.info(
    `Payment verified and subscription activated: ${razorpay_payment_id} for user ${transaction.userId}`
  );

  const updatedTransaction = toTransactionShape(
    await getTransactionByOrderId(razorpay_order_id, req.user.userId)
  );

  return res.status(200).json({
    success: true,
    message: "Payment verified and subscription activated",
    data: {
      transaction: updatedTransaction,
      subscription,
      plan,
    },
  });
});

/**
 * POST /api/v1/subscriptions/cancel
 * Cancel a paid subscription and refund via Razorpay.
 * Transaction record lives in NeonDB; subscription and cancellation request in MongoDB.
 */
export const cancelSubscription = asyncHandler(async (req, res) => {
  const { reason, expectedRefundAmount, acceptedTerms } = req.body;
  const userId = req.user.userId;

  if (acceptedTerms !== true) {
    throw new ApiError("You must accept the terms to cancel", 400);
  }

  const subscription = await findActivePurchasedSubscription(userId);
  if (!subscription) {
    throw new ApiError("No active paid subscription found", 404);
  }

  // Look up the transaction through subscriptionId in NeonDB
  const transactionRow = await query(
    `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
            amount_minor_units, currency, status, razorpay_order_id,
            razorpay_payment_id, paid_at, welcome_email_sent_at,
            subscription_activation_status, plan_snapshot, description,
            metadata, created_at, updated_at
     FROM transactions
     WHERE subscription_id = $1 AND status = 'paid'`,
    [subscription._id.toString()]
  );

  if (transactionRow.rows.length === 0) {
    throw new ApiError("No paid transaction found for this subscription", 404);
  }

  const transaction = toTransactionShape(transactionRow.rows[0]);

  // Verify ownership
  if (transaction.userId !== userId.toString()) {
    throw new ApiError("Transaction does not belong to the authenticated user", 403);
  }

  // Check for existing refund in NeonDB refunds table
  const existingRefunds = await getRefundsForTransaction(transaction.neon_id);
  if (existingRefunds.length > 0) {
    throw new ApiError("This subscription has already been refunded", 409);
  }

  // Recompute the refund on the server (never trust client amount)
  const now = new Date();
  const refundCalc = calculateRefund({ transaction, subscription, now });
  const expectedAmount = refundCalc.refundAmount;

  if (
    expectedRefundAmount !== undefined &&
    expectedRefundAmount !== expectedAmount
  ) {
    return res.status(409).json({
      success: false,
      error: "Refund amount has changed. Please review and confirm again.",
      data: refundCalc,
    });
  }

  // Create the CancellationRequest in MongoDB
  const cancellationRequest = await CancellationRequest.create({
    userId,
    subscriptionId: subscription._id,
    transactionId: transaction.source_mongo_id || transaction.neon_id,
    status: "pending_review",
    reason: reason || null,
    refundSnapshot: {
      amountPaid: refundCalc.amountPaid,
      refundAmount: refundCalc.refundAmount,
      usedDays: refundCalc.usedDays,
      unusedDays: refundCalc.unusedDays,
      totalDays: refundCalc.totalDays,
      isFullRefundWindow: refundCalc.isFullRefundWindow,
      breakdownText: refundCalc.breakdownText,
      currency: refundCalc.currency,
    },
    consent: {
      acceptedTerms: true,
      acceptedAt: new Date(),
      policyVersion: "2026-11-v1",
      ip: req.ip || "",
      userAgent: req.get("User-Agent") || "",
    },
  });

  // Atomically claim the subscription: active -> cancelled
  const claimedSubscription = await Subscription.findOneAndUpdate(
    {
      _id: subscription._id,
      userId,
      status: "active",
    },
    {
      $set: {
        status: "cancelled",
        cancelledAt: new Date(),
        cancellationReason: reason || "",
      },
    },
    { returnDocument: "after" }
  );

  if (!claimedSubscription) {
    return res.status(409).json({
      success: false,
      message: "Already cancelled",
    });
  }

  const refundAmount = refundCalc.refundAmount;
  let refundResult = null;

  if (refundAmount > 0) {
    try {
      const idempotencyKey = `user:${transaction.neon_id}:${cancellationRequest._id}`;
      let refund;
      if (transaction.neon_id) {
        const reservation = await reserveRefund({
          transactionId: transaction.neon_id,
          idempotencyKey,
          amount: refundAmount,
          currency: transaction.currency || "INR",
          reason: reason || "",
          paymentId: transaction.razorpayPaymentId,
        });
        if (!reservation.created && !reservation.refund.razorpay_refund_id) {
          await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
            status: "approved",
            isOpen: false,
            refundStatus: "pending",
            refundUpdatedAt: new Date(),
          });
          return res.status(202).json({
            success: true,
            message: "Refund outcome is being reconciled; do not submit another refund request.",
            data: { transactionId: transaction.neon_id, refundStatus: "pending" },
          });
        }
        if (reservation.refund.razorpay_refund_id) {
          refund = { id: reservation.refund.razorpay_refund_id };
        }
      }

      if (!refund) {
        refund = await getRazorpay().payments.refund(
          transaction.razorpayPaymentId,
          {
            amount: refundAmount,
            speed: "normal",
            receipt: `cancel_${cancellationRequest._id}`,
            notes: {
              cancellationRequestId: cancellationRequest._id.toString(),
              subscriptionId: subscription._id.toString(),
              userId: transaction.userId.toString(),
            },
          }
        );
      }
      if (!refund?.id) throw new Error("Razorpay did not return a refund reference.");

      if (transaction.neon_id) {
        await setRefundGatewayId(idempotencyKey, refund.id);
      }

      refundResult = {
        refundId: refund.id,
        amountPaise: refundAmount,
        currency: transaction.currency || "INR",
        status: "pending",
      };

      await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
        status: "approved",
        isOpen: false,
        razorpayRefundId: refund.id,
        refundStatus: "pending",
        refundUpdatedAt: new Date(),
      });

      logger.info(
        `Razorpay refund created: ${refund.id} for subscription ${subscription._id}, amount ${refundAmount} paise`
      );
    } catch (razorpayError) {
      if (transaction.neon_id) {
        const statusCode = razorpayError.statusCode || razorpayError.status;
        const definitiveRejection =
          Number(statusCode) >= 400 &&
          Number(statusCode) < 500 &&
          ![408, 409].includes(Number(statusCode));
        if (definitiveRejection) {
          await setRefundFailure(
            `user:${transaction.neon_id}:${cancellationRequest._id}`,
            razorpayError.message
          );
        } else {
          await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
            status: "approved",
            isOpen: false,
            refundStatus: "pending",
            refundUpdatedAt: new Date(),
          });
          return res.status(202).json({
            success: true,
            message: "Refund outcome is uncertain and will be reconciled; do not retry the request.",
            data: { transactionId: transaction.neon_id, refundStatus: "pending" },
          });
        }
      }
      // Roll back subscription
      await Subscription.findOneAndUpdate(
        { _id: subscription._id, status: "cancelled" },
        {
          $set: {
            status: "active",
            cancelledAt: null,
            cancellationReason: null,
          },
        }
      );

      await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
        status: "pending_review",
        isOpen: true,
        refundStatus: "failed",
        refundUpdatedAt: new Date(),
      });

      logger.error(
        `Razorpay refund failed for subscription ${subscription._id}: ${razorpayError.message}. Rolled back.`
      );

      return res.status(500).json({
        success: false,
        message: "Refund failed. Your plan is still active. Please try again later.",
      });
    }
  } else {
    refundResult = {
      refundId: null,
      amountPaise: 0,
      currency: transaction.currency || "INR",
      status: "completed_no_refund",
    };

    await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
      status: "completed",
      isOpen: false,
      refundStatus: null,
    });

    logger.info(
      `Subscription cancelled with no refund (amount 0): ${subscription._id} for user ${userId}`
    );
  }

  // Audit log (fire-and-safe)
  try {
    const user = await User.findById(transaction.userId);
    await logAudit({
      actorId: transaction.userId,
      actorEmail: user ? user.email : "",
      actorRole: user ? user.role : "",
      action: "subscription_cancelled_by_user",
      targetType: "Subscription",
      targetId: subscription._id,
      targetEmail: user ? user.email : "",
      metadata: {
        orderId: transaction.razorpayOrderId,
        paymentId: transaction.razorpayPaymentId,
        refundId: refundResult.refundId,
        refundAmount,
        planId: transaction.planId,
        type: "purchase",
      },
      ...reqMeta(req),
    });
  } catch (auditError) {
    logger.error(`Audit log failed for subscription cancellation: ${auditError.message}`);
  }

  // Admin alert (fire-and-safe)
  try {
    const user = await User.findById(transaction.userId);
    const planDisplayName =
      transaction.planSnapshot && transaction.planSnapshot.displayName
        ? transaction.planSnapshot.displayName
        : "Unknown Plan";
    await createAlert({
      type: "subscription_cancelled",
      category: "payment",
      severity: refundAmount > 0 ? "WARNING" : "INFO",
      title: "Subscription cancelled",
      description:
        refundAmount > 0
          ? `Subscription cancelled and refund of ${refundAmount} ${transaction.currency} initiated for ${planDisplayName}`
          : `Subscription cancelled with no refund due for ${planDisplayName}`,
      userId: transaction.userId,
      userEmail: user ? user.email : "",
      ip: req.ip,
      userAgent: req.get("User-Agent") || undefined,
      metadata: {
        orderId: transaction.razorpayOrderId,
        paymentId: transaction.razorpayPaymentId,
        refundId: refundResult.refundId,
        refundAmount,
        refundStatus: refundResult.status,
        reason,
        planDisplayName,
      },
      notify: true,
    });
  } catch (alertError) {
    logger.error(`Admin alert failed for subscription cancellation: ${alertError.message}`);
  }

  // Customer cancellation email (fire-and-safe)
  try {
    const user = await User.findById(transaction.userId);
    if (user) {
      const planDisplayName =
        transaction.planSnapshot && transaction.planSnapshot.displayName
          ? transaction.planSnapshot.displayName
          : "Unknown Plan";
      const plan = { displayName: planDisplayName };
      await sendSubscriptionCancellationEmail({
        user,
        plan,
        transaction,
        subscription: claimedSubscription,
        refundAmount,
        refundId: refundResult.refundId,
        refundStatus: refundResult.status,
      });
      logger.info(
        `Cancellation email sent for subscription ${subscription._id} to user ${user.email}`
      );
    }
  } catch (emailError) {
    logger.error(
      `Cancellation email failed for subscription ${subscription._id}: ${emailError.message}`
    );
  }

  return res.status(200).json({
    success: true,
    message:
      refundAmount > 0
        ? "Subscription cancelled and refund initiated"
        : "Subscription cancelled with no refund due",
    data: {
      subscription: claimedSubscription,
      accessEndedAt: claimedSubscription.cancelledAt,
      refund: refundResult,
    },
  });
});

/**
 * POST /api/v1/payments/webhook
 * Razorpay webhook handler.
 *
 * Security:
 * - Request body is raw bytes (express.raw mounted before JSON parsing in app.js)
 * - Signature verified against raw bytes using timingSafeEqual
 * - Webhook rejected if RAZORPAY_WEBHOOK_SECRET is missing
 * - Webhook events deduplicated via NeonDB webhook_events table
 */
export const razorpayWebhook = asyncHandler(async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  // Reject webhook if secret is missing
  if (!secret || secret.includes("your_") || secret.includes("_here")) {
    await logSecurityEvent({
      type: "webhook_verification_failure",
      severity: "CRITICAL",
      metadata: {
        reason: "webhook_secret_missing",
        path: req.originalUrl,
      },
      ...reqMeta(req),
    });
    throw new ApiError("Webhook verification is not configured", 401);
  }

  // Verify signature against raw body bytes
  const signature = req.headers["x-razorpay-signature"];
  if (!verifyWebhookSignature(req.body, signature, secret)) {
    await logSecurityEvent({
      type: "webhook_verification_failure",
      severity: "CRITICAL",
      metadata: {
        reason: "invalid_webhook_signature",
        path: req.originalUrl,
      },
      ...reqMeta(req),
    });
    throw new ApiError("Invalid webhook signature", 401);
  }

  // Parse the raw body as JSON for event data
  let payload;
  try {
    payload = JSON.parse(req.body.toString());
  } catch (parseError) {
    logger.error(`Webhook payload parse failed: ${parseError.message}`);
    return res.status(200).json({ success: true, received: true });
  }

  const { event, payload: eventPayload } = payload;
  const paymentEntity = eventPayload?.payment?.entity;
  const orderEntity = eventPayload?.order?.entity;

  logger.info(`Razorpay webhook: ${event}`);

  // Webhook deduplication: claim the event atomically. Only one worker can
  // process an event at a time.
  //
  // 1. Try to INSERT as 'processing'. If the event_id is unique, we win.
  // 2. If the event already exists, atomically reclaim failed work or work
  //    whose processing lease expired (allows safe recovery after a crash).
  // 3. If neither INSERT nor reclaim returns a row, another worker holds the
  //    claim ('processing') or it is already 'processed' — bail out.
  const suppliedEventId = req.get("x-razorpay-event-id");
  const eventId = suppliedEventId && suppliedEventId.length <= 100
    ? suppliedEventId
    : crypto.createHash("sha256").update(req.body).digest("hex");
  const claim = await claimWebhookEvent({ eventId, eventType: event, payload });
  if (!claim.claimed) {
    // Event is either 'processing' (another worker) or 'processed' (done).
    const existing = await query(
      `SELECT processing_status FROM webhook_events WHERE event_id = $1`,
      [eventId]
    );
    if (existing.rows.length > 0 && existing.rows[0].processing_status === "processed") {
      return res.status(200).json({ success: true, received: true });
    }
    // Another worker is actively processing — bail out, do not process concurrently.
    return res.status(200).json({ success: true, received: true });
  }

  try {
    if (event === "payment.captured" || event === "order.paid") {
      const orderId = orderEntity?.id || paymentEntity?.order_id;
      const paymentId = paymentEntity?.id;

      if (!orderId) {
        await query(
          `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
          [eventId]
        );
        return res.status(200).json({ success: true, received: true });
      }

      const transactionRow = await getTransactionByOrderId(orderId);
      if (!transactionRow) {
        await query(
          `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
          [eventId]
        );
        return res.status(200).json({ success: true, received: true });
      }

      const transaction = toTransactionShape(transactionRow);

      if (
        transaction.status === "paid" &&
        transaction.razorpayPaymentId !== paymentId
      ) {
        await logSecurityEvent({
          type: "payment_verification_failure",
          severity: "CRITICAL",
          userId: transaction.userId,
          metadata: { orderId, paymentId, reason: "duplicate_capture_payment_id_mismatch" },
          ...reqMeta(req),
        });
        await query(
          `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
          [eventId]
        );
        return res.status(200).json({ success: true, received: true });
      }

      if (
        transaction.status === "paid" &&
        transaction.subscription_activation_status === "activated"
      ) {
        await query(
          `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
          [eventId]
        );
        return res.status(200).json({ success: true, received: true });
      }

      // Verify payment via Razorpay SDK before marking paid
      if (paymentId) {
        let razorpayPayment;
        try {
        razorpayPayment = await retryRazorpayRead(() =>
          getRazorpay().payments.fetch(paymentId)
        );
        } catch (fetchError) {
          logger.error(
            `Webhook: Razorpay payment fetch failed for ${paymentId}: ${fetchError.message}`
          );
          await query(
            `UPDATE webhook_events SET processing_status = 'failed', last_error = $1, updated_at = NOW(), processing_started_at = NULL WHERE event_id = $2`,
            [fetchError.message, eventId]
          );
          return res.status(503).json({ success: false, received: false });
        }

        if (
          razorpayPayment &&
          razorpayPayment.id === paymentId &&
          razorpayPayment.order_id === orderId &&
          razorpayPayment.status === "captured" &&
          razorpayPayment.amount === transaction.amount &&
          razorpayPayment.currency === transaction.currency
        ) {
          await transitionPaymentToPaid(transactionRow.id, paymentId);
          const { plan, subscription } = await activatePaidSubscription({
            transaction,
            transactionId: transactionRow.id,
            paymentId,
          });
          if (plan) {
            const user = await User.findById(transaction.userId);

            // Welcome email claiming
            const claimed = await query(
              `UPDATE transactions
               SET welcome_email_sent_at = $1,
                   updated_at = $2
               WHERE id = $3 AND welcome_email_sent_at IS NULL
               RETURNING id`,
              [new Date(), new Date(), transactionRow.id]
            );

            if (claimed.rows.length > 0 && user) {
              try {
                await sendSubscriptionWelcomeEmail({
                  user,
                  plan,
                  transaction,
                  subscription,
                });
                logger.info(
                  `Welcome email sent via webhook for subscription ${subscription._id} to user ${user.email}`
                );
              } catch (emailError) {
                await query(
                  `UPDATE transactions
                   SET welcome_email_sent_at = NULL,
                       updated_at = $1
                   WHERE id = $2`,
                  [new Date(), transactionRow.id]
                );
                logger.error(
                  `Welcome email failed via webhook for subscription ${subscription._id}: ${emailError.message}`
                );
              }
            }

            await logAudit({
              actorId: transaction.userId,
              actorEmail: user ? user.email : "",
              actorRole: user ? user.role : "",
              action: "webhook_subscription_activated",
              targetType: "Subscription",
              targetId: subscription._id,
              targetEmail: user ? user.email : "",
              metadata: {
                event,
                orderId,
                paymentId,
                planId: plan._id,
                amount: transaction.amount,
                type: "purchase",
              },
              ...reqMeta(req),
            });
          }
        } else {
          logger.error(
            `Webhook: Payment verification failed for ${paymentId} - order/amount/currency/status mismatch`
          );
          await query(
            `UPDATE webhook_events SET processing_status = 'failed', last_error = $1, updated_at = NOW(), processing_started_at = NULL WHERE event_id = $2`,
            ["payment_verification_failed", eventId]
          );
          return res.status(503).json({ success: false, received: false });
        }
      }
    } else if (event === "payment.failed") {
      const orderId = orderEntity?.id || paymentEntity?.order_id;
      const transactionRow = await getTransactionByOrderId(orderId);

      if (transactionRow) {
        const transition = await transitionPaymentToFailed(transactionRow.id);
        if (transition?.changed) {
          await logSecurityEvent({
            type: "payment_failure",
            severity: "WARNING",
            userId: transactionRow.user_id,
            metadata: { event, orderId, paymentId: paymentEntity?.id },
            ...reqMeta(req),
          });
        }
      }
    } else if (event.startsWith("dispute.") || event.startsWith("payment.dispute.")) {
      const dispute = eventPayload?.dispute?.entity;
      const disputePaymentId = dispute?.payment_id || paymentEntity?.id;
      const disputedTransaction = disputePaymentId
        ? await getTransactionByPaymentId(disputePaymentId)
        : null;
      await query(
        `INSERT INTO payment_audit_log (
          event_id, event_type, transaction_id, user_id, previous_state,
          new_state, metadata, created_at
        ) VALUES ($1, $2, $3, $4, NULL, $5, $6, NOW())
        ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING`,
        [
          eventId,
          event,
          disputedTransaction?.id || null,
          disputedTransaction?.user_id || null,
          JSON.stringify({ status: dispute?.status || event.split(".").at(-1) }),
          JSON.stringify({
            disputeId: dispute?.id || null,
            paymentId: disputePaymentId || null,
            amount: dispute?.amount ?? null,
            reason: dispute?.reason || null,
          }),
        ]
      );
    } else if (event === "refund.processed" || event === "refund.failed") {
      const refundEntity = eventPayload?.refund?.entity;
      if (!refundEntity) {
        await query(
          `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
          [eventId]
        );
        return res.status(200).json({ success: true, received: true });
      }

      const refundId = refundEntity.id;
      const paymentId = refundEntity.payment_id;
      const refundStatus = event === "refund.processed" ? "processed" : "failed";
      const refundAmount = refundEntity.amount;

      let transactionRow = refundId
        ? await query(
            `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
                    amount_minor_units, currency, status, razorpay_order_id,
                    razorpay_payment_id, paid_at, welcome_email_sent_at,
                    subscription_activation_status, plan_snapshot, description,
                    metadata, created_at, updated_at
             FROM transactions
             WHERE id IN (
               SELECT transaction_id FROM refunds WHERE razorpay_refund_id = $1
             )`,
            [refundId]
          )
        : null;

      if (!transactionRow || transactionRow.rows.length === 0) {
        if (paymentId) {
          const byPayment = await getTransactionByPaymentId(paymentId);
          if (byPayment) {
            transactionRow = { rows: [byPayment] };
          }
        }
      }

      if (!transactionRow || transactionRow.rows.length === 0) {
        await query(
          `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
          [eventId]
        );
        return res.status(200).json({ success: true, received: true });
      }

      const transaction = toTransactionShape(transactionRow.rows[0]);

      // Process refund idempotently. Track whether this request actually
      // made a change (new insert or status transition) so side effects
      // (audit, security event, alert) are not repeated on duplicate webhooks.
      let refundChanged = false;

      let existingRefund = refundId
        ? await query(
            `SELECT id, status, amount_minor_units FROM refunds WHERE razorpay_refund_id = $1`,
            [refundId]
          )
        : { rows: [] };

      // A refund webhook can arrive after Razorpay accepts the request but
      // before the initiating request stores its refund ID. Attach it to the
      // matching write-ahead reservation instead of counting it twice.
      if (refundId && existingRefund.rows.length === 0) {
        const reservation = await query(
          `SELECT id FROM refunds
           WHERE transaction_id = $1 AND razorpay_payment_id = $2
             AND amount_minor_units = $3 AND status = 'pending'
             AND razorpay_refund_id IS NULL
           ORDER BY created_at LIMIT 1`,
          [transaction.neon_id, paymentId, refundAmount]
        );
        if (reservation.rows.length) {
          const linked = await query(
            `UPDATE refunds SET razorpay_refund_id = $1, status = $2,
               updated_at = NOW()
             WHERE id = $3 AND razorpay_refund_id IS NULL
             RETURNING id, status, amount_minor_units`,
            [refundId, refundStatus, reservation.rows[0].id]
          );
          if (linked.rows.length) {
            existingRefund = linked;
            refundChanged = true;
          }
        }
      }

      if (existingRefund.rows.length > 0) {
        const stored = existingRefund.rows[0];
        // Only update if status actually changed (idempotent).
        if (stored.status !== refundStatus) {
          const updateResult = await query(
            `UPDATE refunds
             SET status = $1,
                 amount_minor_units = COALESCE($2, amount_minor_units),
                 updated_at = $3
             WHERE id = $4 AND status <> 'processed'`,
            [refundStatus, refundAmount ?? null, new Date(), stored.id]
          );
          refundChanged = (updateResult.rowCount ?? 0) > 0;
        }
        if (refundStatus === "failed" && refundChanged) {
          const user = await User.findById(transaction.userId);
          await logSecurityEvent({
            type: "refund_failed",
            severity: "WARNING",
            userId: transaction.userId,
            metadata: {
              event,
              orderId: transaction.razorpayOrderId,
              paymentId,
              refundId,
              refundAmount,
              type: "refund",
            },
            ...reqMeta(req),
          });
          await createAlert({
            type: "cancellation_refund_failed",
            category: "payment",
            severity: "WARNING",
            title: "Subscription refund failed",
            description: `Refund ${refundId || ""} for transaction ${transaction.id} failed.`,
            userId: transaction.userId,
            ...reqMeta(req),
            metadata: {
              transactionId: transaction.id,
              refundId,
              refundAmount,
            },
            notify: false,
          });
        }
      } else {
        if (refundAmount > 0) {
          const idempotencyKey = refundId
            ? `razorpay:${refundId}`
            : `webhook:${eventId}`;
          const reservation = await reserveRefund({
            transactionId: transaction.neon_id,
            idempotencyKey,
            amount: refundAmount,
            currency: transaction.currency,
            reason: null,
            paymentId,
          });
          if (reservation.created) {
            const finalized = await query(
              `UPDATE refunds SET razorpay_refund_id = $1, status = $2, updated_at = NOW()
               WHERE id = $3 AND status = 'pending'
               RETURNING id`,
              [refundId || null, refundStatus, reservation.refund.id]
            );
            refundChanged = finalized.rows.length > 0;
          }
        }
      }

      // Emit audit and side effects only when this request made a change.
      if (refundChanged) {
        await query(
          `INSERT INTO payment_audit_log (
            event_id, event_type, transaction_id, user_id, new_state, metadata, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
          ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING`,
          [
            eventId,
            `refund.${refundStatus}`,
            transaction.neon_id,
            transaction.userId,
            JSON.stringify({ refundId, status: refundStatus, amount: refundAmount }),
            JSON.stringify({ paymentId, event }),
          ]
        );
        if (refundStatus === "processed") {
          await markTransactionRefundedIfFullyProcessed(transaction.neon_id);
        }
        const user = await User.findById(transaction.userId);
        await logAudit({
          actorId: transaction.userId,
          actorEmail: user ? user.email : "",
          actorRole: user ? user.role : "",
          action:
            refundStatus === "processed"
              ? "webhook_refund_processed"
              : "webhook_refund_failed",
          targetType: "Transaction",
          targetId: transaction.id,
          targetEmail: user ? user.email : "",
          metadata: {
            event,
            orderId: transaction.razorpayOrderId,
            paymentId,
            refundId,
            refundAmount,
            type: "refund",
          },
          ...reqMeta(req),
        });

        if (refundStatus === "failed") {
          await logSecurityEvent({
            type: "refund_failed",
            severity: "WARNING",
            userId: transaction.userId,
            metadata: {
              event,
              orderId: transaction.razorpayOrderId,
              paymentId,
              refundId,
              refundAmount,
              type: "refund",
            },
            ...reqMeta(req),
          });
          await createAlert({
            type: "cancellation_refund_failed",
            category: "payment",
            severity: "WARNING",
            title: "Subscription refund failed",
            description: `Refund ${refundId || ""} for transaction ${transaction.id} failed.`,
            userId: transaction.userId,
            ...reqMeta(req),
            metadata: {
              transactionId: transaction.id,
              refundId,
              refundAmount,
            },
            notify: false,
          });
        }
      }
    }

    await query(
      `UPDATE webhook_events SET processing_status = 'processed', processed_at = NOW(), updated_at = NOW(), processing_started_at = NULL WHERE event_id = $1`,
      [eventId]
    );
  } catch (webhookError) {
    logger.error(`Webhook processing error: ${webhookError.message}`);
    await query(
      `UPDATE webhook_events SET processing_status = 'failed', last_error = $1, updated_at = NOW(), processing_started_at = NULL WHERE event_id = $2`,
      [webhookError.message, eventId]
    );
    if (webhookError.statusCode && webhookError.statusCode < 500) {
      return res.status(200).json({ success: true, received: true });
    }
    return res.status(503).json({ success: false, received: false });
  }

  return res.status(200).json({ success: true, received: true });
});

/**
 * GET /api/v1/payments/history — user's payment history from NeonDB
 */
export const getPaymentHistory = asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
            amount_minor_units, currency, status, razorpay_order_id,
            razorpay_payment_id, paid_at, welcome_email_sent_at,
            subscription_activation_status, plan_snapshot, description,
            metadata, created_at, updated_at
     FROM transactions
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [req.user.userId.toString()]
  );

  const transactions = result.rows.map(toTransactionShape);

  return res.status(200).json({
    success: true,
    count: transactions.length,
    data: transactions,
  });
});

/** GET /api/v1/payments/status/:orderId — authenticated, owner-scoped status. */
export const getPaymentStatus = asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT id, status, subscription_activation_status, paid_at, updated_at
     FROM transactions WHERE razorpay_order_id = $1 AND user_id = $2`,
    [req.params.orderId, req.user.userId.toString()]
  );
  const transaction = result.rows[0];
  if (!transaction) throw new ApiError("Payment order not found", 404);

  return res.status(200).json({
    success: true,
    data: {
      orderId: req.params.orderId,
      status: transaction.status,
      subscriptionActivationStatus: transaction.subscription_activation_status,
      paidAt: transaction.paid_at,
      updatedAt: transaction.updated_at,
    },
  });
});

/**
 * GET /api/v1/admin/payments — all payments (admin/super_admin) from NeonDB
 */
export const getAllPayments = asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT id, source_mongo_id, user_id, plan_id, subscription_id,
            amount_minor_units, currency, status, razorpay_order_id,
            razorpay_payment_id, paid_at, welcome_email_sent_at,
            subscription_activation_status, plan_snapshot, description,
            metadata, created_at, updated_at
     FROM transactions
     ORDER BY created_at DESC`
  );

  const transactions = result.rows.map(toTransactionShape);

  return res.status(200).json({
    success: true,
    count: transactions.length,
    data: transactions,
  });
});

export default {
  createOrder,
  verifyPayment,
  razorpayWebhook,
  getPaymentHistory,
  getPaymentStatus,
  getAllPayments,
};
