import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  aiAssistErrorResponse,
  buildAiAssistCapabilities,
  handleAiAssistPost,
} from "@/lib/ai-assist";

// Both handlers sit behind the NextAuth session, like app/api/generate and
// app/api/publish, so an anonymous caller can neither probe the configured
// provider/model nor drive LLM calls at our cost. The request body, size
// caps, per-user budget and provider call are shared with the API-key
// route app/api/v1/ai-assist (lib/ai-assist.ts); this route only
// authenticates and hands the session user id over.
async function requireSession(): Promise<
  { denied: NextResponse; userId?: undefined } | { denied: null; userId: string }
> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return { denied: NextResponse.json({ ok: false, error: "Not authenticated" }, { status: 401 }) };
  }
  return { denied: null, userId: session.user.id };
}

export async function GET() {
  const { denied } = await requireSession();
  if (denied) return denied;
  return buildAiAssistCapabilities();
}

export async function POST(req: NextRequest) {
  try {
    const { denied, userId } = await requireSession();
    if (denied) return denied;
    return await handleAiAssistPost(req, userId);
  } catch (error: unknown) {
    return aiAssistErrorResponse(error);
  }
}
