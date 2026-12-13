export const createRazorpayRefund = async ({
  paymentId,
  idempotencyKey,
  amount,
  receipt,
  notes,
}) => {
  const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = process.env;
  if (!keyId || !keySecret) throw new Error("Razorpay refund credentials are not configured");

  const response = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        "Content-Type": "application/json",
        "X-Refund-Idempotency": idempotencyKey,
      },
      body: JSON.stringify({ amount, speed: "normal", receipt, notes }),
    }
  );

  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const gatewayError = result?.error || {};
    const description = gatewayError.description || gatewayError.reason || gatewayError.code;
    const error = new Error(
      description
        ? `Razorpay refund request failed (${response.status}): ${description}`
        : `Razorpay refund request failed (${response.status})`
    );
    error.statusCode = response.status;
    error.gatewayCode = gatewayError.code;
    throw error;
  }
  return result;
};
