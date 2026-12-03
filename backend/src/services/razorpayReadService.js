const isRetryableReadError = (error) => {
  const status = Number(error?.statusCode || error?.status);
  return (
    status === 408 ||
    status === 429 ||
    status >= 500 ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND"].includes(error?.code)
  );
};

export const retryRazorpayRead = async (
  read,
  { attempts = 3, baseDelayMs = 200, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}
) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt + 1 >= attempts || !isRetryableReadError(error)) throw error;
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
};
