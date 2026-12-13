import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";

const generateRefreshToken = (user, sessionId) => {
  return jwt.sign(
    {
      userId: user._id,
      sessionId,
      tokenId: randomUUID(),
    },
    process.env.JWT_REFRESH_SECRET,
    {
      expiresIn: process.env.REFRESH_TOKEN_EXPIRY,
    }
  );
};

export default generateRefreshToken;
