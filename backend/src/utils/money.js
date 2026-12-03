export const toMinorUnits = (amount) => {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(amount).trim());
  if (!match) throw new Error("Price must have no more than two decimal places");

  const minorUnits = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0"));
  if (minorUnits > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Price exceeds the supported range");
  }
  return Number(minorUnits);
};
