import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertSafeTestDatabaseUri } from "./testDatabaseSafety.js";

if (process.env.MONGO_URI) {
  try {
    assertSafeTestDatabaseUri(process.env.MONGO_URI);
  } catch {
    console.error("Refusing to run tests: MONGO_URI must point to the dedicated local test database");
    process.exit(1);
  }
}

if (process.env.TEST_MONGO_URI) {
  console.error("Refusing to run tests: external MongoDB URIs are disabled; tests use an ephemeral database");
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [
    "--test",
    "database-safety.test.js",
    "payment-invariants.test.js",
    "payment-http.test.js",
    "core-workflows.test.js",
    "validation.test.js",
  ],
  {
    stdio: "inherit",
    cwd: join(process.cwd(), "test"),
    env: {
      ...process.env,
      NODE_ENV: "test",
      MONGO_URI: "mongodb://127.0.0.1:27017/vocabtrainer_test",
      TEST_MONGO_URI: "",
      JWT_ACCESS_SECRET: "vocabtrainer-test-access-secret",
      JWT_REFRESH_SECRET: "vocabtrainer-test-refresh-secret",
      ACCESS_TOKEN_EXPIRY: "15m",
      REFRESH_TOKEN_EXPIRY: "7d",
      REFRESH_COOKIE_NAME: "refreshToken",
      GOOGLE_CLIENT_ID: "vocabtrainer-test-client",
      OPENAI_API_KEY: "vocabtrainer-test-openai-key",
      BREVO_API_KEY: "vocabtrainer-test-brevo-key",
      BREVO_SENDER_EMAIL: "test@example.invalid",
      CLIENT_URL: "http://127.0.0.1:5173",
      RAZORPAY_KEY_ID: "rzp_test_key",
      RAZORPAY_KEY_SECRET: "vocabtrainer-test-razorpay-secret",
      RAZORPAY_WEBHOOK_SECRET: "vocabtrainer-test-webhook-secret",
      DOTENV_CONFIG_PATH: join(tmpdir(), `vocabtrainer-test-${process.pid}.env`),
      DOTENV_CONFIG_QUIET: "true",
    },
  },
);

if (result.error) throw result.error;
process.exit(result.status ?? 1);

