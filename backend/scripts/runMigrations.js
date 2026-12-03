import "dotenv/config";
import migrateRunner from "node-pg-migrate";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATABASE_URL = process.env.NEON_DATABASE_URL_DIRECT;
const MIGRATIONS_DIR = path.join(__dirname, "..", "migrations");

if (!DATABASE_URL) {
  console.error("❌ NEON_DATABASE_URL_DIRECT is not set");
  process.exit(1);
}

const runMigrations = async () => {
  try {
    await migrateRunner({
      databaseUrl: DATABASE_URL,
      dir: MIGRATIONS_DIR,
      direction: "up",
      checkOrder: true,
    });
    console.log("✅ All pending migrations executed successfully");
  } catch (error) {
    console.error("❌ Migration failed:", error.message);
    process.exit(1);
  }
};

runMigrations();
