import { createHmac, timingSafeEqual } from "node:crypto";

const matchesHmac = (message, signature, secret) => {
  if (
    !Buffer.isBuffer(message) && typeof message !== "string" ||
    typeof signature !== "string" ||
    !/^[\da-f]{64}$/i.test(signature) ||
    typeof secret !== "string" ||
    !secret
  ) {
    return false;
  }

  const expected = createHmac("sha256", secret).update(message).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
};

export const verifyCheckoutSignature = (
  orderId,
  paymentId,
  signature,
  secret
) => matchesHmac(`${orderId}|${paymentId}`, signature, secret);

export const verifyWebhookSignature = (rawBody, signature, secret) =>
  matchesHmac(rawBody, signature, secret);
