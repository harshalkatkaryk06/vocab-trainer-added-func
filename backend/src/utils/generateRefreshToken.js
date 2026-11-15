import jwt from "jsonwebtoken";

const generateRefreshToken = (user, sessionId) => {
  return jwt.sign(
    {
      userId: user._id,
      sessionId,
    },
    process.env.JWT_REFRESH_SECRET,
    {
      expiresIn: process.env.REFRESH_TOKEN_EXPIRY,
    }
  );
};

export default generateRefreshToken;