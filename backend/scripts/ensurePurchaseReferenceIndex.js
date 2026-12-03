import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import "../src/models/Subscription.js";

const MONGO_URI = process.env.MONGO_URI;
const APPLY = process.argv.includes("--apply");

if (!MONGO_URI) {
  console.error("❌ MONGO_URI is not set");
  process.exit(1);
}

const ensurePurchaseReferenceIndex = async () => {
  await mongoose.connect(MONGO_URI);
  console.log("✅ Connected to MongoDB");

  const Subscription = mongoose.model("Subscription");

  // Step 1: Find all non-empty purchaseReference values and check for duplicates
  const allSubs = await Subscription.find({
    purchaseReference: { $type: "string", $gt: "" },
  }).lean();

  console.log(
    `📊 Found ${allSubs.length} subscriptions with non-empty purchaseReference`
  );

  // Group by purchaseReference to find duplicates
  const refCounts = new Map();
  for (const sub of allSubs) {
    const ref = sub.purchaseReference;
    refCounts.set(ref, (refCounts.get(ref) || 0) + 1);
  }

  const duplicates = [];
  for (const [ref, count] of refCounts) {
    if (count > 1) {
      duplicates.push({ purchaseReference: ref, count });
    }
  }

  if (duplicates.length > 0) {
    console.error("\n❌ Duplicate purchaseReference values detected:");
    duplicates.forEach((d) => {
      console.error(`   - ${d.purchaseReference}: ${d.count} subscriptions`);
    });
    console.error(
      "\nCannot create unique index until duplicates are resolved manually."
    );
    console.error(
      "Do not delete or arbitrarily modify subscriptions - resolve duplicates first.\n"
    );
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log("✅ No duplicate purchaseReference values found");

  if (!APPLY) {
    console.log("Dry run only. Pass --apply to normalize empty references and create the unique index.");
    await mongoose.disconnect();
    return;
  }

  // Step 2: Normalize empty strings to null
  const emptyStringSubs = await Subscription.find({
    purchaseReference: "",
  }).lean();

  if (emptyStringSubs.length > 0) {
    console.log(
      `🔧 Normalizing ${emptyStringSubs.length} empty-string purchaseReference values to null`
    );
    for (const sub of emptyStringSubs) {
      await Subscription.updateOne(
        { _id: sub._id },
        { $set: { purchaseReference: null } }
      );
    }
    console.log("✅ Empty strings normalized to null");
  } else {
    console.log("✅ No empty-string purchaseReference values to normalize");
  }

  // Step 3: Verify no null/empty conflicts remain
  const finalCheck = await Subscription.find({
    purchaseReference: { $type: "string" },
  }).lean();
  const finalRefCounts = new Map();
  for (const sub of finalCheck) {
    const ref = sub.purchaseReference;
    finalRefCounts.set(ref, (finalRefCounts.get(ref) || 0) + 1);
  }
  const finalDuplicates = [];
  for (const [ref, count] of finalRefCounts) {
    if (count > 1) {
      finalDuplicates.push({ purchaseReference: ref, count });
    }
  }
  if (finalDuplicates.length > 0) {
    console.error("\n❌ Duplicates still exist after normalization:");
    finalDuplicates.forEach((d) => {
      console.error(`   - ${d.purchaseReference}: ${d.count} subscriptions`);
    });
    await mongoose.disconnect();
    process.exit(1);
  }

  // Step 4: Create partial unique index on purchaseReference for non-empty strings only
  try {
    await Subscription.collection.createIndex(
      { purchaseReference: 1 },
      {
        unique: true,
        partialFilterExpression: {
          purchaseReference: { $type: "string" },
        },
        name: "purchaseReference_partial_unique",
      }
    );
    console.log(
      "✅ Created partial unique index on Subscription.purchaseReference (non-empty strings only)"
    );
  } catch (error) {
    if (error.code === 86 || error.message.includes("already exists")) {
      console.log("✅ Partial unique index already exists");
    } else {
      throw error;
    }
  }

  // Step 5: Verify index exists
  const indexes = await Subscription.collection.indexes();
  const purchaseRefIndex = indexes.find(
    (idx) => idx.name === "purchaseReference_partial_unique"
  );
  if (purchaseRefIndex) {
    console.log("✅ Index verified:", JSON.stringify(purchaseRefIndex));
  } else {
    console.error("❌ Index verification failed - index not found");
    await mongoose.disconnect();
    process.exit(1);
  }

  // Step 6: Verify manual subscriptions with null references are unaffected
  const nullRefSubs = await Subscription.find({
    $or: [{ purchaseReference: null }, { purchaseReference: { $exists: false } }],
  }).lean();
  console.log(
    `📊 Subscriptions with null/missing purchaseReference: ${nullRefSubs.length} (unaffected by unique index)`
  );

  await mongoose.disconnect();
  console.log("\n✅ Subscription purchaseReference index setup complete");
};

ensurePurchaseReferenceIndex().catch((error) => {
  console.error("❌ Index setup failed:", error.message);
  process.exit(1);
});
