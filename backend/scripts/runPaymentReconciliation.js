import "dotenv/config";
import mongoose from "mongoose";
import { closePool } from "../src/db/neon.js";
import { runPaymentReconciliation } from "../src/jobs/paymentReconciliation.js";

try {
  await mongoose.connect(process.env.MONGO_URI);
  const result = await runPaymentReconciliation();
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`Payment reconciliation failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect().catch(() => {});
  await closePool().catch(() => {});
}
