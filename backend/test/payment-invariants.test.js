import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import Plan from "../src/models/Plan.js";
import Subscription from "../src/models/Subscription.js";
import Transaction from "../src/models/Transaction.js";
import { activatePurchasedSubscription } from "../src/services/subscriptionService.js";
import { reconcilePendingPaymentFulfillments } from "../src/services/paymentFulfillmentService.js";
import logger from "../src/config/logger.js";
import { paymentFixture } from "./fixtures/payment.js";
import { assertSafeTestDatabaseUri } from "./testDatabaseSafety.js";

let mongo;

before(async () => {
  process.env.NODE_ENV = "test";
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = assertSafeTestDatabaseUri(mongo.getUri("vocabtrainer_test"));
  await mongoose.connect(uri);
  await Promise.all([Plan.init(), Transaction.init(), Subscription.init()]);
});

beforeEach(async () => {
  await Promise.all([
    Transaction.deleteMany({}),
    Subscription.deleteMany({}),
    Plan.deleteMany({}),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

test("repeated sequential activation for one payment reuses its entitlement", async () => {
  const { userId, paymentId, plan } = paymentFixture();
  await Transaction.create({
    userId,
    razorpayOrderId: `order_${paymentId}`,
    razorpayPaymentId: paymentId,
    amount: plan.price,
    planId: plan._id,
    status: "paid",
  });

  const first = await activatePurchasedSubscription({ userId, plan, paymentId });
  const retry = await activatePurchasedSubscription({ userId, plan, paymentId });

  assert.equal(retry.id, first.id);
  assert.equal(
    await Subscription.countDocuments({ userId, purchaseReference: paymentId }),
    1
  );
});

test("isolated test database supports transactions", async () => {
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    await Transaction.findOne({}).session(session);
    await session.abortTransaction();
    assert.equal(session.inTransaction(), false);
  } finally {
    await session.endSession();
  }
});

test("reconciliation backs off failures, survives restart, and reaches later payments", async () => {
  const failedPayments = [];
  const failurePlanId = new mongoose.Types.ObjectId();
  const paidAt = new Date(Date.now() - 60_000);
  for (let index = 0; index < 25; index += 1) {
    failedPayments.push({
      userId: new mongoose.Types.ObjectId(),
      razorpayOrderId: `order_blocking_${index}`,
      razorpayPaymentId: `pay_blocking_${index}`,
      amount: 999,
      currency: "INR",
      status: "paid",
      fulfillmentStatus: "pending",
      paidAt: new Date(paidAt.getTime() + index),
      planId: failurePlanId,
      planSnapshot: null,
    });
  }
  const insertedFailures = await Transaction.insertMany(failedPayments);
  const failedTransactionIds = insertedFailures.map(({ _id }) => _id);

  const validPayment = paymentFixture();
  const validOrderId = `order_${validPayment.paymentId}`;
  const valid = await Transaction.create({
    userId: validPayment.userId,
    razorpayOrderId: validOrderId,
    razorpayPaymentId: validPayment.paymentId,
    amount: validPayment.plan.price,
    currency: validPayment.plan.currency,
    status: "paid",
    fulfillmentStatus: "pending",
    paidAt: new Date(paidAt.getTime() + 100),
    planId: validPayment.plan._id,
    planSnapshot: validPayment.plan,
  });

  const recoveryLogs = [];
  const originalLoggerError = logger.error;
  logger.error = (...args) => recoveryLogs.push(args);
  try {
    const firstRun = await reconcilePendingPaymentFulfillments();
    assert.deepEqual(firstRun, { scanned: 25, fulfilled: 0 });

    const backedOff = await Transaction.find({ _id: { $in: failedTransactionIds } })
      .select("+fulfillmentAttempts +fulfillmentLastAttemptAt +fulfillmentNextAttemptAt")
      .lean();
    assert.equal(backedOff.length, 25);
    assert.ok(backedOff.every((payment) => payment.status === "paid"));
    assert.ok(backedOff.every((payment) => payment.fulfillmentStatus === "pending"));
    assert.ok(backedOff.every((payment) => payment.fulfillmentAttempts === 1));
    assert.ok(backedOff.every((payment) => payment.fulfillmentLastAttemptAt instanceof Date));
    assert.ok(backedOff.every((payment) => payment.fulfillmentNextAttemptAt > new Date()));
    assert.equal(
      await Subscription.countDocuments({
        purchaseReference: { $in: failedPayments.map(({ razorpayPaymentId }) => razorpayPaymentId) },
      }),
      0
    );
    assert.equal(recoveryLogs.length, 25);
    assert.equal(recoveryLogs[0][0], "Payment fulfillment recovery failed");
    assert.equal(recoveryLogs[0][1].attempt, 1);
    assert.ok(recoveryLogs[0][1].nextAttemptAt instanceof Date);

    const workerScript = `
      import mongoose from "mongoose";
      import { reconcilePendingPaymentFulfillments } from "./src/services/paymentFulfillmentService.js";
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
      try {
        const result = await reconcilePendingPaymentFulfillments();
        console.log("RECONCILIATION_RESULT=" + JSON.stringify(result));
      } finally {
        await mongoose.disconnect();
      }
    `;
    const restartedWorker = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", workerScript],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          NODE_ENV: "test",
          MONGO_URI: mongo.getUri("vocabtrainer_test"),
        },
      }
    );
    assert.equal(restartedWorker.error, undefined, restartedWorker.error?.message);
    assert.equal(restartedWorker.status, 0, restartedWorker.stderr);
    assert.match(restartedWorker.stdout, /RECONCILIATION_RESULT=\{"scanned":1,"fulfilled":1\}/);

    let storedValid = await Transaction.findById(valid._id);
    assert.equal(storedValid.fulfillmentStatus, "complete");
    assert.ok(storedValid.subscriptionId);
    assert.equal(
      await Subscription.countDocuments({ userId: validPayment.userId, purchaseReference: validPayment.paymentId }),
      1
    );

    const repeatedRun = await reconcilePendingPaymentFulfillments();
    assert.deepEqual(repeatedRun, { scanned: 0, fulfilled: 0 });
    assert.equal(await Subscription.countDocuments({ purchaseReference: validPayment.paymentId }), 1);

    await Transaction.updateMany(
      { _id: { $in: failedTransactionIds } },
      { $set: { fulfillmentNextAttemptAt: new Date(Date.now() - 1_000) } }
    );
    const retryRun = await reconcilePendingPaymentFulfillments();
    assert.deepEqual(retryRun, { scanned: 25, fulfilled: 0 });
    const retriedFailures = await Transaction.find({ _id: { $in: failedTransactionIds } })
      .select("+fulfillmentAttempts +fulfillmentLastAttemptAt +fulfillmentNextAttemptAt")
      .lean();
    assert.ok(retriedFailures.every((payment) => payment.fulfillmentAttempts === 2));
    assert.ok(retriedFailures.every((payment) => payment.fulfillmentLastAttemptAt instanceof Date));
    assert.ok(retriedFailures.every((payment) => payment.fulfillmentNextAttemptAt > new Date()));
    assert.ok(retriedFailures.every((payment) => payment.status === "paid" && payment.fulfillmentStatus === "pending"));
    assert.equal(
      await Subscription.countDocuments({
        purchaseReference: { $in: failedPayments.map(({ razorpayPaymentId }) => razorpayPaymentId) },
      }),
      0
    );
    assert.equal(recoveryLogs.length, 50);
    assert.equal(recoveryLogs.at(-1)[1].attempt, 2);
    storedValid = await Transaction.findById(valid._id);
    assert.equal(storedValid.fulfillmentStatus, "complete");
    assert.equal(await Subscription.countDocuments({ purchaseReference: validPayment.paymentId }), 1);
  } finally {
    logger.error = originalLoggerError;
  }
});

