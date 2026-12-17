import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth/jwt";
import connectDB from "@/lib/db/mongodb";
import { Note, NoteImage, Question } from "@/models";
import { getS3ObjectBase64 } from "@/lib/s3/s3Client";
import {
  AIConfigError,
  AIRateLimitError,
  checkAiRateLimit,
  generateStructuredJson,
} from "@/lib/ai/geminiClient";

const MAX_QUESTIONS_PER_NOTE = 10;
const MAX_IMAGES_FOR_AI = 3;

const requestSchema = z.object({
  noteId: z.string().min(1),
  count: z.number().int().min(1).max(6).optional().default(4),
});

const cardsResponseZodSchema = z.object({
  cards: z
    .array(
      z.object({
        questionText: z.string().min(5).max(300),
        answerText: z.string().min(2).max(600),
      })
    )
    .min(1)
    .max(6),
});

const cardsJsonSchema = {
  type: "object",
  properties: {
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: {
          questionText: {
            type: "string",
            description: "Concise, specific active-recall question.",
          },
          answerText: {
            type: "string",
            description: "Clear, accurate, study-ready answer.",
          },
        },
        required: ["questionText", "answerText"],
      },
    },
  },
  required: ["cards"],
};

/**
 * POST /api/ai/generate-cards
 * Generates active-recall flashcards from a note's text and up to 3 S3 images.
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

    checkAiRateLimit(session.userId);

    const body = await req.json();
    const parsedBody = requestSchema.safeParse(body);
    if (!parsedBody.success) {
      return NextResponse.json(
        { success: false, message: "Invalid request payload." },
        { status: 400 }
      );
    }

    const { noteId, count } = parsedBody.data;
    if (!mongoose.Types.ObjectId.isValid(noteId)) {
      return NextResponse.json(
        { success: false, message: "Invalid note ID." },
        { status: 400 }
      );
    }

    await connectDB();
    const userObjectId = new mongoose.Types.ObjectId(session.userId);
    const noteObjectId = new mongoose.Types.ObjectId(noteId);

    const note = await Note.findOne({
      _id: noteObjectId,
      userId: userObjectId,
    }).lean();

    if (!note) {
      return NextResponse.json(
        { success: false, message: "Note not found." },
        { status: 404 }
      );
    }

    const [existingQuestions, noteImages] = await Promise.all([
      Question.find({ noteId: noteObjectId }).select("questionText").lean(),
      NoteImage.find({ noteId: noteObjectId, userId: userObjectId })
        .sort({ displayOrder: 1, createdAt: 1 })
        .limit(MAX_IMAGES_FOR_AI)
        .lean(),
    ]);

    const remainingSlots = MAX_QUESTIONS_PER_NOTE - existingQuestions.length;
    if (remainingSlots <= 0) {
      return NextResponse.json(
        {
          success: false,
          message: `This note already has the maximum of ${MAX_QUESTIONS_PER_NOTE} flashcards.`,
        },
        { status: 400 }
      );
    }

    const targetCount = Math.min(count, remainingSlots);
    const hasText = Boolean(note.content?.trim());

    // Fetch up to 3 S3 images for multimodal analysis
    const imageParts = [];
    for (const img of noteImages) {
      if (!img.s3Key) continue;
      try {
        const { base64, contentType } = await getS3ObjectBase64(img.s3Key);
        imageParts.push({
          inlineData: {
            data: base64,
            mimeType: img.mimeType || contentType,
          },
        });
      } catch (err) {
        console.warn("[AI generate-cards] Skipped S3 image:", img.s3Key, err.message);
      }
    }

    if (!hasText && imageParts.length === 0) {
      return NextResponse.json(
        {
          success: false,
          message:
            "Add some note content or upload a diagram image first so AI has material to generate flashcards from.",
        },
        { status: 400 }
      );
    }

    const existingList = existingQuestions.length
      ? `\nAvoid duplicating these existing questions:\n${existingQuestions
          .map((q, i) => `${i + 1}. ${q.questionText}`)
          .join("\n")}`
      : "";

    const promptText = `You are an expert cognitive science tutor creating high-yield active-recall flashcards for a student.
Generate exactly ${targetCount} distinct, specific question-and-answer flashcards based on the study note and any attached images/diagrams below.

Guidelines:
- Questions should test understanding, mechanisms, definitions, or cause-and-effect (not trivial yes/no).
- Answers should be concise, accurate, and easy to self-grade during spaced-repetition review.
- If images or handwritten diagrams are attached, extract key concepts from them as well.
${existingList}

Note Title: ${note.title}
Note Content:
${note.content?.trim() || "(No typed text — rely on the attached diagram/image(s) and title.)"}`;

    const contents =
      imageParts.length > 0 ? [{ text: promptText }, ...imageParts] : promptText;

    const result = await generateStructuredJson({
      contents,
      responseJsonSchema: cardsJsonSchema,
      zodSchema: cardsResponseZodSchema,
    });

    return NextResponse.json({
      success: true,
      cards: result.cards.slice(0, targetCount),
      usedImagesCount: imageParts.length,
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
    console.error("[POST /api/ai/generate-cards]", error);
    return NextResponse.json(
      {
        success: false,
        message: "Failed to generate flashcards with AI. Please try again.",
      },
      { status: 500 }
    );
  }
}
