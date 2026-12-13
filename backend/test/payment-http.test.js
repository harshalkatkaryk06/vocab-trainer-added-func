import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import app from "../src/app.js";
import AlertEvent from "../src/models/AlertEvent.js";
import AuditLog from "../src/models/AuditLog.js";
import CancellationRequest from "../src/models/CancellationRequest.js";
import Plan from "../src/models/Plan.js";
import SecurityEvent from "../src/models/SecurityEvent.js";
import Subscription from "../src/models/Subscription.js";
import Transaction from "../src/models/Transaction.js";
import User from "../src/models/User.js";

const ACCESS_SECRET = "vocabtrainer-test-access-secret";
const WEBHOOK_SECRET = "vocabtrainer-test-webhook-secret";
const KEY_SECRET = "vocabtrainer-test-razorpay-secret";
let mongo;
let server;
let baseUrl;

const signatureFor = (orderId, paymentId) =>
  createHmac("sha256", KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

const webhookSignature = (body) =>
  createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");

const post = (path, body, { token, headers = {} } = {}) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      ...(Buffer.isBuffer(body) ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });

const get = (path, { token } = {}) =>
  fetch(`${baseUrl}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });

const makeUser = async (role = "user") => {
  const id = randomUUID().replaceAll("-", "").slice(0, 16);
  return User.create({
    username: `u${id}`,
    email: `${id}@example.invalid`,
    provider: "local",
    role,
    isEmailVerified: true,
  });
};

const tokenFor = (user) =>
  jwt.sign(
    { userId: user._id, email: user.email, role: user.role },
    ACCESS_SECRET,
    { expiresIn: "10m" }
  );

const makePlan = () =>
  Plan.create({
    name: "paid",
    displayName: "Test Pro",
    description: "Test plan",
    aiCalls: "unlimited",
    durationDays: 30,
    price: 9.99,
    currency: "INR",
    isActive: true,
    isPublic: true,
  });

const makeOrder = async (user, plan, values = {}) => {
  const paymentId = values.paymentId || `pay_${randomUUID().replaceAll("-", "")}`;
  const transaction = await Transaction.create({
    userId: user._id,
    razorpayOrderId: values.orderId || `order_${randomUUID().replaceAll("-", "")}`,
    razorpayPaymentId: values.savedPaymentId || null,
    amount: values.amount ?? 999,
    currency: "INR",
    status: values.status || "created",
    fulfillmentStatus: values.fulfillmentStatus,
    fulfilledAt: values.fulfillmentStatus === "complete" ? new Date() : null,
    planId: plan._id,
    planSnapshot: {
      name: plan.name,
      displayName: plan.displayName,
      aiCalls: plan.aiCalls,
      durationDays: plan.durationDays,
      price: plan.price,
      currency: plan.currency,
    },
    description: "Test purchase",
    welcomeEmailSentAt: new Date(),
    ...(values.subscriptionId ? { subscriptionId: values.subscriptionId } : {}),
    ...(values.refundStatus ? { refundStatus: values.refundStatus } : {}),
    ...(values.refundId ? { refundId: values.refundId } : {}),
  });
  return { transaction, paymentId };
};

const makePurchase = async ({ user, plan, orderId, paymentId, expiryDate }) => {
  const subscription = await Subscription.create({
    userId: user._id,
    planId: plan._id,
    planSnapshot: { displayName: plan.displayName },
    type: "purchase",
    status: "active",
    startDate: new Date(Date.now() - 60_000),
    expiryDate: expiryDate || new Date(Date.now() + 30 * 86_400_000),
    purchaseReference: paymentId,
  });
  const { transaction } = await makeOrder(user, plan, {
    orderId,
    savedPaymentId: paymentId,
    status: "paid",
    fulfillmentStatus: "complete",
    subscriptionId: subscription._id,
  });
  return { subscription, transaction };
};

const makeCancellationRequest = (user, subscription, transaction, overrides = {}) =>
  CancellationRequest.create({
    userId: user._id,
    subscriptionId: subscription._id,
    transactionId: transaction._id,
    reason: "No longer needed",
    status: "pending_review",
    isOpen: true,
    refundSnapshot: {
      amountPaid: transaction.amount,
      refundAmount: 500,
      currency: transaction.currency,
      planName: "Test Pro",
    },
    consent: {
      acceptedTerms: true,
      acceptedAt: new Date(),
      policyVersion: "test-v1",
    },
    ...overrides,
  });

test("payment history endpoints paginate and keep customer history owner-scoped", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const admin = await makeUser("admin");
  const plan = await makePlan();
  for (let index = 0; index < 7; index += 1) await makeOrder(owner, plan);
  await makeOrder(other, plan);

  const customerResponse = await get("/api/v1/payments/history?page=2&limit=3", {
    token: tokenFor(owner),
  });
  const customerResult = await customerResponse.json();
  assert.equal(customerResult.count, 7);
  assert.equal(customerResult.data.length, 3);
  assert.ok(customerResult.data.every((transaction) => transaction.userId === owner._id.toString()));
  assert.ok(customerResult.data.every((transaction) => !("fulfillmentAttempts" in transaction)));
  assert.ok(customerResult.data.every((transaction) => !("fulfillmentNextAttemptAt" in transaction)));

  const adminResponse = await get("/api/v1/payments/admin/all?page=2&limit=3", {
    token: tokenFor(admin),
  });
  const adminResult = await adminResponse.json();
  assert.equal(adminResult.count, 8);
  assert.equal(adminResult.data.length, 3);
  assert.ok(adminResult.data.every((transaction) => transaction.userId?.email));
});

test("admin payment cancellation lookup is scoped to the current transaction page", async () => {
  const owner = await makeUser();
  const admin = await makeUser("super_admin");
  const plan = await makePlan();
  const purchase = await makePurchase({
    user: owner,
    plan,
    orderId: `order_${randomUUID()}`,
    paymentId: `pay_${randomUUID()}`,
  });
  const cancellation = await makeCancellationRequest(owner, purchase.subscription, purchase.transaction);
  const response = await get(
    `/api/v1/subscriptions/cancellation-requests?transactionIds=${purchase.transaction._id}`,
    { token: tokenFor(admin) }
  );
  const result = await response.json();
  assert.equal(result.count, 1);
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0]._id, cancellation._id.toString());
});

const webhookBody = (event, orderId, paymentId, amount = 999) =>
  Buffer.from(
    JSON.stringify({
      event,
      payload: {
        order: { entity: { id: orderId, amount, currency: "INR" } },
        payment: {
          entity: {
            id: paymentId,
            order_id: orderId,
            amount,
            currency: "INR",
          },
        },
      },
    })
  );

before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri("vocabtrainer_test"));
  await Promise.all([
    AlertEvent.init(),
    AuditLog.init(),
    CancellationRequest.init(),
    Plan.init(),
    SecurityEvent.init(),
    Subscription.init(),
    Transaction.init(),
    User.init(),
  ]);
  server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([
    AlertEvent.deleteMany({}),
    AuditLog.deleteMany({}),
    CancellationRequest.deleteMany({}),
    Plan.deleteMany({}),
    SecurityEvent.deleteMany({}),
    Subscription.deleteMany({}),
    Transaction.deleteMany({}),
    User.deleteMany({}),
  ]);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo?.stop();
});

test("an authenticated owner verifies payment and receives only a minimal response", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(user, plan);
  const response = await post(
    "/api/v1/payments/verify",
    {
      razorpay_order_id: transaction.razorpayOrderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signatureFor(transaction.razorpayOrderId, paymentId),
    },
    { token: tokenFor(user) }
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(body.data).sort(), [
    "fulfillmentStatus",
    "status",
    "subscriptionId",
    "transactionId",
  ]);
  assert.equal(body.data.status, "paid");
  assert.equal(body.data.fulfillmentStatus, "complete");
  assert.equal(
    await Subscription.countDocuments({ userId: user._id, purchaseReference: paymentId }),
    1
  );
});

test("another user cannot verify or disclose a transaction by order ID", async () => {
  const owner = await makeUser();
  const caller = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(owner, plan);
  const response = await post(
    "/api/v1/payments/verify",
    {
      razorpay_order_id: transaction.razorpayOrderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signatureFor(transaction.razorpayOrderId, paymentId),
    },
    { token: tokenFor(caller) }
  );

  assert.equal(response.status, 404);
  const saved = await Transaction.findById(transaction._id);
  assert.equal(saved.status, "created");
  assert.equal(saved.razorpayPaymentId, null);
  assert.equal(await Subscription.countDocuments({ userId: owner._id }), 0);
});

test("unknown orders, missing authentication, and invalid signatures fail without changing state", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(user, plan);
  const payload = {
    razorpay_order_id: transaction.razorpayOrderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: signatureFor(transaction.razorpayOrderId, paymentId),
  };

  assert.equal((await post("/api/v1/payments/verify", payload)).status, 401);
  assert.equal(
    (await post("/api/v1/payments/verify", {
      ...payload,
      razorpay_order_id: "order_unknown",
      razorpay_signature: signatureFor("order_unknown", paymentId),
    }, { token: tokenFor(user) })).status,
    404
  );
  assert.equal(
    (await post("/api/v1/payments/verify", {
      ...payload,
      razorpay_signature: "0".repeat(64),
    }, { token: tokenFor(user) })).status,
    400
  );
  const saved = await Transaction.findById(transaction._id);
  assert.equal(saved.status, "created");
  assert.equal(saved.fulfillmentStatus, "not_started");
});

test("repeated verification and concurrent callbacks create one entitlement", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(user, plan);
  const payload = {
    razorpay_order_id: transaction.razorpayOrderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: signatureFor(transaction.razorpayOrderId, paymentId),
  };
  const token = tokenFor(user);
  const [first, second] = await Promise.all([
    post("/api/v1/payments/verify", payload, { token }),
    post("/api/v1/payments/verify", payload, { token }),
  ]);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(
    await Subscription.countDocuments({ userId: user._id, purchaseReference: paymentId }),
    1
  );
  const stored = await Transaction.findById(transaction._id);
  assert.equal(stored.fulfillmentStatus, "complete");
  assert.ok(stored.subscriptionId);
});

test("failed entitlement creation leaves a paid pending transaction recoverable", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(user, plan);
  const originalCreate = Subscription.create;
  let failOnce = true;
  Subscription.create = async function (...args) {
    if (failOnce) {
      failOnce = false;
      throw new Error("simulated entitlement write failure");
    }
    return originalCreate.apply(this, args);
  };
  const payload = {
    razorpay_order_id: transaction.razorpayOrderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: signatureFor(transaction.razorpayOrderId, paymentId),
  };

  let failedResponse;
  try {
    failedResponse = await post("/api/v1/payments/verify", payload, {
      token: tokenFor(user),
    });
  } finally {
    Subscription.create = originalCreate;
  }
  assert.equal(failedResponse.status, 500);
  let stored = await Transaction.findById(transaction._id);
  assert.equal(stored.status, "paid");
  assert.equal(stored.fulfillmentStatus, "pending");
  assert.equal(stored.subscriptionId, null);

  const retry = await post("/api/v1/payments/verify", payload, {
    token: tokenFor(user),
  });
  assert.equal(retry.status, 200);
  stored = await Transaction.findById(transaction._id);
  assert.equal(stored.fulfillmentStatus, "complete");
  assert.equal(await Subscription.countDocuments({ purchaseReference: paymentId }), 1);
});

test("webhook verifies exact raw bytes and duplicate deliveries fulfill once", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(user, plan);
  const rawBody = webhookBody(
    "payment.captured",
    transaction.razorpayOrderId,
    paymentId
  );
  const headers = {
    "Content-Type": "application/json",
    "X-Razorpay-Signature": webhookSignature(rawBody),
    "x-razorpay-event-id": "evt_test_duplicate_1",
  };

  assert.equal((await post("/api/v1/payments/webhook", rawBody, { headers })).status, 200);
  assert.equal((await post("/api/v1/payments/webhook", rawBody, { headers })).status, 200);
  assert.equal(
    await Subscription.countDocuments({ userId: user._id, purchaseReference: paymentId }),
    1
  );
  const stored = await Transaction.findById(transaction._id);
  assert.equal(stored.fulfillmentStatus, "complete");
});

test("webhook rejects missing, malformed, changed, and malformed-JSON requests", async () => {
  const rawBody = Buffer.from('{"event":"unhandled.event","payload":{}}');
  assert.equal(
    (await post("/api/v1/payments/webhook", rawBody, {
      headers: { "Content-Type": "application/json" },
    })).status,
    400
  );
  assert.equal(
    (await post("/api/v1/payments/webhook", rawBody, {
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": "not-a-signature",
      },
    })).status,
    401
  );
  const changed = Buffer.from(rawBody.toString().replace("unhandled", "unhandled "));
  assert.equal(
    (await post("/api/v1/payments/webhook", changed, {
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": webhookSignature(rawBody),
      },
    })).status,
    401
  );
  const malformed = Buffer.from('{"event":');
  assert.equal(
    (await post("/api/v1/payments/webhook", malformed, {
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": webhookSignature(malformed),
      },
    })).status,
    400
  );
});

test("webhook rejects authenticated payment and order entities that disagree", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction } = await makeOrder(user, plan);
  const body = Buffer.from(JSON.stringify({
    event: "payment.captured",
    payload: {
      order: { entity: { id: transaction.razorpayOrderId, amount: 999, currency: "INR" } },
      payment: { entity: { id: "pay_mismatch", order_id: "order_other", amount: 999, currency: "INR" } },
    },
  }));
  const response = await post("/api/v1/payments/webhook", body, {
    headers: {
      "Content-Type": "application/json",
      "X-Razorpay-Signature": webhookSignature(body),
    },
  });

  assert.equal(response.status, 400);
  const stored = await Transaction.findById(transaction._id);
  assert.equal(stored.status, "created");
  assert.equal(stored.razorpayPaymentId, null);
  assert.equal(await Subscription.countDocuments({ userId: user._id }), 0);
});

test("delayed payment.failed events do not reverse a captured payment", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const { transaction, paymentId } = await makeOrder(user, plan);
  const captured = webhookBody("payment.captured", transaction.razorpayOrderId, paymentId);
  assert.equal((await post("/api/v1/payments/webhook", captured, {
    headers: {
      "Content-Type": "application/json",
      "X-Razorpay-Signature": webhookSignature(captured),
    },
  })).status, 200);

  const failed = Buffer.from(JSON.stringify({
    event: "payment.failed",
    payload: { payment: { entity: { order_id: transaction.razorpayOrderId, id: "pay_old_attempt" } } },
  }));
  assert.equal((await post("/api/v1/payments/webhook", failed, {
    headers: {
      "Content-Type": "application/json",
      "X-Razorpay-Signature": webhookSignature(failed),
    },
  })).status, 200);
  assert.equal((await Transaction.findById(transaction._id)).status, "paid");
  assert.equal(await Subscription.countDocuments({ purchaseReference: paymentId }), 1);
});

test("refund failures restore only unexpired cancelled entitlements and processed refunds are terminal", async () => {
  const user = await makeUser();
  const plan = await makePlan();
  const paymentId = `pay_${randomUUID().replaceAll("-", "")}`;
  const { subscription, transaction } = await makePurchase({
    user,
    plan,
    orderId: `order_${randomUUID().replaceAll("-", "")}`,
    paymentId,
  });
  subscription.status = "cancelled";
  subscription.cancelledAt = new Date();
  subscription.cancellationReason = "cancellation request";
  await subscription.save();
  const request = await makeCancellationRequest(user, subscription, transaction, {
    status: "approved",
    isOpen: false,
    refundStatus: "pending",
    razorpayRefundId: "rfnd_test_1",
  });
  transaction.refundId = "rfnd_test_1";
  transaction.refundAmount = transaction.amount;
  transaction.refundStatus = "pending";
  await transaction.save();

  const sendRefundEvent = async (event) => {
    const body = Buffer.from(JSON.stringify({
      event,
      payload: { refund: { entity: {
        id: "rfnd_test_1",
        payment_id: paymentId,
        amount: transaction.amount,
      } } },
    }));
    return post("/api/v1/payments/webhook", body, {
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": webhookSignature(body),
      },
    });
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    new URL(input).hostname === "api.brevo.com"
      ? Promise.resolve(new Response("{}", { status: 200 }))
      : originalFetch(input, init);
  try {
    assert.equal((await sendRefundEvent("refund.failed")).status, 200);
    assert.equal((await Subscription.findById(subscription._id)).status, "active");
    assert.equal((await Transaction.findById(transaction._id)).status, "paid");
    assert.equal((await CancellationRequest.findById(request._id)).refundStatus, "failed");
    assert.equal((await sendRefundEvent("refund.failed")).status, 200);
    assert.equal((await sendRefundEvent("refund.processed")).status, 200);
    assert.equal((await Subscription.findById(subscription._id)).status, "cancelled");
    assert.equal((await Transaction.findById(transaction._id)).status, "refunded");
    assert.equal((await CancellationRequest.findById(request._id)).status, "completed");
    assert.equal((await sendRefundEvent("refund.failed")).status, 200);
    assert.equal((await Transaction.findById(transaction._id)).refundStatus, "processed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ambiguous refund retries reuse Razorpay's idempotency key and persist atomically", async () => {
  const buyer = await makeUser();
  const admin = await makeUser("super_admin");
  const plan = await makePlan();
  const paymentId = `pay_${randomUUID().replaceAll("-", "")}`;
  const { subscription, transaction } = await makePurchase({
    user: buyer,
    plan,
    orderId: `order_${randomUUID().replaceAll("-", "")}`,
    paymentId,
  });
  const request = await makeCancellationRequest(buyer, subscription, transaction);
  const originalFetch = globalThis.fetch;
  const originalSave = Transaction.prototype.save;
  const outbound = [];
  let failSave = true;
  Transaction.prototype.save = async function (...args) {
    if (failSave && this._id?.equals(transaction._id) && this.refundId === "rfnd_retry_test") {
      failSave = false;
      throw new Error("simulated database failure after provider response");
    }
    return originalSave.apply(this, args);
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    if (url.hostname === "api.brevo.com") {
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    outbound.push({
      key: new Headers(init.headers).get("X-Refund-Idempotency"),
      body: init.body,
    });
    return new Response(
      JSON.stringify({ id: "rfnd_retry_test", status: "pending" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const approve = () => post(
      `/api/v1/admin/cancellation-requests/${request._id}/approve`,
      { reviewerNote: "Approved" },
      { token: tokenFor(admin) }
    );
    assert.equal((await approve()).status, 500);
    assert.equal((await CancellationRequest.findById(request._id)).refundStatus, "pending");
    assert.equal((await Subscription.findById(subscription._id)).status, "active");

    Transaction.prototype.save = originalSave;
    assert.equal((await approve()).status, 200);
    assert.equal(outbound.length, 2);
    assert.equal(outbound[0].key, `cancel_${request._id}`);
    assert.equal(outbound[1].key, outbound[0].key);
    assert.equal(outbound[1].body, outbound[0].body);
    assert.equal((await Transaction.findById(transaction._id)).status, "paid");
    assert.equal((await Transaction.findById(transaction._id)).refundStatus, "pending");
    assert.equal((await Subscription.findById(subscription._id)).status, "cancelled");
  } finally {
    Transaction.prototype.save = originalSave;
    globalThis.fetch = originalFetch;
  }
});
