import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth/jwt";
import {
  AIConfigError,
  AIRateLimitError,
  checkAiRateLimit,
  generateStructuredJson,
} from "@/lib/ai/geminiClient";

const requestSchema = z.object({
  questionText: z.string().min(1).max(500),
  expectedAnswer: z.string().min(1).max(4000),
  userAnswer: z.string().min(1).max(2000),
});

const evaluationZodSchema = z.object({
  score: z.number().int().min(0).max(100),
  feedback: z.string().min(3).max(400),
  missingConcepts: z.array(z.string().min(1).max(120)).max(3),
  suggestedRating: z.enum(["forgot", "partial", "remembered"]),
});

const evaluationJsonSchema = {
  type: "object",
  properties: {
    score: {
      type: "integer",
      description: "Semantic accuracy score from 0 to 100.",
    },
    feedback: {
      type: "string",
      description: "Concise 1-2 sentence constructive feedback for the student.",
    },
    missingConcepts: {
      type: "array",
      items: { type: "string" },
      description: "Up to 3 key concepts the student missed (empty if complete).",
    },
    suggestedRating: {
      type: "string",
      enum: ["forgot", "partial", "remembered"],
      description:
        "forgot (<40%), partial (40-74%), or remembered (75-100%).",
    },
  },
  required: ["score", "feedback", "missingConcepts", "suggestedRating"],
};

/**
 * POST /api/ai/evaluate-answer
 * Semantically evaluates a student's typed active-recall answer against the expected answer.
 */
export async function POST(req) {
  try {
    const session = await getSessionUser();
    if (!session) {
      return NextResponse.json(
        { success: false, message: "Not authenticated." },
        { status: 401 }
      );
    }

    checkAiRateLimit(`${session.userId}:eval`, 40);

    const body = await req.json();
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, message: "Please enter an answer to evaluate." },
        { status: 400 }
      );
    }

    const { questionText, expectedAnswer, userAnswer } = parsed.data;

    const prompt = `You are a supportive active-recall tutor grading a student's memory recall.
Compare the student's answer semantically against the expected answer. Focus on conceptual understanding rather than exact wording.

Question: ${questionText}
Expected Answer: ${expectedAnswer}
Student's Answer: ${userAnswer}

Scoring & rating rules:
- 75-100%: Core concepts are accurate -> suggestedRating: "remembered"
- 40-74%: Partially right or missing important details -> suggestedRating: "partial"
- 0-39%: Incorrect, blank, or misses the main concept -> suggestedRating: "forgot"
Keep feedback encouraging, concise (1-2 sentences), and list up to 3 short missing concepts if any.`;

    const evaluation = await generateStructuredJson({
      contents: prompt,
      responseJsonSchema: evaluationJsonSchema,
      zodSchema: evaluationZodSchema,
    });

    return NextResponse.json({
      success: true,
      evaluation,
    });
  } catch (error) {
    if (error instanceof AIConfigError) {
      return NextResponse.json(
        { success: false, message: error.message },
        { status: 503 }
      );
    }
    if (error instanceof AIRateLimitError) {
      return NextResponse.json(
        { success: false, message: error.message },
        { status: 429 }
      );
    }
    console.error("[POST /api/ai/evaluate-answer]", error);
    return NextResponse.json(
      { success: false, message: "Failed to evaluate answer with AI." },
      { status: 500 }
    );
  }
}
