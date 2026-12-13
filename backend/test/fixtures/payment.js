import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

export const paymentFixture = () => ({
  userId: new mongoose.Types.ObjectId(),
  paymentId: `pay_test_${randomUUID()}`,
  plan: {
    _id: new mongoose.Types.ObjectId(),
    name: "paid",
    displayName: "Test Pro",
    aiCalls: "unlimited",
    durationDays: 30,
    price: 999,
    currency: "INR",
  },
});
