import mongoose from "mongoose";

const genAISettingSchema = new mongoose.Schema({
  _id: { type: String, default: "global" },
  provider: { type: String, enum: ["openai", "groq"], required: true, default: "openai" },
}, { timestamps: true });

export default mongoose.model("GenAISetting", genAISettingSchema);
