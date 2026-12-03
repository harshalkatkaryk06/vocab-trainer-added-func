import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import Plan from "../src/models/Plan.js";

const APPLY = process.argv.includes("--apply");
const ACCEPT_ROUNDING = process.argv.includes("--accept-rounding");

const convertPrice = (value) => {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!match) return { error: "not a plain non-negative decimal value" };

  const fraction = match[2] || "";
  const scale = 10n ** BigInt(fraction.length);
  const exactMinorNumerator =
    BigInt(match[1]) * 100n * scale + BigInt(fraction || "0") * 100n;
  const minorUnits = (exactMinorNumerator + scale / 2n) / scale;
  if (minorUnits > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { error: "price exceeds the safe integer range" };
  }
  const roundingNumerator = minorUnits * scale - exactMinorNumerator;
  const roundingDifference = roundingNumerator === 0n
    ? null
    : `${roundingNumerator}/${scale} minor units`;
  return { minorUnits: Number(minorUnits), roundingDifference };
};

const main = async () => {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not set");
  await mongoose.connect(process.env.MONGO_URI);

  const plans = await Plan.find({}).lean();
  const findings = plans.map((plan) => ({
    plan,
    converted: convertPrice(plan.price ?? 0),
  }));
  let hasErrors = false;
  let hasRounding = false;
  let hasMismatches = false;

  for (const { plan, converted } of findings) {
    if (converted.error) {
      hasErrors = true;
      console.log(`${plan._id}: price=${plan.price}; ERROR ${converted.error}`);
      continue;
    }
    if (converted.roundingDifference) hasRounding = true;
    if (
      plan.priceMinorUnits !== null &&
      plan.priceMinorUnits !== undefined &&
      plan.priceMinorUnits !== converted.minorUnits
    ) {
      hasMismatches = true;
    }
    console.log(
      `${plan._id}: price=${plan.price} ${plan.currency}; ` +
      `priceMinorUnits=${converted.minorUnits}; ` +
      `roundingDifference=${converted.roundingDifference || "none"}; ` +
      `existing=${plan.priceMinorUnits ?? "unset"}`
    );
  }

  console.log(`Plans found: ${plans.length}; mode: ${APPLY ? "APPLY" : "DRY RUN"}`);
  if (!APPLY || hasErrors || hasMismatches || (hasRounding && !ACCEPT_ROUNDING)) {
    if (APPLY && hasRounding && !ACCEPT_ROUNDING) {
      console.log("No changes made: review rounding findings, then pass --accept-rounding if approved.");
    }
    if (APPLY && hasErrors) console.log("No changes made: resolve invalid prices first.");
    if (APPLY && hasMismatches) console.log("No changes made: existing priceMinorUnits values conflict with source prices.");
    return;
  }

  for (const { plan, converted } of findings) {
    if (plan.priceMinorUnits === converted.minorUnits) continue;
    if (plan.priceMinorUnits !== null && plan.priceMinorUnits !== undefined) {
      console.log(`${plan._id}: existing priceMinorUnits differs; left unchanged.`);
      continue;
    }
    await Plan.updateOne(
      { _id: plan._id, $or: [{ priceMinorUnits: null }, { priceMinorUnits: { $exists: false } }] },
      { $set: { priceMinorUnits: converted.minorUnits } }
    );
  }
  console.log("Plan price migration complete. Display prices were preserved.");
};

main()
  .catch((error) => {
    console.error(`Plan price migration failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
