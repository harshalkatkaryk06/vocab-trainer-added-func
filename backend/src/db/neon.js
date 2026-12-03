import { Pool } from "pg";
import logger from "../config/logger.js";

const paymentTestUrl = process.env.PAYMENT_TEST_DATABASE_URL;
let isLocalPaymentTest = false;
try {
  const testUrl = new URL(paymentTestUrl);
  isLocalPaymentTest =
    paymentTestUrl === process.env.NEON_DATABASE_URL &&
    ["localhost", "127.0.0.1", "::1"].includes(testUrl.hostname) &&
    testUrl.pathname.toLowerCase().includes("test");
} catch {
  // Production pool configuration below always requires SSL.
}

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "08006",
  "57P01",
  "57P03",
]);

const pool = new Pool({
  connectionString: process.env.NEON_DATABASE_URL,
  ssl: isLocalPaymentTest ? false : { rejectUnauthorized: true },
  // Keep per-process usage bounded; Neon pooled URLs are intended for runtime.
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on("connect", () => {
  logger.debug("NeonDB pool: new client connected");
});

pool.on("error", (err) => {
  logger.error("NeonDB pool idle client error:", err.message);
});

export const query = async (text, params) => {
  const start = Date.now();
  const canRetry =
    /^\s*SELECT\b/i.test(text) &&
    !/\bFOR\s+(UPDATE|SHARE)\b/i.test(text) &&
    !/\b(nextval|setval|pg_advisory_)/i.test(text);

  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await pool.query(text, params);
      const duration = Date.now() - start;
      logger.debug("NeonDB query executed", { duration: `${duration}ms` });
      return res;
    } catch (error) {
      if (!canRetry || attempt >= 2 || !RETRYABLE_CODES.has(error.code)) {
        logger.error("NeonDB query failed:", error.message);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * 2 ** attempt));
    }
  }
};

export const getClient = async () => {
  const client = await pool.connect();
  const release = client.release;
  client.release = () => {
    release();
  };
  return client;
};

export const healthCheck = async () => {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (error) {
    logger.error("NeonDB health check failed:", error.message);
    return false;
  }
};

export const closePool = async () => {
  await pool.end();
  logger.info("NeonDB pool closed");
};

export default { query, getClient, healthCheck, closePool };
