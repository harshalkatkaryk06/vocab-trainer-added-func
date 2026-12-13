import OpenAI from "openai";
import GenAISetting from "../models/GenAISetting.js";
import { ApiError } from "../utils/ApiError.js";

const SETTING_ID = "global";
const PROVIDERS = new Set(["openai", "groq"]);
let openAIClient;
let groqClient;
const requireProviderKey = (provider) => {
  const name = provider === "openai" ? "OpenAI" : "Groq";
  const key = (provider === "openai" ? process.env.OPENAI_API_KEY : process.env.GROQ_API_KEY)?.trim();
  if (!key || key.includes("your_") || key.includes("_here")) {
    throw new ApiError(`${name} credentials are not configured.`, 503);
  }
  return key;
};

export const getGenAISetting = async () => {
  try {
    return await GenAISetting.findOneAndUpdate(
      { _id: SETTING_ID },
      { $setOnInsert: { provider: "openai" } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    ).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    const setting = await GenAISetting.findById(SETTING_ID).lean();
    if (!setting) throw error;
    return setting;
  }
};

export const setGenAIProvider = async (provider) => {
  if (!PROVIDERS.has(provider)) throw new ApiError("Provider must be 'openai' or 'groq'.", 400);
  requireProviderKey(provider);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await getGenAISetting();
    if (current.provider === provider) return { previousProvider: provider, provider, changed: false };
    const updated = await GenAISetting.findOneAndUpdate(
      { _id: SETTING_ID, provider: current.provider },
      { $set: { provider } },
      { new: true, runValidators: true }
    ).lean();
    if (updated) return { previousProvider: current.provider, provider: updated.provider, changed: true };
  }
  throw new ApiError("Provider setting changed concurrently. Please retry.", 409);
};

export const getGenAIClient = async () => {
  const { provider } = await getGenAISetting();
  if (!PROVIDERS.has(provider)) throw new ApiError("The stored AI provider setting is invalid.", 503);
  const isOpenAI = provider === "openai";
  const apiKey = requireProviderKey(provider);
  let client = isOpenAI ? openAIClient : groqClient;
  if (!client) {
    client = new OpenAI({
      apiKey,
      ...(isOpenAI ? {} : { baseURL: "https://api.groq.com/openai/v1" }),
    });
    if (isOpenAI) openAIClient = client;
    else groqClient = client;
  }
  const model = isOpenAI
    ? (process.env.OPENAI_MODEL || "gpt-4o-mini")
    : (process.env.GROQ_MODEL || "qwen/qwen3.8-27b");
  return { client, model, provider };
};
