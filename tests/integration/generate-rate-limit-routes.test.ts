// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import * as fs from "node:fs";

/**
 * Per-user budgets on the paid AI routes (lib/generate-rate-limit.ts):
 * POST /api/generate, POST /api/v1/generate and POST /api/v1/projects share
 * one generate budget keyed by the user id; POST /api/ai-assist has its own.
 * The provider, planforge and fetch are mocked: a refused call must reach
 * none of them.
 */

const session = vi.hoisted(() => ({ current: { user: { id: "user-1" } } as unknown }));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => session.current),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    prisma: {},
    validateApiToken: vi.fn(),
    reserveUsage: vi.fn(),
    confirmUsage: vi.fn(),
    releaseUsage: vi.fn(),
  };
});
vi.mock("@/lib/github-pat", () => ({ readGithubPat: vi.fn() }));
vi.mock("@/lib/planforge-orchestrator", () => ({
  buildPlanforgeInput: vi.fn(),
}));
vi.mock("@/lib/planforge-client", () => ({
  runPlanforgeViaHttp: vi.fn(),
  assertScaffoldkitRan: vi.fn(),
  PlanforgeClientError: class extends Error {},
}));
vi.mock("@/lib/post-scaffold-review", () => ({
  runPostScaffoldReview: vi.fn(),
  readPostScaffoldReview: vi.fn(),
  toScaffoldFitPreview: vi.fn(),
}));
vi.mock("@/lib/ai-provider", () => ({
  getAiCapabilities: vi.fn(),
  generateStructuredJson: vi.fn(),
}));

import { validateApiToken, reserveUsage, releaseUsage } from "@/lib/db";
import { readGithubPat } from "@/lib/github-pat";
import { buildPlanforgeInput } from "@/lib/planforge-orchestrator";
import { runPlanforgeViaHttp } from "@/lib/planforge-client";
import { getAiCapabilities, generateStructuredJson } from "@/lib/ai-provider";
import { POST as sessionGenerate } from "@/app/api/generate/route";
import { POST as tokenGenerate } from "@/app/api/v1/generate/route";
import { POST as tokenProjects } from "@/app/api/v1/projects/route";
import { POST as aiAssist } from "@/app/api/ai-assist/route";
import {
  AI_ASSIST_MAX_PER_WINDOW,
  GENERATE_MAX_PER_WINDOW,
  GENERATE_WINDOW_MS,
  resetGenerateLimiters,
} from "@/lib/generate-rate-limit";

const mValidate = vi.mocked(validateApiToken);
const mReserve = vi.mocked(reserveUsage);
const mRelease = vi.mocked(releaseUsage);
const mPat = vi.mocked(readGithubPat);
const mBuild = vi.mocked(buildPlanforgeInput);
const mPlanforge = vi.mocked(runPlanforgeViaHttp);
const mCaps = vi.mocked(getAiCapabilities);
const mAi = vi.mocked(generateStructuredJson);
const fetchSpy = vi.fn();

const GOOD = { projectName: "my-proj", summary: "A test project" };

function post(url: string, body: unknown, apiKey?: string): NextRequest {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers["X-API-Key"] = apiKey;
  return new NextRequest(url, { method: "POST", headers, body: JSON.stringify(body) });
}

const viaSession = (body: unknown = GOOD) => sessionGenerate(post("http://test/api/generate", body));
const viaToken = (body: unknown = GOOD, key = "pf_one") =>
  tokenGenerate(post("http://test/api/v1/generate", body, key));
const viaProjects = (body: unknown = GOOD, key = "pf_one") =>
  tokenProjects(post("http://test/api/v1/projects", body, key));
const viaAssist = (body: unknown = { prompt: "a todo app" }) =>
  aiAssist(post("http://test/api/ai-assist", body));

/** Tokens: pf_one and pf_two belong to user-1, pf_other to user-2. */
function tokenFor(key: string) {
  const byKey: Record<string, { id: string; userId: string }> = {
    pf_one: { id: "tok-1", userId: "user-1" },
    pf_two: { id: "tok-2", userId: "user-1" },
    pf_other: { id: "tok-3", userId: "user-2" },
  };
  const t = byKey[key];
  return t ? { ...t, revokedAt: null, user: { id: t.userId, email: "u@test.com", githubPat: null } } : null;
}

async function expectRefused(res: Response, perHour: number, errorPattern: RegExp) {
  expect(res.status).toBe(429);
  const retryAfter = Number(res.headers.get("Retry-After"));
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeGreaterThanOrEqual(1);
  expect(retryAfter).toBeLessThanOrEqual(GENERATE_WINDOW_MS / 1000);
  const body = await res.json();
  expect(body.ok).toBe(false);
  expect(body.error).toMatch(errorPattern);
  expect(body.details).toBe(`${perHour} per hour per user`);
}

