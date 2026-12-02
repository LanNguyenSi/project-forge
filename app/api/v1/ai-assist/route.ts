import { NextRequest, NextResponse } from "next/server";
import { validateApiToken } from "@/lib/db";
import { MIDDLEWARE_BODY_CLONE_LIMIT_BYTES } from "@/lib/limits";
import {
  aiAssistErrorResponse,
  buildAiAssistCapabilities,
  handleAiAssistPost,
} from "@/lib/ai-assist";

// API-key variant of app/api/ai-assist for server-to-server callers
// (project-pilot's magic fill), which hold the user's forge API token and
// have no NextAuth session. Authentication mirrors the other /api/v1
// routes (app/api/v1/generate): the X-API-Key header is checked first,
// before the body is read, so an anonymous caller learns nothing about
// validation, provider state or budget. After auth the request is handed
// to the shared handler with the token owner's user id, so the prompt,
// size caps, response shapes and the 60/hour magic-fill budget are
// identical to the session route and draw on one counter per user.

export async function GET(req: NextRequest) {
  const apiKey = req.headers.get("X-API-Key");
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "Missing X-API-Key header" }, { status: 401 });
  }

  const tokenRecord = await validateApiToken(apiKey);
  if (!tokenRecord) {
    return NextResponse.json({ ok: false, error: "Invalid or revoked API token" }, { status: 401 });
  }

  return buildAiAssistCapabilities();
}

export async function POST(req: NextRequest) {
  const apiKey = req.headers.get("X-API-Key");
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "Missing X-API-Key header" }, { status: 401 });
  }

  const tokenRecord = await validateApiToken(apiKey);
  if (!tokenRecord) {
    return NextResponse.json({ ok: false, error: "Invalid or revoked API token" }, { status: 401 });
  }

  try {
    return await handleAiAssistPost(req, tokenRecord.userId, {
      cloneLimitBytes: MIDDLEWARE_BODY_CLONE_LIMIT_BYTES,
    });
  } catch (error: unknown) {
    return aiAssistErrorResponse(error);
  }
}
