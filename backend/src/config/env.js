/**
 * Validates required environment variables at startup.
 * Fails fast with clear messages if any required variable is missing or invalid.
 * Never logs secret values.
 */

const requiredString = (name) => {
  const value = process.env[name];
  if (!value || value.includes("your_") || value.includes("_here")) {
    throw new Error(
      `Missing or placeholder environment variable: ${name}. Set it in .env (see .env.example).`
    );
  }
  return value;
};

const optionalString = (name, fallback = "") => {
  return process.env[name] || fallback;
};

const validateEnv = () => {
  const errors = [];
  const nodeEnv = process.env.NODE_ENV || "development";
  if (!["development", "test", "production"].includes(nodeEnv)) {
    errors.push("NODE_ENV must be development, test, or production");
  }

  // Required secrets / config (must be real values, not placeholders).
  // These are required for the application to start at all.
  const required = [
    "MONGO_URI",
    "JWT_ACCESS_SECRET",
    "JWT_REFRESH_SECRET",
    "GOOGLE_CLIENT_ID",
    "BREVO_API_KEY",
    "BREVO_SENDER_EMAIL",
    "CLIENT_URL",
    "NEON_DATABASE_URL",
    "RAZORPAY_KEY_ID",
    "RAZORPAY_KEY_SECRET",
  ];

  if (nodeEnv !== "development") required.push("RAZORPAY_WEBHOOK_SECRET");
  if (nodeEnv === "production") required.push("PROD_CLIENT_URL");

  for (const name of required) {
    try {
      requiredString(name);
    } catch (err) {
      errors.push(err.message);
    }
  }

  // Validate MongoDB URI shape.
  const mongoUri = process.env.MONGO_URI;
  if (
    mongoUri &&
    !mongoUri.startsWith("mongodb://") &&
    !mongoUri.startsWith("mongodb+srv://")
  ) {
    errors.push(
      "MONGO_URI must start with 'mongodb://' or 'mongodb+srv://'"
    );
  }

  // Validate CORS origins are set.
  if (!process.env.CLIENT_URL) {
    errors.push("CLIENT_URL is required");
  }

  for (const name of ["CLIENT_URL", ...(nodeEnv === "production" ? ["PROD_CLIENT_URL"] : [])]) {
    const value = process.env[name];
    if (value) {
      try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.origin !== value.replace(/\/$/, "")) {
          errors.push(`${name} must be an HTTP(S) origin without a path`);
        }
      } catch {
        errors.push(`${name} must be a valid HTTP(S) origin`);
      }
    }
  }

  if (process.env.PORT !== undefined) {
    const port = Number(process.env.PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push("PORT must be an integer between 1 and 65535");
    }
  }

  if (errors.length > 0) {
    throw new Error(`Environment validation failed: ${errors.join("; ")}. See .env.example for required values.`);
  }

  return {
    NODE_ENV: nodeEnv,
    PORT: optionalString("PORT", "4000"),
    MONGO_URI: process.env.MONGO_URI,
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
    ACCESS_TOKEN_EXPIRY: optionalString("ACCESS_TOKEN_EXPIRY", "15m"),
    REFRESH_TOKEN_EXPIRY: optionalString("REFRESH_TOKEN_EXPIRY", "7d"),
    REFRESH_COOKIE_NAME: optionalString("REFRESH_COOKIE_NAME", "refreshToken"),
    BCRYPT_SALT_ROUNDS: optionalString("BCRYPT_SALT_ROUNDS", "12"),
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    CLIENT_URL: process.env.CLIENT_URL,
    PROD_CLIENT_URL: optionalString("PROD_CLIENT_URL"),
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    BREVO_SENDER_EMAIL: process.env.BREVO_SENDER_EMAIL,
    BREVO_SENDER_NAME: optionalString("BREVO_SENDER_NAME", "VocabTrainer"),
    OPENAI_API_KEY: optionalString("OPENAI_API_KEY"),
    OPENAI_MODEL: optionalString("OPENAI_MODEL", "gpt-4o-mini"),
    GROQ_API_KEY: optionalString("GROQ_API_KEY"),
    GROQ_MODEL: optionalString("GROQ_MODEL", "qwen/qwen3.8-27b"),
    UNLIMITED_EMAILS: optionalString(
      "UNLIMITED_EMAILS",
      "harshalkatkar76@gmail.com"
    ),
    SUPER_ADMIN_EMAIL: optionalString(
      "SUPER_ADMIN_EMAIL",
      "harshalkatkar76@gmail.com"
    ),
    LOG_LEVEL: optionalString("LOG_LEVEL"),
    NEON_DATABASE_URL: process.env.NEON_DATABASE_URL,
    NEON_DATABASE_URL_DIRECT: optionalString("NEON_DATABASE_URL_DIRECT"),
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
  };
};

export { validateEnv };
