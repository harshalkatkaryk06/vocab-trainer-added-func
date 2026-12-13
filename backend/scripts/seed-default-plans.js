import "dotenv/config";
import { pathToFileURL } from "node:url";
import connectDB from "../src/config/db.js";
import { validateEnv } from "../src/config/env.js";
import mongoose from "mongoose";
import Plan from "../src/models/Plan.js";

const DEFAULT_PLANS = [
  {
    name: "free",
    displayName: "Free",
    description: "Limited AI calls per day.",
    aiCalls: 2,
    durationDays: null,
    price: 0,
    currency: "USD",
    isActive: true,
    isPublic: true,
    sortOrder: 0,
  },
  {
    name: "paid",
    displayName: "Pro",
    description: "Unlimited AI calls with an active subscription.",
    aiCalls: "unlimited",
    durationDays: 30,
    price: 9.99,
    currency: "USD",
    isActive: true,
    isPublic: true,
    sortOrder: 1,
  },
];

export const seedDefaultPlans = async () => {
  const results = [];
  for (const plan of DEFAULT_PLANS) {
    const existing = await Plan.findOne({ name: plan.name });
    if (existing) {
      results.push({ name: plan.name, created: false });
      continue;
    }
    await Plan.create(plan);
    results.push({ name: plan.name, created: true });
  }
  return results;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    validateEnv();
    await connectDB();
    const results = await seedDefaultPlans();
    console.info(`Default plan seed complete: ${results.map(({ name, created }) => `${name} ${created ? "created" : "preserved"}`).join(", ")}`);
  } catch (error) {
    console.error(`Default plan seed failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
