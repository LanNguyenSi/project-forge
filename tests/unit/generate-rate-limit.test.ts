import { beforeEach, describe, expect, it } from "vitest";
import {
  AI_ASSIST_MAX_PER_WINDOW,
  GENERATE_MAX_PER_WINDOW,
  GENERATE_WINDOW_MS,
  resetGenerateLimiters,
  takeAiAssistBudget,
  takeGenerateBudget,
} from "@/lib/generate-rate-limit";
import {
  REGISTER_MAX_ATTEMPTS,
  resetBrokerRegisterLimiter,
  resetRegisterLimiter,
  takeBrokerRegisterAttempt,
  takeRegisterAttempt,
} from "@/lib/register-rate-limit";

const T0 = 1_900_000_000_000;

beforeEach(() => {
  resetGenerateLimiters();
  resetRegisterLimiter();
  resetBrokerRegisterLimiter();
});

describe("generate budget", () => {
  it("lets the budget through, refuses budget+1, and passes again after the window end", () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) {
      expect(takeGenerateBudget("u1", T0 + i)).toEqual({ allowed: true });
    }
    expect(takeGenerateBudget("u1", T0 + 100).allowed).toBe(false);
    // The window started at the first call (T0): the last millisecond inside
    // it is still refused, the window end itself passes.
    expect(takeGenerateBudget("u1", T0 + GENERATE_WINDOW_MS - 1).allowed).toBe(false);
    expect(takeGenerateBudget("u1", T0 + GENERATE_WINDOW_MS)).toEqual({ allowed: true });
  });

  it("reports the window end minus now, ceiled to whole seconds, at least 1", () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) takeGenerateBudget("u1", T0);
    expect(takeGenerateBudget("u1", T0 + 1000)).toEqual({
      allowed: false,
      retryAfterSeconds: GENERATE_WINDOW_MS / 1000 - 1,
    });
    // 1500 ms before the window end ceils to 2 s.
    expect(takeGenerateBudget("u1", T0 + GENERATE_WINDOW_MS - 1500)).toEqual({
      allowed: false,
      retryAfterSeconds: 2,
    });
    // 1 ms before the window end is still reported as 1 s, never 0.
    expect(takeGenerateBudget("u1", T0 + GENERATE_WINDOW_MS - 1)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
  });

  it("does not count a refused call and keeps keys independent", () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) takeGenerateBudget("u1", T0);
    expect(takeGenerateBudget("u1", T0).allowed).toBe(false);
    expect(takeGenerateBudget("u2", T0)).toEqual({ allowed: true });
  });
});

describe("magic-fill budget", () => {
  it("has its own, larger budget", () => {
    expect(AI_ASSIST_MAX_PER_WINDOW).toBe(60);
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      expect(takeAiAssistBudget("u1", T0).allowed).toBe(true);
    }
    expect(takeAiAssistBudget("u1", T0).allowed).toBe(false);
    expect(takeAiAssistBudget("u1", T0 + GENERATE_WINDOW_MS).allowed).toBe(true);
  });
});

describe("independence of the budgets", () => {
  it("exhausting generate leaves magic fill and the register budgets untouched", () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) takeGenerateBudget("203.0.113.9", T0);
    expect(takeGenerateBudget("203.0.113.9", T0).allowed).toBe(false);
    expect(takeAiAssistBudget("203.0.113.9", T0).allowed).toBe(true);
    expect(takeRegisterAttempt("203.0.113.9", T0)).toBe(true);
    expect(takeBrokerRegisterAttempt("203.0.113.9", T0)).toBe(true);
  });

  it("exhausting magic fill and register leaves generate untouched", () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) takeAiAssistBudget("203.0.113.9", T0);
    for (let i = 0; i < REGISTER_MAX_ATTEMPTS; i++) takeRegisterAttempt("203.0.113.9", T0);
    expect(takeAiAssistBudget("203.0.113.9", T0).allowed).toBe(false);
    expect(takeRegisterAttempt("203.0.113.9", T0)).toBe(false);
    expect(takeGenerateBudget("203.0.113.9", T0).allowed).toBe(true);
  });
});
