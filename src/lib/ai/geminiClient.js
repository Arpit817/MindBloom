import { GoogleGenAI } from "@google/genai";

const DEFAULT_MODEL = "gemini-2.5-flash";

// Per-user sliding-window rate limiter (20 requests per hour)
const rateLimitMap = new Map();

export class AIConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "AIConfigError";
  }
}

export class AIRateLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = "AIRateLimitError";
  }
}

/**
 * Returns a configured GoogleGenAI client.
 * Throws AIConfigError when GEMINI_API_KEY is missing.
 */
export function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AIConfigError(
      "GEMINI_API_KEY is not configured. Add it to .env.local (and Vercel Environment Variables) to enable AI features."
    );
  }
  return new GoogleGenAI({ apiKey });
}

/**
 * Enforces a per-user sliding-window rate limit for AI endpoints.
 *
 * @param {string} userId
 * @param {number} maxRequests
 * @param {number} windowMs
 */
export function checkAiRateLimit(
  userId,
  maxRequests = 20,
  windowMs = 60 * 60 * 1000
) {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(userId) || []).filter(
    (ts) => now - ts < windowMs
  );

  if (timestamps.length >= maxRequests) {
    throw new AIRateLimitError(
      "Hourly AI generation limit reached. Please wait a bit before generating more."
    );
  }

  timestamps.push(now);
  rateLimitMap.set(userId, timestamps);
}

/**
 * Generates structured JSON using Gemini and validates it with a Zod schema.
 *
 * @param {object} params
 * @param {string | Array} params.contents - Text prompt or multimodal content parts
 * @param {object} params.responseJsonSchema - JSON Schema for Gemini structured output
 * @param {import("zod").ZodTypeAny} params.zodSchema - Zod schema to validate parsed output
 * @param {string} [params.model] - Gemini model name
 */
export async function generateStructuredJson({
  contents,
  responseJsonSchema,
  zodSchema,
  model = DEFAULT_MODEL,
}) {
  const ai = getGeminiClient();

  const response = await ai.models.generateContent({
    model,
    contents,
    config: {
      responseMimeType: "application/json",
      responseJsonSchema,
      temperature: 0.4,
    },
  });

  const rawText = response.text;
  if (!rawText) {
    throw new Error("AI returned an empty response.");
  }

  const parsed = JSON.parse(rawText);
  return zodSchema.parse(parsed);
}
