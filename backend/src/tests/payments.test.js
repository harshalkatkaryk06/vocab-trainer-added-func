import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import runMigrations from "node-pg-migrate";
import {
  matchesCapturedPayment,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from "../utils/razorpayVerification.js";
import { retryRazorpayRead } from "../services/razorpayReadService.js";

const testDatabaseUrl = process.env.PAYMENT_TEST_DATABASE_URL;
let pool;
let transition;
let webhookService;
let refundService;
let closeNeonPool;
let reconciliation;

if (testDatabaseUrl) {
  const parsed = new URL(testDatabaseUrl);
  const databaseName = parsed.pathname.slice(1);
  if (
    !["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
    !databaseName.toLowerCase().includes("test") ||
    testDatabaseUrl === process.env.NEON_DATABASE_URL ||
    testDatabaseUrl === process.env.NEON_DATABASE_URL_DIRECT
  ) {
    throw new Error("PAYMENT_TEST_DATABASE_URL must point to a local database with 'test' in its name");
  }

  process.env.LOG_LEVEL = "error";
  process.env.NEON_DATABASE_URL = testDatabaseUrl;
  const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await runMigrations({
    databaseUrl: testDatabaseUrl,
    dir: path.join(backendRoot, "migrations"),
    direction: "up",
    checkOrder: true,
  });
  const { Pool } = await import("pg");
  pool = new Pool({ connectionString: testDatabaseUrl });
  transition = await import("../services/paymentTransitionService.js");
  webhookService = await import("../services/webhookEventService.js");
  refundService = await import("../services/neonRefundService.js");
  reconciliation = await import("../jobs/paymentReconciliation.js");
  ({ closePool: closeNeonPool } = await import("../db/neon.js"));
}

after(async () => {
  if (pool) await pool.end();
  if (closeNeonPool) await closeNeonPool();
});

beforeEach(async (context) => {
  if (!pool) return;
  await pool.query(
    `TRUNCATE refunds, webhook_events, payment_audit_log,
      reconciliation_runs, transactions CASCADE`
  );
});

const dbTest = (name, fn) =>
  test(name, { skip: !testDatabaseUrl }, fn);

const createTransaction = async ({ amount = 100, status = "created" } = {}) => {
  const result = await pool.query(
    `INSERT INTO transactions (
      user_id, plan_id, amount_minor_units, currency, status, razorpay_order_id,
      subscription_activation_status
    ) VALUES ('user-test', 'plan-test', $1, 'USD', $2, $3, 'pending')
    RETURNING *`,
    [amount, status, `order_${crypto.randomUUID()}`]
  );
  return result.rows[0];
};

test("payment signature accepts the expected HMAC and rejects malformed signatures", () => {
  const secret = "unit-test-secret";
  const signature = crypto
    .createHmac("sha256", secret)
    .update("order_1|pay_1")
    .digest("hex");
  assert.equal(verifyPaymentSignature("order_1", "pay_1", signature, secret), true);
  assert.equal(verifyPaymentSignature("order_1", "pay_1", "z".repeat(64), secret), false);
  assert.equal(verifyPaymentSignature("order_1", "pay_1", signature.slice(1), secret), false);
});

test("webhook signature covers the original raw bytes", () => {
  const raw = Buffer.from('{ "event" : "payment.captured" }');
  const secret = "webhook-test-secret";
  const signature = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(verifyWebhookSignature(raw, signature, secret), true);
  assert.equal(verifyWebhookSignature(Buffer.from(JSON.stringify({ event: "payment.captured" })), signature, secret), false);
  assert.equal(verifyWebhookSignature({}, signature, secret), false);
});

test("captured payment matching rejects amount and currency mismatches", () => {
  const transaction = {
    razorpayOrderId: "order_1",
    razorpayPaymentId: "pay_1",
    amount: 1000,
    currency: "USD",
  };
  const payment = {
    id: "pay_1", order_id: "order_1", status: "captured", amount: 1000, currency: "USD",
  };
  assert.equal(matchesCapturedPayment(payment, transaction), true);
  assert.equal(matchesCapturedPayment({ ...payment, amount: 999 }, transaction), false);
  assert.equal(matchesCapturedPayment({ ...payment, currency: "INR" }, transaction), false);
});

test("Razorpay read retries transient failures only", async () => {
  let calls = 0;
  const result = await retryRazorpayRead(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error("temporary"), { statusCode: 503 });
    return "ok";
  }, { sleep: async () => {} });
  assert.equal(result, "ok");
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(
    retryRazorpayRead(async () => {
      calls += 1;
      throw Object.assign(new Error("unauthorized"), { statusCode: 401 });
    }, { sleep: async () => {} }),
    /unauthorized/
  );
  assert.equal(calls, 1);
});

dbTest("duplicate webhook deliveries have one atomic claimant", async () => {
  const queryFn = (sql, params) => pool.query(sql, params);
  const args = {
    eventId: `evt_${crypto.randomUUID()}`,
    eventType: "payment.captured",
    payload: { event: "payment.captured" },
    queryFn,
  };
  const claims = await Promise.all([
    webhookService.claimWebhookEvent(args),
    webhookService.claimWebhookEvent(args),
  ]);
  assert.equal(claims.filter((claim) => claim.claimed).length, 1);
});

dbTest("failed webhook events can be atomically reclaimed", async () => {
  const eventId = `evt_${crypto.randomUUID()}`;
  const queryFn = (sql, params) => pool.query(sql, params);
  const args = { eventId, eventType: "refund.failed", payload: {}, queryFn };
  assert.equal((await webhookService.claimWebhookEvent(args)).claimed, true);
  await pool.query(
    `UPDATE webhook_events SET processing_status = 'failed' WHERE event_id = $1`,
    [eventId]
  );
  assert.equal((await webhookService.claimWebhookEvent(args)).claimed, true);
});

