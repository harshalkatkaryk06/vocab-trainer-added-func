export const severityColor = (severity) => {
  switch (severity) {
    case "CRITICAL":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "WARNING":
      return "text-[#f59e0b] bg-[#f59e0b]/10 border-[#f59e0b]/20";
    default:
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
  }
};
