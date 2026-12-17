import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth/jwt";
import connectDB from "@/lib/db/mongodb";
import {
  LearningPlan,
  LearningPlanItem,
  Subject,
  LearningResource,
} from "@/models";
import {
  AIConfigError,
  AIRateLimitError,
  checkAiRateLimit,
  generateStructuredJson,
} from "@/lib/ai/geminiClient";

const requestSchema = z.object({
  goal: z.string().trim().min(3).max(300),
  days: z.number().int().min(3).max(30).optional().default(7),
  hoursPerDay: z.number().min(0.5).max(12).optional().default(1.5),
  subjectId: z.string().nullable().optional(),
  resourceId: z.string().nullable().optional(),
});

const roadmapZodSchema = z.object({
  title: z.string().min(3).max(140),
  description: z.string().min(5).max(500),
  items: z
    .array(
      z.object({
        dayNumber: z.number().int().min(1).max(30),
        title: z.string().min(3).max(160),
        description: z.string().min(5).max(400),
      })
    )
    .min(3)
    .max(30),
});

const roadmapJsonSchema = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "Concise, motivating title for the study roadmap.",
    },
    description: {
      type: "string",
      description: "1-2 sentence overview of the roadmap goals and outcomes.",
    },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          dayNumber: {
            type: "integer",
            description: "1-indexed day number (1 through total days).",
          },
          title: {
            type: "string",
            description: "Actionable daily topic/milestone title.",
          },
          description: {
            type: "string",
            description:
              "Specific subtopics, exercises, or active-recall practice for that day.",
          },
        },
        required: ["dayNumber", "title", "description"],
      },
    },
  },
  required: ["title", "description", "items"],
};

/**
 * POST /api/ai/generate-plan
 * Generates a structured day-by-day LearningPlan and LearningPlanItems using Gemini AI.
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

    checkAiRateLimit(`${session.userId}:plan`, 10);

    const body = await req.json();
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          message: "Please provide a valid study goal, duration (3–30 days), and daily hours.",
        },
        { status: 400 }
      );
    }

    const { goal, days, hoursPerDay, subjectId, resourceId } = parsed.data;

    await connectDB();
    const userObjectId = new mongoose.Types.ObjectId(session.userId);

    let subjectDoc = null;
    if (subjectId && mongoose.Types.ObjectId.isValid(subjectId)) {
      subjectDoc = await Subject.findOne({
        _id: new mongoose.Types.ObjectId(subjectId),
        userId: userObjectId,
      }).lean();
    }

    let resourceDoc = null;
    if (resourceId && mongoose.Types.ObjectId.isValid(resourceId)) {
      resourceDoc = await LearningResource.findOne({
        _id: new mongoose.Types.ObjectId(resourceId),
        userId: userObjectId,
      }).lean();
    }

    const contextLine = [
      subjectDoc ? `Subject: ${subjectDoc.name}` : null,
      resourceDoc ? `Primary Resource: ${resourceDoc.title} (${resourceDoc.platform})` : null,
    ]
      .filter(Boolean)
      .join(" | ");

    const prompt = `You are an expert academic curriculum designer.
Create a realistic, structured ${days}-day study roadmap for a student dedicating ~${hoursPerDay} hours per day.

Study Goal: ${goal}
${contextLine ? `Context: ${contextLine}` : ""}

Rules:
- Generate exactly ${days} items, one for each day from dayNumber 1 to ${days}.
- Sequence topics logically from fundamentals to advanced practice and spaced revision.
- Make each day's title concise and actionable, and each description specific (concepts to learn + practice/recall task fitting ${hoursPerDay} hrs).`;

    const generated = await generateStructuredJson({
      contents: prompt,
      responseJsonSchema: roadmapJsonSchema,
      zodSchema: roadmapZodSchema,
    });

    const startDate = new Date();
    const plan = await LearningPlan.create({
      userId: userObjectId,
      subjectId: subjectDoc ? subjectDoc._id : null,
      resourceId: resourceDoc ? resourceDoc._id : null,
      title: generated.title.trim(),
      description: generated.description.trim(),
      planType: "day-wise",
      startDate,
    });

    const itemsToInsert = generated.items.slice(0, days).map((item, idx) => {
      const dayNum = Math.min(days, Math.max(1, item.dayNumber || idx + 1));
      const scheduledDate = new Date(
        startDate.getTime() + (dayNum - 1) * 24 * 60 * 60 * 1000
      );
      return {
        planId: plan._id,
        resourceId: resourceDoc ? resourceDoc._id : null,
        title: item.title.trim(),
        description: item.description.trim(),
        stepNumber: idx + 1,
        dayNumber: dayNum,
        scheduledDate,
        completed: false,
      };
    });

    await LearningPlanItem.insertMany(itemsToInsert);

    return NextResponse.json(
      {
        success: true,
        plan: {
          _id: plan._id.toString(),
          title: plan.title,
          description: plan.description,
          planType: plan.planType,
          startDate: plan.startDate,
          subject: subjectDoc
            ? {
                _id: subjectDoc._id.toString(),
                name: subjectDoc.name,
                color: subjectDoc.color,
              }
            : null,
          resource: resourceDoc
            ? {
                _id: resourceDoc._id.toString(),
                title: resourceDoc.title,
                url: resourceDoc.url,
                platform: resourceDoc.platform,
              }
            : null,
          stats: {
            totalItems: itemsToInsert.length,
            completedItems: 0,
            progressPct: 0,
          },
          createdAt: plan.createdAt,
          updatedAt: plan.updatedAt,
        },
      },
      { status: 201 }
    );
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
    console.error("[POST /api/ai/generate-plan]", error);
    return NextResponse.json(
      { success: false, message: "Failed to generate learning roadmap with AI." },
      { status: 500 }
    );
  }
}
