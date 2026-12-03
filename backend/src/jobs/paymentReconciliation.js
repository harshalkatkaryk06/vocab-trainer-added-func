import crypto from "node:crypto";
import Razorpay from "razorpay";
import { query } from "../db/neon.js";
import Plan from "../models/Plan.js";
import { activatePurchasedSubscription } from "../services/subscriptionService.js";
import {
  recordSubscriptionActivation,
  transitionPaymentToPaid,
} from "../services/paymentTransitionService.js";
import { retryRazorpayRead } from "../services/razorpayReadService.js";
import { matchesCapturedPayment } from "../utils/razorpayVerification.js";
import logger from "../config/logger.js";

let razorpay;
const getRazorpay = () => {
  if (!razorpay) {
    razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return razorpay;
};

const audit = (runId, transaction, eventType, metadata) =>
  query(
    `INSERT INTO payment_audit_log (
      event_type, transaction_id, user_id, new_state, metadata, created_at
    ) VALUES ($1, $2, $3, $4, $5, NOW())`,
    [
      eventType,
      transaction.id,
      transaction.user_id,
      JSON.stringify({ status: transaction.status }),
      JSON.stringify({ runId, ...metadata }),
    ]
  );

const activateSubscription = async (transaction) => {
  const plan = await Plan.findById(transaction.plan_id);
  if (!plan) throw new Error(`Plan ${transaction.plan_id} is missing in MongoDB`);
  const subscription = await activatePurchasedSubscription({
    userId: transaction.user_id,
    plan,
    paymentId: transaction.razorpay_payment_id,
  });
  await recordSubscriptionActivation(
    transaction.id,
    "activated",
    subscription._id.toString()
  );
  return subscription;
};

export const runPaymentReconciliation = async ({
  batchSize = 100,
  razorpayClient = getRazorpay(),
  activateSubscriptionFn = activateSubscription,
} = {}) => {
  const runId = crypto.randomUUID();
  const counts = {
    transactionsChecked: 0,
    discrepanciesFound: 0,
    transactionsRepaired: 0,
    manualReviewRequired: 0,
  };

  await query(
    `INSERT INTO reconciliation_runs (run_id, status) VALUES ($1, 'running')`,
    [runId]
  );

  try {
    const candidates = await query(
      `SELECT id, user_id, plan_id, amount_minor_units, currency, status,
              razorpay_order_id, razorpay_payment_id,
              subscription_activation_status
       FROM transactions
       WHERE (status IN ('created', 'failed') AND created_at < NOW() - INTERVAL '10 minutes')
          OR (status = 'paid' AND subscription_activation_status IN ('pending', 'failed'))
       ORDER BY created_at ASC LIMIT $1`,
      [Math.max(1, Math.min(Number(batchSize) || 100, 500))]
    );

    for (const transaction of candidates.rows) {
      counts.transactionsChecked += 1;
      let paymentMarkedPaid = false;
      try {
        if (transaction.status === "paid") {
          await activateSubscriptionFn(transaction);
          counts.transactionsRepaired += 1;
          await audit(runId, transaction, "subscription_activation_reconciled", {
            result: "activated",
          });
          continue;
        }

        const payments = transaction.razorpay_payment_id
          ? [
              await retryRazorpayRead(() =>
                razorpayClient.payments.fetch(transaction.razorpay_payment_id)
              ),
            ]
          : (await retryRazorpayRead(() =>
              razorpayClient.orders.fetchPayments(transaction.razorpay_order_id)
            )).items || [];
        const captured = payments.filter(
          (payment) => payment.order_id === transaction.razorpay_order_id && payment.status === "captured"
        );

        if (captured.length !== 1) {
          counts.discrepanciesFound += 1;
          counts.manualReviewRequired += 1;
          await audit(runId, transaction, "payment_reconciliation_review", {
            reason: captured.length ? "multiple_captured_payments" : "no_captured_payment",
          });
          continue;
        }

        const payment = captured[0];
        const candidate = {
          ...transaction,
          razorpayOrderId: transaction.razorpay_order_id,
          razorpayPaymentId: payment.id,
          amount: Number(transaction.amount_minor_units),
        };
        if (!matchesCapturedPayment(payment, candidate)) {
          counts.discrepanciesFound += 1;
          counts.manualReviewRequired += 1;
          await audit(runId, transaction, "payment_reconciliation_review", {
            reason: "gateway_payment_mismatch",
            paymentId: payment.id,
          });
          continue;
        }

        await transitionPaymentToPaid(transaction.id, payment.id);
        paymentMarkedPaid = true;
        const paidTransaction = {
          ...transaction,
          status: "paid",
          razorpay_payment_id: payment.id,
        };
        await activateSubscriptionFn(paidTransaction);
        counts.transactionsRepaired += 1;
        await audit(runId, transaction, "payment_reconciled", {
          paymentId: payment.id,
          result: "paid_and_activated",
        });
      } catch (error) {
        counts.discrepanciesFound += 1;
        counts.manualReviewRequired += 1;
        if (transaction.status === "paid" || paymentMarkedPaid) {
          await recordSubscriptionActivation(transaction.id, "failed").catch(() => {});
        }
        logger.error(`Payment reconciliation failed for ${transaction.id}: ${error.message}`);
        await audit(runId, transaction, "payment_reconciliation_review", {
          reason: "reconciliation_error",
          error: error.message,
        });
      }
    }

    await query(
      `UPDATE reconciliation_runs
       SET completion_time = NOW(), transactions_checked = $2,
           discrepancies_found = $3, transactions_repaired = $4,
           manual_review_required = $5, status = 'completed'
       WHERE run_id = $1`,
      [runId, counts.transactionsChecked, counts.discrepanciesFound,
        counts.transactionsRepaired, counts.manualReviewRequired]
    );
    return { runId, ...counts };
  } catch (error) {
    await query(
      `UPDATE reconciliation_runs
       SET completion_time = NOW(), status = 'failed', error_info = $2
       WHERE run_id = $1`,
      [runId, JSON.stringify({ message: error.message })]
    );
    throw error;
  }
};
