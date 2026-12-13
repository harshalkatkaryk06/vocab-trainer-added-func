import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { validate } from "../src/validation/schemas.js";
import { validateEnv } from "../src/config/env.js";

test("validation passes normalized, unknown-key-stripped Zod output to the handler", async () => {
  const middleware = validate(z.object({
    body: z.object({ email: z.string().trim().toLowerCase().email() }),
    params: z.object({ id: z.string().trim() }),
    query: z.object({ page: z.coerce.number().int().positive() }),
  }));
  const req = {
    body: { email: "  READER@EXAMPLE.INVALID ", isAdmin: true },
    params: { id: "  abc  " },
    query: { page: "2" },
  };
  let passed = false;
  let responseCode;
  const res = { status(code) { responseCode = code; return this; }, json(value) { this.body = value; return this; } };
  middleware(req, res, () => { passed = true; });

  assert.equal(passed, true);
  assert.equal(responseCode, undefined);
  assert.deepEqual(req.body, { email: "reader@example.invalid" });
  assert.deepEqual(req.params, { id: "abc" });
  assert.deepEqual(req.query, { page: 2 });
});

test("production environment validation requires a production CORS origin and valid port", () => {
  const names = [
    "NODE_ENV", "PORT", "MONGO_URI", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET",
    "GOOGLE_CLIENT_ID", "OPENAI_API_KEY", "GROQ_API_KEY", "BREVO_API_KEY", "BREVO_SENDER_EMAIL",
    "CLIENT_URL", "PROD_CLIENT_URL", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET",
    "RAZORPAY_WEBHOOK_SECRET",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    NODE_ENV: "production",
    PORT: "70000",
    MONGO_URI: "mongodb://localhost/vocabtrainer",
    JWT_ACCESS_SECRET: "access-secret",
    JWT_REFRESH_SECRET: "refresh-secret",
    GOOGLE_CLIENT_ID: "client-id",
    OPENAI_API_KEY: "openai-key",
    BREVO_API_KEY: "brevo-key",
    BREVO_SENDER_EMAIL: "sender@example.invalid",
    CLIENT_URL: "https://app.example.invalid",
    PROD_CLIENT_URL: "",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "razorpay-secret",
    RAZORPAY_WEBHOOK_SECRET: "webhook-secret",
  });

  try {
    assert.throws(validateEnv, /PROD_CLIENT_URL.*PORT/);
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test("runtime requires the payment database but not its migration-only direct URL", () => {
  const names = [
    "NODE_ENV", "PORT", "MONGO_URI", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET",
    "GOOGLE_CLIENT_ID", "BREVO_API_KEY", "BREVO_SENDER_EMAIL",
    "CLIENT_URL", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET",
    "NEON_DATABASE_URL", "NEON_DATABASE_URL_DIRECT",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    NODE_ENV: "development",
    PORT: "4000",
    MONGO_URI: "mongodb://localhost/vocabtrainer",
    JWT_ACCESS_SECRET: "access-secret",
    JWT_REFRESH_SECRET: "refresh-secret",
    GOOGLE_CLIENT_ID: "client-id",
    OPENAI_API_KEY: "openai-key",
    BREVO_API_KEY: "brevo-key",
    BREVO_SENDER_EMAIL: "sender@example.invalid",
    CLIENT_URL: "http://localhost:5173",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "razorpay-secret",
    RAZORPAY_WEBHOOK_SECRET: "webhook-secret",
    NEON_DATABASE_URL: "postgresql://db.example.invalid/vocabtrainer",
  });
  delete process.env.NEON_DATABASE_URL_DIRECT;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GROQ_API_KEY;

  try {
    assert.equal(validateEnv().NEON_DATABASE_URL_DIRECT, "");
    delete process.env.NEON_DATABASE_URL;
    assert.throws(validateEnv, /NEON_DATABASE_URL/);
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test("webhook secret is optional only in development", () => {
  const names = [
    "NODE_ENV", "PORT", "MONGO_URI", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET",
    "GOOGLE_CLIENT_ID", "BREVO_API_KEY", "BREVO_SENDER_EMAIL",
    "CLIENT_URL", "PROD_CLIENT_URL", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET",
    "RAZORPAY_WEBHOOK_SECRET", "NEON_DATABASE_URL", "NEON_DATABASE_URL_DIRECT",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    NODE_ENV: "development",
    PORT: "4000",
    MONGO_URI: "mongodb://localhost/vocabtrainer",
    JWT_ACCESS_SECRET: "access-secret",
    JWT_REFRESH_SECRET: "refresh-secret",
    GOOGLE_CLIENT_ID: "client-id",
    OPENAI_API_KEY: "openai-key",
    BREVO_API_KEY: "brevo-key",
    BREVO_SENDER_EMAIL: "sender@example.invalid",
    CLIENT_URL: "http://localhost:5173",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "razorpay-secret",
    NEON_DATABASE_URL: "postgresql://db.example.invalid/vocabtrainer",
    NEON_DATABASE_URL_DIRECT: "postgresql://db.example.invalid/vocabtrainer",
  });
  delete process.env.RAZORPAY_WEBHOOK_SECRET;

  try {
    assert.doesNotThrow(validateEnv);
    process.env.NODE_ENV = "test";
    assert.throws(validateEnv, /RAZORPAY_WEBHOOK_SECRET/);
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});
