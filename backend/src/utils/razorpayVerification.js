import crypto from "node:crypto";

const timingSafeHexEqual = (expected, supplied) => {
  if (
    typeof supplied !== "string" ||
    expected.length !== supplied.length ||
    !/^[a-f0-9]+$/i.test(supplied)
  ) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
};

export const verifyPaymentSignature = (orderId, paymentId, signature, secret) => {
  if (![orderId, paymentId, signature, secret].every((value) => typeof value === "string" && value)) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  return timingSafeHexEqual(expected, signature);
};

export const verifyWebhookSignature = (rawBody, signature, secret) => {
  if (!Buffer.isBuffer(rawBody) || typeof signature !== "string" || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeHexEqual(expected, signature);
};

export const matchesCapturedPayment = (payment, transaction) =>
  Boolean(
    payment &&
      payment.id &&
      payment.id === transaction.razorpayPaymentId &&
      payment.order_id === transaction.razorpayOrderId &&
      payment.status === "captured" &&
      Number(payment.amount) === Number(transaction.amount) &&
      payment.currency === transaction.currency
  );