dbTest("concurrent verification of the same payment is idempotent", async () => {
  const transaction = await createTransaction();
  const results = await Promise.all([
    transition.transitionPaymentToPaid(transaction.id, "pay_shared"),
    transition.transitionPaymentToPaid(transaction.id, "pay_shared"),
  ]);
  assert.equal(results.filter((result) => result.changed).length, 1);
  assert.equal((await pool.query("SELECT status FROM transactions WHERE id = $1", [transaction.id])).rows[0].status, "paid");
});

dbTest("concurrent verification with different payment IDs cannot both win", async () => {
  const transaction = await createTransaction();
  const results = await Promise.allSettled([
    transition.transitionPaymentToPaid(transaction.id, "pay_a"),
    transition.transitionPaymentToPaid(transaction.id, "pay_b"),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
});

dbTest("late payment.failed cannot regress a captured payment", async () => {
  const transaction = await createTransaction();
  await transition.transitionPaymentToPaid(transaction.id, "pay_captured");
  const failure = await transition.transitionPaymentToFailed(transaction.id);
  assert.equal(failure.changed, false);
  assert.equal(failure.status, "paid");
});

dbTest("failed subscription activation can be retried after payment commit", async () => {
  const transaction = await createTransaction();
  await transition.transitionPaymentToPaid(transaction.id, "pay_activation");
  await transition.recordSubscriptionActivation(transaction.id, "failed");
  await transition.recordSubscriptionActivation(transaction.id, "activated", "mongo-sub-test");
  const row = (await pool.query(
    `SELECT status, subscription_activation_status, subscription_id
     FROM transactions WHERE id = $1`,
    [transaction.id]
  )).rows[0];
  assert.equal(row.status, "paid");
  assert.equal(row.subscription_activation_status, "activated");
  assert.equal(row.subscription_id, "mongo-sub-test");
});

dbTest("partial refunds reserve within the captured amount and full refunds close the payment", async () => {
  const transaction = await createTransaction({ status: "paid" });
  const first = await refundService.reserveRefund({
    transactionId: transaction.id, idempotencyKey: "test-refund-1", amount: 40,
    currency: "USD", paymentId: "pay_refund",
  });
  assert.equal(first.created, true);
  await pool.query("UPDATE refunds SET status = 'processed' WHERE id = $1", [first.refund.id]);
  assert.equal(await refundService.markTransactionRefundedIfFullyProcessed(transaction.id), false);

  const second = await refundService.reserveRefund({
    transactionId: transaction.id, idempotencyKey: "test-refund-2", amount: 60,
    currency: "USD", paymentId: "pay_refund",
  });
  await pool.query("UPDATE refunds SET status = 'processed' WHERE id = $1", [second.refund.id]);
  assert.equal(await refundService.markTransactionRefundedIfFullyProcessed(transaction.id), true);
});

dbTest("cumulative refunds cannot exceed the captured amount", async () => {
  const transaction = await createTransaction({ amount: 100, status: "paid" });
  await refundService.reserveRefund({
    transactionId: transaction.id, idempotencyKey: "limit-one", amount: 70, currency: "USD",
  });
  await assert.rejects(
    refundService.reserveRefund({
      transactionId: transaction.id, idempotencyKey: "limit-two", amount: 31, currency: "USD",
    }),
    /Cumulative refunds cannot exceed/
  );
});

dbTest("a refund idempotency key cannot be reused for different amounts", async () => {
  const transaction = await createTransaction({ status: "paid" });
  await refundService.reserveRefund({
    transactionId: transaction.id, idempotencyKey: "stable-key", amount: 40, currency: "USD",
  });
  await assert.rejects(
    refundService.reserveRefund({
      transactionId: transaction.id, idempotencyKey: "stable-key", amount: 50, currency: "USD",
    }),
    /different values/
  );
});

dbTest("mocked Razorpay reconciliation recovers a payment after activation first fails", async () => {
  const transaction = await createTransaction();
  await pool.query(
    `UPDATE transactions SET created_at = NOW() - INTERVAL '20 minutes' WHERE id = $1`,
    [transaction.id]
  );
  const razorpayMock = {
    orders: {
      fetchPayments: async (orderId) => ({
        items: [{
          id: "pay_reconcile",
          order_id: orderId,
          status: "captured",
          amount: 100,
          currency: "USD",
        }],
      }),
    },
  };
  let activationAttempts = 0;
  const activation = async () => {
    activationAttempts += 1;
    if (activationAttempts === 1) throw new Error("temporary MongoDB failure");
    await transition.recordSubscriptionActivation(transaction.id, "activated", "subscription-test");
    return { _id: "subscription-test" };
  };

  const firstRun = await reconciliation.runPaymentReconciliation({
    razorpayClient: razorpayMock,
    activateSubscriptionFn: activation,
  });
  assert.equal(firstRun.manualReviewRequired, 1);
  let state = (await pool.query(
    `SELECT status, subscription_activation_status FROM transactions WHERE id = $1`,
    [transaction.id]
  )).rows[0];
  assert.equal(state.status, "paid");
  assert.equal(state.subscription_activation_status, "failed");

  const retryRun = await reconciliation.runPaymentReconciliation({
    razorpayClient: razorpayMock,
    activateSubscriptionFn: activation,
  });
  state = (await pool.query(
    `SELECT status, subscription_activation_status FROM transactions WHERE id = $1`,
    [transaction.id]
  )).rows[0];
  assert.equal(retryRun.transactionsRepaired, 1);
  assert.equal(state.status, "paid");
  assert.equal(state.subscription_activation_status, "activated");
  assert.equal(activationAttempts, 2);
});
