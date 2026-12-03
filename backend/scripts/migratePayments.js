import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import Transaction from "../src/models/Transaction.js";
import Subscription from "../src/models/Subscription.js";
import { Pool } from "pg";

const MONGO_URI = process.env.MONGO_URI;
const NEON_DATABASE_URL = process.env.NEON_DATABASE_URL;
const DRY_RUN = process.argv.includes("--dry-run");

if (!MONGO_URI) {
  console.error("❌ MONGO_URI is not set");
  process.exit(1);
}
if (!NEON_DATABASE_URL) {
  console.error("❌ NEON_DATABASE_URL is not set");
  process.exit(1);
}

const neonPool = new Pool({
  connectionString: NEON_DATABASE_URL,
  ssl: { rejectUnauthorized: true },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

// Counters for reporting
const report = {
  total: 0,
  valid: 0,
  duplicates: [],
  missingFields: [],
  invalid: [],
  amountDifferences: [],
  eligible: 0,
  migrated: [],
  skipped: [],
  failed: [],
  verified: [],
  mismatched: [],
  refundsMigrated: 0,
  refundsMissingRazorpayId: [],
  refundsVerified: [],
  refundMismatches: [],
  refundsMissing: [],
};

const sourceDuplicateIds = new Set();

const findDuplicateIds = (records, field) => {
  const groups = new Map();
  for (const tx of records) {
    const value = tx[field];
    if (!value) continue;
    const ids = groups.get(String(value)) || [];
    ids.push(tx._id.toString());
    groups.set(String(value), ids);
  }
  for (const [value, ids] of groups) {
    if (ids.length < 2) continue;
    for (const mongoId of ids) sourceDuplicateIds.add(mongoId);
    report.duplicates.push({
      mongoId: ids.join(", "),
      reason: `Duplicate ${field} in MongoDB source (${value})`,
    });
  }
};

// Valid transaction statuses from existing MongoDB model
const VALID_STATUSES = ["created", "paid", "failed", "cancelled", "refunded"];

const isPlaceholderOrMissing = (value) => {
  return value === null || value === undefined || value === "" || String(value).includes("your_") || String(value).includes("_here");
};

const migratePayments = async () => {
  let mongoConn;
  let client;

  try {
    // Connect to MongoDB
    mongoConn = await mongoose.connect(MONGO_URI);
    console.log("✅ Connected to MongoDB");

    const Transaction = mongoose.model("Transaction");

    // Read all existing MongoDB Transaction documents
    const transactions = await Transaction.find({}).lean();
    report.total = transactions.length;

    // Validate the complete source set before any destination writes.
    findDuplicateIds(transactions, "razorpayOrderId");
    findDuplicateIds(transactions, "razorpayPaymentId");
    for (const tx of transactions) {
      const mongoId = tx._id.toString();
      const missing = [];
      if (isPlaceholderOrMissing(tx.userId)) missing.push("userId");
      if (isPlaceholderOrMissing(tx.planId)) missing.push("planId");
      if (tx.amount === null || tx.amount === undefined) missing.push("amount");
      if (isPlaceholderOrMissing(tx.status)) missing.push("status");
      if (missing.length) report.missingFields.push({ mongoId, fields: missing });

      const amount = Number(tx.amount);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        report.amountDifferences.push({
          mongoId,
          amount: tx.amount,
          reason: "Expected a positive safe integer in minor currency units; no conversion is performed",
        });
      }
      if (tx.status && !VALID_STATUSES.includes(tx.status)) {
        report.invalid.push({
          mongoId,
          reasons: [`invalid status: ${tx.status}`],
        });
      }
    }
    console.log(
      `Source preflight: ${report.duplicates.length} duplicate groups, ${report.missingFields.length} records with missing fields, ${report.amountDifferences.length} amount issues`
    );
    for (const item of report.duplicates) {
      console.log(`Duplicate: ${item.reason} (Mongo IDs: ${item.mongoId})`);
    }
    for (const item of report.missingFields) {
      console.log(`Missing fields: ${item.mongoId}: ${item.fields.join(", ")}`);
    }
    for (const item of report.amountDifferences) {
      console.log(`Amount issue: ${item.mongoId}: ${item.reason} (value: ${item.amount})`);
    }
    for (const item of report.invalid) {
      console.log(`Invalid record: ${item.mongoId}: ${item.reasons.join(", ")}`);
    }
    if (
      !DRY_RUN &&
      (report.duplicates.length || report.missingFields.length || report.amountDifferences.length || report.invalid.length)
    ) {
      throw new Error(
        "Source preflight found issues; no NeonDB writes were attempted. Review the findings before migrating."
      );
    }

    console.log(`📊 Found ${report.total} MongoDB Transaction records`);

    // Connect to NeonDB
    client = await neonPool.connect();
    console.log("✅ Connected to NeonDB");

    if (DRY_RUN) {
      console.log("\n🔍 DRY-RUN MODE - No writes will be performed\n");
    }

    // Inspect all destination collisions and amount mismatches before an
    // actual migration is allowed to write its first row.
    const sourceMongoIds = transactions.map((tx) => tx._id.toString());
    const sourceOrderIds = transactions.map((tx) => tx.razorpayOrderId).filter(Boolean);
    const sourcePaymentIds = transactions.map((tx) => tx.razorpayPaymentId).filter(Boolean);
    const existingRows = await client.query(
      `SELECT id, source_mongo_id, amount_minor_units, razorpay_order_id,
              razorpay_payment_id
       FROM transactions
       WHERE source_mongo_id = ANY($1::text[])
          OR razorpay_order_id = ANY($2::text[])
          OR razorpay_payment_id = ANY($3::text[])`,
      [sourceMongoIds, sourceOrderIds, sourcePaymentIds]
    );
    const destinationDuplicateKeys = new Set();
    const destinationMismatches = [];
    for (const tx of transactions) {
      const mongoId = tx._id.toString();
      const matches = existingRows.rows.filter(
        (row) =>
          row.source_mongo_id === mongoId ||
          (tx.razorpayOrderId && row.razorpay_order_id === tx.razorpayOrderId) ||
          (tx.razorpayPaymentId && row.razorpay_payment_id === tx.razorpayPaymentId)
      );
      for (const row of matches) {
        if (row.source_mongo_id !== mongoId) {
          const key = `${mongoId}:${row.id}`;
          if (!destinationDuplicateKeys.has(key)) {
            destinationDuplicateKeys.add(key);
            report.duplicates.push({
              mongoId,
              reason: `Razorpay reference already belongs to Neon transaction ${row.id}`,
            });
          }
        } else if (row.source_mongo_id === mongoId) {
          const expectedAmount = Number(tx.amount);
          if (Number(row.amount_minor_units) !== expectedAmount) {
            destinationMismatches.push({
              mongoId,
              neonId: row.id,
              neonAmount: Number(row.amount_minor_units),
              mongoAmount: expectedAmount,
            });
          }
        }
      }
    }
    if (destinationMismatches.length) {
      for (const mismatch of destinationMismatches) {
        console.log(
          `Destination amount mismatch: Mongo ${mismatch.mongoId}=${mismatch.mongoAmount}, Neon ${mismatch.neonId}=${mismatch.neonAmount}`
        );
      }
    }
    if (!DRY_RUN && (report.duplicates.length || destinationMismatches.length)) {
      throw new Error(
        "Destination preflight found conflicts or mismatched rows; no NeonDB writes were attempted."
      );
    }

    for (const tx of transactions) {
      const mongoId = tx._id.toString();
      const reasons = [];

      // 1. Check for missing required fields
      if (isPlaceholderOrMissing(tx.userId)) reasons.push("missing userId");
      if (isPlaceholderOrMissing(tx.planId)) reasons.push("missing planId");
      if (tx.amount === null || tx.amount === undefined) reasons.push("missing amount");
      if (sourceDuplicateIds.has(mongoId)) {
        reasons.push("duplicate payment reference in MongoDB source");
      }

      // 2. Check for invalid status
      if (tx.status && !VALID_STATUSES.includes(tx.status)) {
        reasons.push(`invalid status: ${tx.status}`);
      }

      // 3. Check for amount conversion differences (amount already in paise - no multiplication)
      const amountMinorUnits = Number(tx.amount);
      if (!Number.isSafeInteger(amountMinorUnits) || amountMinorUnits <= 0) {
        reasons.push(`invalid amount: ${tx.amount}`);
      }

      // 4. Check for duplicate source_mongo_id, razorpayOrderId, razorpayPaymentId in NeonDB
      {
        const existingBySource = await client.query(
          "SELECT id, source_mongo_id, user_id, plan_id, subscription_id, amount_minor_units, currency, status, razorpay_order_id, razorpay_payment_id, paid_at, welcome_email_sent_at, subscription_activation_status, plan_snapshot, description, metadata, created_at, updated_at FROM transactions WHERE source_mongo_id = $1",
          [mongoId]
        );
        if (existingBySource.rows.length > 0) {
          const neonRecord = existingBySource.rows[0];
          const mismatches = [];

          // Compare key fields between MongoDB source and NeonDB destination
          const sourceUserId = tx.userId ? tx.userId.toString() : null;
          const sourcePlanId = tx.planId ? tx.planId.toString() : null;
          const sourceSubId = tx.subscriptionId ? tx.subscriptionId.toString() : null;
          const sourceAmount = Number(tx.amount) || 0;
          const sourceCurrency = tx.currency || "INR";
          const sourceStatus = tx.status || "created";
          const sourceOrderId = tx.razorpayOrderId || null;
          const sourcePaymentId = tx.razorpayPaymentId || null;
          const sourcePaidAt = tx.paidAt ? new Date(tx.paidAt).toISOString() : null;
          const sourceWelcomeAt = tx.welcomeEmailSentAt
            ? new Date(tx.welcomeEmailSentAt).toISOString()
            : null;

          if (neonRecord.user_id !== sourceUserId) {
            mismatches.push(`user_id: NeonDB="${neonRecord.user_id}" MongoDB="${sourceUserId}"`);
          }
          if (neonRecord.plan_id !== sourcePlanId) {
            mismatches.push(`plan_id: NeonDB="${neonRecord.plan_id}" MongoDB="${sourcePlanId}"`);
          }
          if (neonRecord.subscription_id !== sourceSubId) {
            mismatches.push(`subscription_id: NeonDB="${neonRecord.subscription_id}" MongoDB="${sourceSubId}"`);
          }
          if (Number(neonRecord.amount_minor_units) !== sourceAmount) {
            mismatches.push(`amount_minor_units: NeonDB="${neonRecord.amount_minor_units}" MongoDB="${sourceAmount}"`);
          }
          if (neonRecord.currency !== sourceCurrency) {
            mismatches.push(`currency: NeonDB="${neonRecord.currency}" MongoDB="${sourceCurrency}"`);
          }
          if (neonRecord.status !== sourceStatus) {
            mismatches.push(`status: NeonDB="${neonRecord.status}" MongoDB="${sourceStatus}"`);
          }
          if (neonRecord.razorpay_order_id !== sourceOrderId) {
            mismatches.push(`razorpay_order_id: NeonDB="${neonRecord.razorpay_order_id}" MongoDB="${sourceOrderId}"`);
          }
          if (neonRecord.razorpay_payment_id !== sourcePaymentId) {
            mismatches.push(`razorpay_payment_id: NeonDB="${neonRecord.razorpay_payment_id}" MongoDB="${sourcePaymentId}"`);
          }

          if (mismatches.length > 0) {
            report.mismatched.push({
              mongoId,
              neonId: neonRecord.id,
              mismatches,
            });
          } else {
            report.verified.push({
              mongoId,
              neonId: neonRecord.id,
              razorpayOrderId: tx.razorpayOrderId,
              razorpayPaymentId: tx.razorpayPaymentId,
              amount: sourceAmount,
              currency: sourceCurrency,
              status: sourceStatus,
            });
          }

          // Also verify refund record if MongoDB has refund data
          if (tx.refundId || tx.refundAmount || tx.refundStatus) {
            const neonRefund = await client.query(
              "SELECT * FROM refunds WHERE transaction_id = $1",
              [neonRecord.id]
            );
            if (neonRefund.rows.length > 0) {
              const refundMismatches = [];
              const nr = neonRefund.rows[0];
              const sourceRefundAmount = Number(tx.refundAmount) || 0;
              const sourceRefundStatus = tx.refundStatus || "pending";
              const sourceRefundReason = tx.refundReason || null;

              if (Number(nr.amount_minor_units) !== sourceRefundAmount) {
                refundMismatches.push(`amount_minor_units: NeonDB="${nr.amount_minor_units}" MongoDB="${sourceRefundAmount}"`);
              }
              if (nr.currency !== sourceCurrency) {
                refundMismatches.push(`currency: NeonDB="${nr.currency}" MongoDB="${sourceCurrency}"`);
              }
              if (nr.status !== sourceRefundStatus) {
                refundMismatches.push(`status: NeonDB="${nr.status}" MongoDB="${sourceRefundStatus}"`);
              }
              if (nr.reason !== sourceRefundReason) {
                refundMismatches.push(`reason: NeonDB="${nr.reason}" MongoDB="${sourceRefundReason}"`);
              }

              if (refundMismatches.length > 0) {
                report.refundMismatches.push({
                  mongoId,
                  neonId: neonRecord.id,
                  mismatches: refundMismatches,
                });
              } else {
                report.refundsVerified.push({
                  mongoId,
                  neonId: neonRecord.id,
                  razorpayRefundId: tx.refundId || null,
                  amount: sourceRefundAmount,
                  status: sourceRefundStatus,
                });
              }
            } else {
              report.refundsMissing.push({
                mongoId,
                neonId: neonRecord.id,
                reason: "MongoDB has refund data but NeonDB refund record is missing",
              });
            }
          }

          continue;
        }

        if (tx.razorpayOrderId) {
          const existingByOrder = await client.query(
            "SELECT id FROM transactions WHERE razorpay_order_id = $1",
            [tx.razorpayOrderId]
          );
          if (existingByOrder.rows.length > 0) {
            report.skipped.push({
              mongoId,
              reason: `Duplicate razorpay_order_id (${tx.razorpayOrderId}) already exists`,
            });
            continue;
          }
        }

        if (tx.razorpayPaymentId) {
          const existingByPayment = await client.query(
            "SELECT id FROM transactions WHERE razorpay_payment_id = $1",
            [tx.razorpayPaymentId]
          );
          if (existingByPayment.rows.length > 0) {
            report.skipped.push({
              mongoId,
              reason: `Duplicate razorpay_payment_id (${tx.razorpayPaymentId}) already exists`,
            });
            continue;
          }
        }
      }

      if (reasons.length > 0) {
        report.invalid.push({ mongoId, reasons });
        continue;
      }

      report.valid++;
      report.eligible++;

      // Determine subscription_activation_status
      let activationStatus = "pending";
      try {
        const Subscription = mongoose.model("Subscription");
        const existingSub = await Subscription.findOne({
          $or: [
            { _id: tx.subscriptionId },
            { purchaseReference: tx.razorpayPaymentId },
          ],
        }).lean();
        if (existingSub && existingSub.status === "active") {
          activationStatus = "activated";
        }
      } catch (e) {
        // Subscription model may not have subscriptionId field; leave as pending
      }

      if (DRY_RUN) {
        report.migrated.push({
          mongoId,
          razorpayOrderId: tx.razorpayOrderId,
          razorpayPaymentId: tx.razorpayPaymentId,
          amount: amountMinorUnits,
          currency: tx.currency || "INR",
          status: tx.status,
          subscription_activation_status: activationStatus,
          wouldMigrate: true,
        });
        continue;
      }

      // Actual migration: insert into NeonDB
      try {
        const result = await client.query(
          `INSERT INTO transactions (
            source_mongo_id, user_id, plan_id, subscription_id,
            amount_minor_units, currency, status, razorpay_order_id,
            razorpay_payment_id, paid_at, welcome_email_sent_at,
            subscription_activation_status, plan_snapshot, description, metadata,
            created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
          RETURNING id`,
          [
            mongoId,
            tx.userId.toString(),
            tx.planId.toString(),
            tx.subscriptionId ? tx.subscriptionId.toString() : null,
            amountMinorUnits,
            tx.currency || "INR",
            tx.status,
            tx.razorpayOrderId || null,
            tx.razorpayPaymentId || null,
            tx.paidAt || null,
            tx.welcomeEmailSentAt || null,
            activationStatus,
            tx.planSnapshot || null,
            tx.description || null,
            tx.metadata || {},
            tx.createdAt || new Date(),
            tx.updatedAt || new Date(),
          ]
        );

        const neonId = result.rows[0].id;
        report.migrated.push({
          mongoId,
          neonId,
          razorpayOrderId: tx.razorpayOrderId,
          razorpayPaymentId: tx.razorpayPaymentId,
          amount: amountMinorUnits,
          currency: tx.currency || "INR",
          status: tx.status,
          subscription_activation_status: activationStatus,
        });

        // Migrate refund record if present
        if (tx.refundId || tx.refundAmount || tx.refundStatus) {
          const refundIdempotencyKey = tx.refundId
            ? `legacy:${mongoId}:${tx.refundId}`
            : `legacy:${mongoId}:refund`;

          try {
            await client.query(
              `INSERT INTO refunds (
                transaction_id, razorpay_refund_id, idempotency_key,
                amount_minor_units, currency, status, reason,
                razorpay_payment_id, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [
                neonId,
                tx.refundId || null,
                refundIdempotencyKey,
                Number(tx.refundAmount) || 0,
                tx.currency || "INR",
                tx.refundStatus || "pending",
                tx.refundReason || null,
                tx.razorpayPaymentId || null,
                tx.refundedAt || new Date(),
                tx.updatedAt || new Date(),
              ]
            );
            report.refundsMigrated++;

            if (!tx.refundId) {
              report.refundsMissingRazorpayId.push({
                mongoId,
                razorpayPaymentId: tx.razorpayPaymentId,
                reason: "Historical refund record has no Razorpay refund ID; preserved with deterministic idempotency key",
              });
            }
          } catch (refundError) {
            report.failed.push({
              mongoId,
              reason: `Refund migration failed: ${refundError.message}`,
            });
          }
        }
      } catch (error) {
        report.failed.push({
          mongoId,
          reason: `Migration failed: ${error.message}`,
        });
      }
    }

    // Generate verification report
    console.log("\n" + "=".repeat(60));
    console.log("MIGRATION VERIFICATION REPORT");
    console.log("=".repeat(60));
    console.log(`Mode: ${DRY_RUN ? "DRY-RUN (no writes)" : "ACTUAL"}`);
    console.log(`Total MongoDB Transaction records: ${report.total}`);
    console.log(`Valid records: ${report.valid}`);
    console.log(`Eligible for migration: ${report.eligible}`);
    console.log(`Duplicate records: ${report.duplicates.length}`);
    console.log(`Missing fields: ${report.missingFields.length}`);
    console.log(`Invalid records: ${report.invalid.length}`);
    console.log(`Amount conversion differences: ${report.amountDifferences.length}`);
    console.log(`Migrated to NeonDB: ${report.migrated.length}`);
    console.log(`Verified (already exists, matches MongoDB): ${report.verified.length}`);
    console.log(`Mismatched (exists in NeonDB but differs): ${report.mismatched.length}`);
    console.log(`Failed: ${report.failed.length}`);
    console.log(`Refunds migrated: ${report.refundsMigrated}`);
    console.log(`Refunds verified (already exist, match): ${report.refundsVerified.length}`);
    console.log(`Refund mismatches: ${report.refundMismatches.length}`);
    console.log(`Refunds missing Razorpay refund ID: ${report.refundsMissingRazorpayId.length}`);
    console.log(`Refunds missing in NeonDB: ${report.refundsMissing.length}`);

    if (report.invalid.length > 0) {
      console.log("\n--- Invalid Records ---");
      report.invalid.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | Reasons: ${r.reasons.join(", ")}`);
      });
    }

    if (report.duplicates.length > 0) {
      console.log("\n--- Duplicate Records ---");
      report.duplicates.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | Reason: ${r.reason}`);
      });
    }

    if (report.failed.length > 0) {
      console.log("\n--- Failed Records ---");
      report.failed.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | Reason: ${r.reason}`);
      });
    }

    if (report.mismatched.length > 0) {
      console.log("\n--- Mismatched Records (NeonDB differs from MongoDB) ---");
      report.mismatched.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | NeonDB ID: ${r.neonId}`);
        r.mismatches.forEach((m) => console.log(`    - ${m}`));
      });
    }

    if (report.refundMismatches.length > 0) {
      console.log("\n--- Refund Mismatches ---");
      report.refundMismatches.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | NeonDB ID: ${r.neonId}`);
        r.mismatches.forEach((m) => console.log(`    - ${m}`));
      });
    }

    if (report.refundsMissing.length > 0) {
      console.log("\n--- Refunds Missing in NeonDB ---");
      report.refundsMissing.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | NeonDB ID: ${r.neonId} | Reason: ${r.reason}`);
      });
    }

    if (report.refundsMissingRazorpayId.length > 0) {
      console.log("\n--- Refunds Missing Razorpay Refund ID ---");
      report.refundsMissingRazorpayId.forEach((r) => {
        console.log(`  MongoID: ${r.mongoId} | PaymentID: ${r.razorpayPaymentId}`);
      });
    }

    if (!DRY_RUN) {
      // Verify totals
      const migratedCount = report.migrated.length + report.verified.length;
      const sourceAmountSum = transactions.reduce(
        (sum, tx) => sum + (Number(tx.amount) || 0),
        0
      );
      const migratedAmountSum = [...report.migrated, ...report.verified].reduce(
        (sum, r) => sum + (r.amount || 0),
        0
      );
      console.log("\n--- Amount Verification ---");
      console.log(`Total source payment amount: ${sourceAmountSum} minor units`);
      console.log(`Total migrated/verified payment amount: ${migratedAmountSum} minor units`);
      console.log(
        `Amounts match: ${sourceAmountSum === migratedAmountSum}`
      );
      const totalAccounted =
        report.migrated.length +
        report.verified.length +
        report.invalid.length +
        report.duplicates.length +
        report.failed.length +
        report.mismatched.length;
      console.log(
        `Records accounted for: ${totalAccounted} of ${report.total}`
      );
      console.log(
        `All records accounted: ${totalAccounted === report.total}`
      );
    }

    console.log("\n✅ Migration report complete");
    console.log(
      "MongoDB records remain intact as historical backup (not deleted)."
    );
  } catch (error) {
    console.error("❌ Migration utility failed:", error.message);
    process.exit(1);
  } finally {
    if (client) {
      client.release();
    }
    if (mongoConn) {
      await mongoose.disconnect();
    }
    await neonPool.end();
  }
};

migratePayments();
