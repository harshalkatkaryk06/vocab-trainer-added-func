import Razorpay from "razorpay";
import Transaction from "../models/Transaction.js";
import Subscription from "../models/Subscription.js";
import CancellationRequest from "../models/CancellationRequest.js";
import Plan from "../models/Plan.js";
import User from "../models/User.js";
import {
  findActivePurchasedSubscription,
  revokeSubscription,
  getEffectiveEntitlement,
} from "../services/subscriptionService.js";
import { calculateRefund } from "../services/refundService.js";
import { logAudit, logSecurityEvent } from "../utils/auditLog.js";
import { createAlert } from "../services/alertService.js";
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

  const claim = await Transaction.findOneAndUpdate(
    { _id: transaction._id, welcomeEmailSentAt: null },
    { $set: { welcomeEmailSentAt: new Date() } },
    { new: true }
  );
  if (claim) {
    try {
      await sendSubscriptionWelcomeEmail({ user, plan, transaction, subscription });
    } catch (error) {
      await Transaction.updateOne(
        { _id: transaction._id, welcomeEmailSentAt: claim.welcomeEmailSentAt },
        { $set: { welcomeEmailSentAt: null } }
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

  const amount = Math.round(plan.price * 100); // amount in smallest currency unit (paise)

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

  const transaction = await Transaction.create({
    userId: req.user.userId,
    razorpayOrderId: order.id,
    amount,
    currency: plan.currency || "INR",
    status: "created",
    planId: plan._id,
    planSnapshot: {
      name: plan.name,
      displayName: plan.displayName,
      aiCalls: plan.aiCalls,
      durationDays: plan.durationDays,
      price: plan.price,
      currency: plan.currency,
    },
    description: `Subscription to ${plan.displayName}`,
  });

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
 * Auth required, rate limited like authLimiter.
 */
export const cancelSubscription = asyncHandler(async (req, res) => {
  const { reason, expectedRefundAmount, acceptedTerms } = req.body;
  const userId = req.user.userId;

  // a) acceptedTerms must be true (validated by schema, but double-check here)
  if (acceptedTerms !== true) {
    throw new ApiError("You must accept the terms to cancel", 400);
  }

  // b) Load the active purchase subscription
  const subscription = await findActivePurchasedSubscription(userId);

  if (!subscription) {
    throw new ApiError("No active paid subscription found", 404);
  }

  // b) Look up the transaction through subscriptionId (set at activation), not by userId + planId + latest.
  //    Refuse if that transaction already has a refundId (already refunded).
  const transaction = await Transaction.findOne({
    userId,
    subscriptionId: subscription._id,
    status: "paid",
  });

  if (!transaction) {
    throw new ApiError("No paid transaction found for this subscription", 404);
  }

  if (transaction.refundId) {
    throw new ApiError("This subscription has already been refunded", 409);
  }

  // c) Recompute the refund on the server (never trust client amount)
  const now = new Date();
  const refundCalc = calculateRefund({ transaction, subscription, now });
  const expectedAmount = refundCalc.refundAmount;

  // c) If frontend amount differs from recomputed, return 409 with new preview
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

  // d) Create the CancellationRequest (status "requested") with the snapshot
  //    and consent details before claiming the subscription.
  const cancellationRequest = await CancellationRequest.create({
    userId,
    subscriptionId: subscription._id,
    transactionId: transaction._id,
    status: "requested",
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
    policyVersion: "2026-11-v1",
    acceptedTerms: true,
    acceptedAt: new Date(),
    ip: req.ip,
    userAgent: req.get("User-Agent") || undefined,
  });

  // e) Atomically claim the subscription: active -> cancelled
  //    (409 "already cancelled" if findOneAndUpdate returns null)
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

  // f) If refund > 0: call Razorpay inside its own try/catch
  if (refundAmount > 0) {
    try {
      const razorpay = getRazorpay();

      // 9. Send only documented Razorpay refund fields (amount in paise, speed, receipt, notes).
      //    No `currency` field — it is not a Razorpay refund parameter.
      const refund = await razorpay.payments.refund(
        transaction.razorpayPaymentId,
        {
          amount: refundAmount,
          speed: "normal",
          receipt: `cancel_${subscription._id}`,
          notes: {
            reason: reason || "",
            subscriptionId: subscription._id.toString(),
            userId: transaction.userId.toString(),
          },
        }
      );

      refundResult = {
        refundId: refund.id,
        amountPaise: refundAmount,
        currency: transaction.currency || "INR",
        status: "pending",
      };

      // Store refund info on transaction
      transaction.refundId = refund.id;
      transaction.refundAmount = refundAmount;
      transaction.refundStatus = "pending";
      transaction.refundedAt = new Date();
      transaction.refundReason = reason || "";

      // Set transaction status based on refund amount
      if (refundAmount >= transaction.amount) {
        transaction.status = "refunded";
      } else {
        // Partial refund - keep as "paid" but mark refund status
        transaction.status = "paid";
      }
      await transaction.save();

      // Update cancellation request to refund_initiated with the Razorpay refund id
      await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
        status: "refund_initiated",
        razorpayRefundId: refund.id,
      });

      logger.info(
        `Razorpay refund created: ${refund.id} for subscription ${subscription._id}, amount ${refundAmount} paise`
      );
    } catch (razorpayError) {
      // 5. Roll back with a conditional update: only if still "cancelled"
      const rollbackResult = await Subscription.findOneAndUpdate(
        { _id: subscription._id, status: "cancelled" },
        {
          $set: {
            status: "active",
            cancelledAt: null,
            cancellationReason: null,
          },
        }
      );

      // Mark the cancellation request as rolled_back with the error message
      await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
        status: "rolled_back",
        errorMessage: razorpayError.message,
      });

      logger.error(
        `Razorpay refund failed for subscription ${subscription._id}: ${razorpayError.message}. Rolled back: ${Boolean(rollbackResult)}`
      );

      return res.status(500).json({
        success: false,
        message: "Refund failed. Your plan is still active. Please try again later.",
      });
    }
  } else {
    // g) Refund is 0: no Razorpay call, mark as completed_no_refund
    refundResult = {
      refundId: null,
      amountPaise: 0,
      currency: transaction.currency || "INR",
      status: "completed_no_refund",
    };

    transaction.refundAmount = 0;
    transaction.refundStatus = "failed";
    transaction.refundedAt = new Date();
    transaction.refundReason = reason || "No refund (outside eligible window or no unused days)";
    await transaction.save();

    // Mark the cancellation request as completed_no_refund
    await CancellationRequest.findByIdAndUpdate(cancellationRequest._id, {
      status: "completed_no_refund",
    });

    logger.info(
      `Subscription cancelled with no refund (amount 0): ${subscription._id} for user ${userId}`
    );
  }

  // h) After money is settled: audit log, admin alert, customer email — each fire-and-safe.
  //    Never roll back and never return an error for these later steps.

  // h.1) Audit log (fire-and-safe)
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

  // h.2) Admin alert via real createAlert (notify:true) — fire-and-safe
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

  // h.3) Customer cancellation email — fire-and-safe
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

  // i) Return consistent response shape. All money values in PAISE (integers).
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
    const transaction = await Transaction.findOneAndUpdate(
      { razorpayOrderId: orderId, status: { $in: ["created", "failed"] } },
      { $set: { status: "failed" } },
      { new: true }
    );
    if (!transaction) {
      if (!(await Transaction.exists({ razorpayOrderId: orderId }))) {
        throw new ApiError("Transaction not found for webhook", 404);
      }
    } else {
      await logSecurityEvent({
        type: "payment_failure",
        severity: "WARNING",
        userId: transaction.userId,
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
 * GET /api/v1/payments/history — user's payment history
 */
export const getPaymentHistory = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 20);
  const filter = { userId: req.user.userId };
  const [transactions, count] = await Promise.all([
    Transaction.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Transaction.countDocuments(filter),
  ]);

  return res.status(200).json({
    success: true,
    count,
    page,
    limit,
    data: transactions,
  });
});

/**
 * GET /api/v1/admin/payments — all payments (admin/super_admin)
 */
export const getAllPayments = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 50);
  const [transactions, count] = await Promise.all([
    Transaction.find({})
      .populate("userId", "email")
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Transaction.countDocuments({}),
  ]);

  return res.status(200).json({
    success: true,
    count,
    page,
    limit,
    data: transactions,
  });
});

export default { createOrder, verifyPayment, razorpayWebhook, getPaymentHistory, getAllPayments };