test("separate reconciliation processes converge on one subscription", async () => {
  const payment = paymentFixture();
  const transaction = await Transaction.create({
    userId: payment.userId,
    razorpayOrderId: `order_${payment.paymentId}`,
    razorpayPaymentId: payment.paymentId,
    amount: payment.plan.price,
    currency: payment.plan.currency,
    status: "paid",
    fulfillmentStatus: "pending",
    paidAt: new Date(),
    planId: payment.plan._id,
    planSnapshot: payment.plan,
  });

  const workerScript = `
    import readline from "node:readline";
    import mongoose from "mongoose";
    import { reconcilePendingPaymentFulfillments } from "./src/services/paymentFulfillmentService.js";
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
    console.log("WORKER_READY");
    const input = readline.createInterface({ input: process.stdin });
    await new Promise((resolve) => input.once("line", resolve));
    input.close();
    try {
      const result = await reconcilePendingPaymentFulfillments();
      console.log("WORKER_RESULT=" + JSON.stringify(result));
    } finally {
      await mongoose.disconnect();
    }
  `;
  const workerCwd = fileURLToPath(new URL("../", import.meta.url));
  const workerEnv = {
    ...process.env,
    NODE_ENV: "test",
    MONGO_URI: assertSafeTestDatabaseUri(mongo.getUri("vocabtrainer_test")),
  };
  const workers = Array.from({ length: 2 }, () => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", workerScript],
      { cwd: workerCwd, env: workerEnv, stdio: ["pipe", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Worker did not connect: ${stderr}`)), 20_000);
      child.stdout.on("data", () => {
        if (stdout.includes("WORKER_READY")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once("error", reject);
    });
    const exit = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`Reconciliation worker exited ${code}: ${stderr}\n${stdout}`));
      });
    });
    return { child, ready, exit };
  });

  try {
    await Promise.all(workers.map(({ ready }) => ready));
    for (const { child } of workers) child.stdin.end("go\n");
    const outputs = await Promise.all(workers.map(({ exit }) => exit));
    const scanned = outputs.map((output) => {
      const match = output.match(/WORKER_RESULT=(\{[^\n]+\})/);
      assert.ok(match, `Missing reconciliation result: ${output}`);
      return JSON.parse(match[1]).scanned;
    });
    assert.ok(scanned.every((count) => count === 1));

    const stored = await Transaction.findById(transaction._id);
    assert.equal(stored.fulfillmentStatus, "complete");
    assert.ok(stored.subscriptionId);
    assert.equal(
      await Subscription.countDocuments({
        userId: payment.userId,
        purchaseReference: payment.paymentId,
      }),
      1
    );
  } finally {
    for (const { child } of workers) {
      if (child.exitCode === null) child.kill();
    }
  }
});