function expectNoPaidCall() {
  expect(mBuild).not.toHaveBeenCalled();
  expect(mPlanforge).not.toHaveBeenCalled();
  expect(mAi).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  resetGenerateLimiters();
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchSpy);
  session.current = { user: { id: "user-1" } };
  mValidate.mockImplementation(async (key: string) => tokenFor(key) as never);
  mReserve.mockResolvedValue({ allowed: true, reservationId: "res-1" });
  mRelease.mockResolvedValue(undefined);
  mPat.mockResolvedValue(null);
  // The call passes the gate and then stops in the mocked first paid step.
  mBuild.mockRejectedValue(new Error("stop after the gate"));
  mCaps.mockReturnValue({ enabled: true, provider: "local", model: "m", features: {} } as never);
  mAi.mockRejectedValue(new Error("stop after the gate"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const generateRoutes: Array<[string, (b?: unknown) => Promise<Response>]> = [
  ["POST /api/generate", (b) => viaSession(b)],
  ["POST /api/v1/generate", (b) => viaToken(b)],
  ["POST /api/v1/projects", (b) => viaProjects(b)],
];

describe.each(generateRoutes)("%s generate budget", (_name, call) => {
  it("serves the budget, then answers 429 with Retry-After and never reaches a paid step", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) {
      expect((await call()).status).not.toBe(429);
    }
    vi.clearAllMocks();
    // A refused call must not leave a session directory behind: the gate sits
    // before the mkdir of the session dir.
    const dirsBefore = fs.readdirSync(process.env.FORGE_TEMP_DIR as string).sort();
    const res = await call();
    await expectRefused(res, GENERATE_MAX_PER_WINDOW, /too many generate requests/i);
    expectNoPaidCall();
    expect(mPat).not.toHaveBeenCalled();
    expect(fs.readdirSync(process.env.FORGE_TEMP_DIR as string).sort()).toEqual(dirsBefore);
  });

  it("passes again after the window end", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) await call();
    expect((await call()).status).toBe(429);
    vi.setSystemTime(Date.now() + GENERATE_WINDOW_MS);
    expect((await call()).status).not.toBe(429);
  });

  it("does not count a 400 (missing field) or a 413 (text cap)", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW + 5; i++) {
      expect((await call({ projectName: "my-proj" })).status).toBe(400);
    }
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW + 5; i++) {
      expect((await call({ ...GOOD, summary: "x".repeat(4_001) })).status).toBe(413);
    }
    // The whole budget is still there.
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) {
      expect((await call()).status).not.toBe(429);
    }
    expect((await call()).status).toBe(429);
  });
});

describe("shared generate budget", () => {
  it("a session call and a token call of the same user draw on one budget", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) {
      expect((await (i % 2 === 0 ? viaSession() : viaToken())).status).not.toBe(429);
    }
    vi.clearAllMocks();
    expect((await viaSession()).status).toBe(429);
    expect((await viaToken()).status).toBe(429);
    expect((await viaProjects()).status).toBe(429);
    expectNoPaidCall();
  });

  it("two tokens of one user share the budget", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) {
      expect((await viaToken(GOOD, i % 2 === 0 ? "pf_one" : "pf_two")).status).not.toBe(429);
    }
    expect((await viaToken(GOOD, "pf_one")).status).toBe(429);
    expect((await viaToken(GOOD, "pf_two")).status).toBe(429);
  });

  it("another user is unaffected", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) await viaToken(GOOD, "pf_one");
    expect((await viaToken(GOOD, "pf_one")).status).toBe(429);
    expect((await viaToken(GOOD, "pf_other")).status).not.toBe(429);
    session.current = { user: { id: "user-2" } };
    expect((await viaSession()).status).not.toBe(429);
  });

  it("the magic-fill budget is separate", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) await viaSession();
    expect((await viaSession()).status).toBe(429);
    expect((await viaAssist()).status).not.toBe(429);
  });
});

describe("POST /api/v1/projects refusal", () => {
  it("releases the reserved publish slot and does not read the PAT", async () => {
    for (let i = 0; i < GENERATE_MAX_PER_WINDOW; i++) await viaToken();
    vi.clearAllMocks();
    mReserve.mockResolvedValue({ allowed: true, reservationId: "res-9" });
    const res = await viaProjects();
    expect(res.status).toBe(429);
    expect(mReserve).toHaveBeenCalledTimes(1);
    expect(mRelease).toHaveBeenCalledWith("res-9");
    expect(mPat).not.toHaveBeenCalled();
  });
});

describe("POST /api/ai-assist magic-fill budget", () => {
  it("serves the budget, then answers 429 without a provider call", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      expect((await viaAssist()).status).not.toBe(429);
    }
    vi.clearAllMocks();
    const res = await viaAssist();
    await expectRefused(res, AI_ASSIST_MAX_PER_WINDOW, /too many ai assist requests/i);
    expect(mAi).not.toHaveBeenCalled();
  });

  it("does not count a 400 or a 413 or an unconfigured provider", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW + 5; i++) {
      expect((await viaAssist({ prompt: "   " })).status).toBe(400);
      expect((await viaAssist({ prompt: "x".repeat(10_001) })).status).toBe(413);
    }
    mCaps.mockReturnValue({ enabled: false } as never);
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW + 5; i++) {
      expect((await viaAssist()).status).toBe(500);
    }
    mCaps.mockReturnValue({ enabled: true } as never);
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      expect((await viaAssist()).status).not.toBe(429);
    }
    expect((await viaAssist()).status).toBe(429);
  });

  it("is per user and passes again after the window end", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) await viaAssist();
    expect((await viaAssist()).status).toBe(429);
    session.current = { user: { id: "user-2" } };
    expect((await viaAssist()).status).not.toBe(429);
    session.current = { user: { id: "user-1" } };
    vi.setSystemTime(Date.now() + GENERATE_WINDOW_MS);
    expect((await viaAssist()).status).not.toBe(429);
  });

  it("does not limit the capabilities read (GET)", async () => {
    const { GET } = await import("@/app/api/ai-assist/route");
    mCaps.mockReturnValue({ enabled: true, provider: "local", model: "m", features: {} } as never);
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW + 5; i++) await viaAssist();
    expect((await GET()).status).toBe(200);
  });
});
