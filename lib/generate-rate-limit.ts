import { NextResponse } from "next/server";
import { createAttemptLimiter } from "./register-rate-limit";

/**
 * Per-user budgets for the paid AI paths.
 *
 * - Generate budget: `POST /api/generate` (session), `POST /api/v1/generate`
 *   and `POST /api/v1/projects` (API token) share one counter. The key is the
 *   user id, so every API token of a user and the web UI draw on the same
 *   budget; minting more tokens does not buy more calls.
 * - Magic-fill budget: `POST /api/ai-assist`, its own counter.
 *
 * A call is counted after the cheap refusals (auth, body cap, required
 * fields, name pattern, size caps) and before the first paid step, and a
 * counted call is never handed back: the cost is spent even when the
 * pipeline fails afterwards. Storage and bounds are those of the register
 * limiter (lib/register-rate-limit.ts): process memory, a fixed window that
 * starts at the first counted call of a user, reset on restart.
 */

/** Generate calls per user within the window, shared by the three generate routes. */
export const GENERATE_MAX_PER_WINDOW = 20;
/** Magic-fill calls per user within the window. */
export const AI_ASSIST_MAX_PER_WINDOW = 60;
/** Length of both counting windows, started by the first counted call of a user. */
export const GENERATE_WINDOW_MS = 60 * 60 * 1000;

const generateLimiter = createAttemptLimiter(GENERATE_MAX_PER_WINDOW, GENERATE_WINDOW_MS);
const aiAssistLimiter = createAttemptLimiter(AI_ASSIST_MAX_PER_WINDOW, GENERATE_WINDOW_MS);

export type BudgetDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

function decide(
  limiter: ReturnType<typeof createAttemptLimiter>,
  userId: string,
  now: number,
): BudgetDecision {
  if (limiter.take(userId, now)) return { allowed: true };
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil(limiter.retryAfterMs(userId, now) / 1000)),
  };
}

/** Takes one call on the shared generate budget for this user, or refuses it. */
export function takeGenerateBudget(userId: string, now: number = Date.now()): BudgetDecision {
  return decide(generateLimiter, userId, now);
}

/** Takes one call on the magic-fill budget for this user, or refuses it. */
export function takeAiAssistBudget(userId: string, now: number = Date.now()): BudgetDecision {
  return decide(aiAssistLimiter, userId, now);
}

function refusal(error: string, perWindow: number, retryAfterSeconds: number): NextResponse {
  return NextResponse.json(
    { ok: false, error, details: `${perWindow} per hour per user` },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}

/**
 * Route helper: null when the call may proceed (one call was counted), else
 * the 429 response to return before any paid work starts.
 */
export function generateBudgetRefusal(userId: string): NextResponse | null {
  const decision = takeGenerateBudget(userId);
  return decision.allowed
    ? null
    : refusal("Too many generate requests, try again later", GENERATE_MAX_PER_WINDOW, decision.retryAfterSeconds);
}

/** Same as generateBudgetRefusal, for the magic-fill budget. */
export function aiAssistBudgetRefusal(userId: string): NextResponse | null {
  const decision = takeAiAssistBudget(userId);
  return decision.allowed
    ? null
    : refusal("Too many AI assist requests, try again later", AI_ASSIST_MAX_PER_WINDOW, decision.retryAfterSeconds);
}

/** Test hook: forget every generate and magic-fill counter. */
export function resetGenerateLimiters(): void {
  generateLimiter.reset();
  aiAssistLimiter.reset();
}
