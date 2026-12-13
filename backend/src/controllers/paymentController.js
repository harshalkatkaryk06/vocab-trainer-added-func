import Razorpay from "razorpay";
import { query } from "../db/neon.js";
import Subscription from "../models/Subscription.js";
import CancellationRequest from "../models/CancellationRequest.js";
import Plan from "../models/Plan.js";
import User from "../models/User.js";
import {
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
import { parsePagination } from "../utils/pagination.js";
import {
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from "../utils/paymentSignatures.js";
import {
  applyRefundWebhook,
  recordPaymentAndFulfill,
} from "../services/paymentFulfillmentService.js";
import asyncHandler from "../utils/asyncHandler.js";
import logger from "../config/logger.js";
import { toMinorUnits } from "../utils/money.js";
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

const notifySubscriptionActivated = async ({
  transaction,
  subscription,
  plan,
  req,
  action,
}) => {
  const user = await User.findById(transaction.userId);
  if (!user) return;

  const claimedAt = new Date();
  const claim = await query(
    `UPDATE transactions SET welcome_email_sent_at = $2, updated_at = NOW()
     WHERE id = $1 AND welcome_email_sent_at IS NULL RETURNING id`,
    [transaction._id, claimedAt]
  );
  if (claim.rows.length) {
    try {
      await sendSubscriptionWelcomeEmail({ user, plan, transaction, subscription });
    } catch (error) {
      await query(
        `UPDATE transactions SET welcome_email_sent_at = NULL, updated_at = NOW()
         WHERE id = $1 AND welcome_email_sent_at = $2`,
        [transaction._id, claimedAt]
      );
      logger.error(`Welcome email failed for subscription ${subscription._id}: ${error.message}`);
      await logSecurityEvent({
        type: "welcome_email_failed",
        severity: "WARNING",
        category: "payment",
        title: "Welcome email failed",
        description: `Welcome email failed for subscription ${subscription._id}: ${error.message}`,
        userId: transaction.userId,
        userEmail: user.email,
        metadata: {
          orderId: transaction.razorpayOrderId,
          paymentId: transaction.razorpayPaymentId,
          subscriptionId: subscription._id,
        },
        ...reqMeta(req),
        notify: false,
      });
    }
  }

  if (action) {
    await logAudit({
      actorId: transaction.userId,
      actorEmail: user.email,
      actorRole: user.role,
      action,
      targetType: "Subscription",
      targetId: subscription._id,
      targetEmail: user.email,
      metadata: {
        orderId: transaction.razorpayOrderId,
        paymentId: transaction.razorpayPaymentId,
        planId: transaction.planId,
        amount: transaction.amount,
        type: "purchase",
      },
      ...reqMeta(req),
    });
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

  if (
    typeof razorpay_order_id !== "string" ||
    typeof razorpay_payment_id !== "string" ||
    typeof razorpay_signature !== "string"
  ) {
    throw new ApiError("Missing payment verification fields", 400);
  }

  if (
    !verifyCheckoutSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      process.env.RAZORPAY_KEY_SECRET
    )
  ) {
    await logSecurityEvent({
      type: "payment_verification_failure",
      severity: "WARNING",
      metadata: {
        orderId: razorpay_order_id,
        reason: "signature_mismatch",
      },
      ...reqMeta(req),
    });
    throw new ApiError("Payment verification failed", 400);
  }

  const result = await recordPaymentAndFulfill({
    orderId: razorpay_order_id,
    userId: req.user.userId,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
  });
  const { transaction, subscription } = result;
  const plan = transaction.planSnapshot || await Plan.findById(transaction.planId).lean();
  await notifySubscriptionActivated({
    transaction,
    subscription,
    plan,
    req,
    action: result.didFulfill ? "payment_activated_subscription" : null,
  });

  return res.status(200).json({
    success: true,
    message: result.didFulfill
      ? "Payment verified and subscription activated"
      : "Payment already processed",
    data: {
      transactionId: transaction._id,
      subscriptionId: subscription._id,
      status: transaction.status,
      fulfillmentStatus: transaction.fulfillmentStatus,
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
  if (!Buffer.isBuffer(req.body)) {
    throw new ApiError("Webhook body must be raw JSON bytes", 400);
  }
  if (!secret) throw new ApiError("Webhook verification is not configured", 503);

  const signature = req.get("X-Razorpay-Signature");
  if (!verifyWebhookSignature(req.body, signature, secret)) {
    await logSecurityEvent({
      type: "webhook_verification_failure",
      severity: "CRITICAL",
      metadata: {
        reason: signature ? "invalid_webhook_signature" : "missing_webhook_signature",
        path: req.originalUrl,
      },
      ...reqMeta(req),
    });
    throw new ApiError("Invalid webhook signature", signature ? 401 : 400);
  }

  let webhook;
  try {
    webhook = JSON.parse(req.body.toString("utf8"));
  } catch {
    throw new ApiError("Malformed webhook JSON", 400);
  }

  const { event, payload } = webhook;
  const paymentEntity = payload?.payment?.entity;
  const orderEntity = payload?.order?.entity;

  logger.info(`Razorpay webhook: ${event}`);

  if (event === "payment.captured" || event === "order.paid") {
    if (
      orderEntity?.id &&
      paymentEntity?.order_id &&
      orderEntity.id !== paymentEntity.order_id
    ) {
      throw new ApiError("Webhook payment and order references do not match", 400);
    }
    const orderId = orderEntity?.id || paymentEntity?.order_id;
    const paymentId = paymentEntity?.id;
    const amount = paymentEntity?.amount ?? orderEntity?.amount;
    const currency = paymentEntity?.currency ?? orderEntity?.currency;
    if (!orderId || !paymentId || !Number.isSafeInteger(amount) || !currency) {
      throw new ApiError("Webhook is missing payment details", 400);
    }

    const result = await recordPaymentAndFulfill({
      orderId,
      paymentId,
      amount,
      currency,
    });
    const plan = result.transaction.planSnapshot ||
      await Plan.findById(result.transaction.planId).lean();
    await notifySubscriptionActivated({
      ...result,
      plan,
      req,
      action: result.didFulfill ? "webhook_subscription_activated" : null,
    });
  } else if (event === "payment.failed") {
    const orderId = orderEntity?.id || paymentEntity?.order_id;
    if (!orderId) throw new ApiError("Webhook is missing the order ID", 400);
    const result = await query(
      `UPDATE transactions SET status = 'failed', updated_at = NOW()
       WHERE razorpay_order_id = $1 AND status IN ('created', 'failed')
       RETURNING user_id`,
      [orderId]
    );
    if (!result.rows.length) {
      const exists = await query("SELECT id FROM transactions WHERE razorpay_order_id = $1", [orderId]);
      if (!exists.rows.length) {
        throw new ApiError("Transaction not found for webhook", 404);
      }
    } else {
      await logSecurityEvent({
        type: "payment_failure",
        severity: "WARNING",
        userId: result.rows[0].user_id,
        metadata: { event, orderId, paymentId: paymentEntity?.id },
        ...reqMeta(req),
      });
    }
  } else if (event === "refund.processed" || event === "refund.failed") {
    const refundEntity = payload?.refund?.entity;
    if (!refundEntity?.id || !refundEntity.payment_id) {
      throw new ApiError("Webhook is missing refund details", 400);
    }

    const result = await applyRefundWebhook({
      refundId: refundEntity.id,
      paymentId: refundEntity.payment_id,
      amount: refundEntity.amount,
      status: event === "refund.processed" ? "processed" : "failed",
    });
    if (result.stateChanged) {
      const { transaction, cancellationRequest, subscription } = result;
      const user = await User.findById(transaction.userId);
      if (user) {
        try {
          await sendSubscriptionCancellationEmail({
            user,
            plan: { displayName: transaction.planSnapshot?.displayName || "Paid Plan" },
            transaction,
            subscription,
            refundAmount: transaction.refundAmount || 0,
            refundId: transaction.refundId,
            refundStatus: transaction.refundStatus,
          });
        } catch (error) {
          logger.error(`Refund notification failed for ${transaction._id}: ${error.message}`);
        }
        await logAudit({
          actorId: transaction.userId,
          actorEmail: user.email,
          actorRole: user.role,
          action: transaction.refundStatus === "processed"
            ? "webhook_refund_processed"
            : "webhook_refund_failed",
          targetType: cancellationRequest ? "CancellationRequest" : "Transaction",
          targetId: cancellationRequest?._id || transaction._id,
          targetEmail: user.email,
          metadata: {
            event,
            orderId: transaction.razorpayOrderId,
            paymentId: transaction.razorpayPaymentId,
            refundId: transaction.refundId,
            refundAmount: transaction.refundAmount,
          },
          ...reqMeta(req),
        });
      }
    }
  }

  return res.status(200).json({ success: true, received: true });
});

/**
 * GET /api/v1/payments/history — user's payment history from NeonDB
 */
export const getPaymentHistory = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 20);
  const [transactions, count] = await Promise.all([
    query(
      `SELECT id, user_id, plan_id, subscription_id, amount_minor_units, currency,
              status, razorpay_order_id, razorpay_payment_id, paid_at,
              plan_snapshot, description, created_at
       FROM transactions WHERE user_id = $1
       ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [req.user.userId.toString(), limit, skip]
    ),
    query("SELECT COUNT(*)::int AS count FROM transactions WHERE user_id = $1", [req.user.userId.toString()]),
  ]);
  const data = transactions.rows.map((row) => ({
    _id: row.id, userId: row.user_id, planId: row.plan_id,
    subscriptionId: row.subscription_id, amount: Number(row.amount_minor_units),
    currency: row.currency, status: row.status, razorpayOrderId: row.razorpay_order_id,
    razorpayPaymentId: row.razorpay_payment_id, paidAt: row.paid_at,
    planSnapshot: row.plan_snapshot, description: row.description, createdAt: row.created_at,
  }));

  return res.status(200).json({
    success: true,
    count: count.rows[0].count,
    page,
    limit,
    data,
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
  const { page, limit, skip } = parsePagination(req.query, 50);
  const [transactions, count] = await Promise.all([
    query(
      `SELECT id, user_id, plan_id, subscription_id, amount_minor_units, currency,
              status, razorpay_order_id, razorpay_payment_id, paid_at,
              plan_snapshot, description, created_at
       FROM transactions ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
      [limit, skip]
    ),
    query("SELECT COUNT(*)::int AS count FROM transactions"),
  ]);
  const rows = transactions.rows;
  const users = await User.find({ _id: { $in: [...new Set(rows.map((row) => row.user_id))] } })
    .select("email").lean();
  const emailById = new Map(users.map((user) => [user._id.toString(), user.email]));
  const data = rows.map((row) => ({
    _id: row.id, userId: { _id: row.user_id, email: emailById.get(row.user_id) || "" },
    planId: row.plan_id, subscriptionId: row.subscription_id,
    amount: Number(row.amount_minor_units), currency: row.currency, status: row.status,
    razorpayOrderId: row.razorpay_order_id, razorpayPaymentId: row.razorpay_payment_id,
    paidAt: row.paid_at, planSnapshot: row.plan_snapshot,
    description: row.description, createdAt: row.created_at,
  }));

  return res.status(200).json({
    success: true,
    count: count.rows[0].count,
    page,
    limit,
    data,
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
