// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AI_ASSIST_MAX_BODY_BYTES, FILE_MODE_MAX_CHARS, PROMPT_MODE_MAX_CHARS } from "@/lib/limits";

/**
 * Route-level tests for the API-key variant of the AI assist route:
 * GET and POST /api/v1/ai-assist, authenticated by the X-API-Key header
 * exactly like the other /api/v1 routes. They cover the auth branches,
 * the same 400/413/500 shapes as the session route, and (with the
 * session route) that both routes draw on one magic-fill budget per user.
 */

const session = vi.hoisted(() => ({ current: { user: { id: "user-1" } } as unknown }));
const caps = vi.hoisted(() => ({ enabled: true }));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => session.current),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/db", () => ({ validateApiToken: vi.fn() }));
vi.mock("@/lib/ai-provider", () => ({
  getAiCapabilities: vi.fn(() => ({
    enabled: caps.enabled,
    provider: caps.enabled ? "local" : null,
    model: caps.enabled ? "qwen-local" : null,
    features: { magicFill: true, intakeEnrichment: true },
    maxContextChars: 50_000,
  })),
  generateStructuredJson: vi.fn(async () => ({
    provider: "local",
    model: "qwen-local",
    data: {
      projectName: "extracted-app",
      summary: "Extracted summary.",
      features: ["a", "b"],
      constraints: [],
      targetUsers: ["users"],
    },
  })),
}));

import { validateApiToken } from "@/lib/db";
import { generateStructuredJson } from "@/lib/ai-provider";
import { GET as v1Get, POST as v1Post } from "@/app/api/v1/ai-assist/route";
import { GET as sessionGet, POST as sessionPost } from "@/app/api/ai-assist/route";
import { AI_ASSIST_MAX_PER_WINDOW, resetGenerateLimiters } from "@/lib/generate-rate-limit";

const mValidate = vi.mocked(validateApiToken);
const mGenerate = vi.mocked(generateStructuredJson);

// pf_one and pf_two belong to user-1; pf_other belongs to user-2.
function tokenFor(key: string): { id: string; userId: string } | null {
  const byKey: Record<string, { id: string; userId: string }> = {
    pf_one: { id: "tok-1", userId: "user-1" },
    pf_two: { id: "tok-2", userId: "user-1" },
    pf_other: { id: "tok-3", userId: "user-2" },
  };
  return byKey[key] ?? null;
}

function post(body: unknown, apiKey?: string): NextRequest {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers["X-API-Key"] = apiKey;
  return new NextRequest("http://test/api/v1/ai-assist", { method: "POST", headers, body: JSON.stringify(body) });
}

function rawPost(raw: string, apiKey?: string): NextRequest {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers["X-API-Key"] = apiKey;
  return new NextRequest("http://test/api/v1/ai-assist", { method: "POST", headers, body: raw });
}

function get(apiKey?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (apiKey) headers["X-API-Key"] = apiKey;
  return new NextRequest("http://test/api/v1/ai-assist", { method: "GET", headers });
}

const sessionPostReq = (body: unknown): NextRequest =>
  new NextRequest("http://test/api/ai-assist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  resetGenerateLimiters();
  vi.clearAllMocks();
  session.current = { user: { id: "user-1" } };
  caps.enabled = true;
  mValidate.mockImplementation(async (key: string) => tokenFor(key) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("GET /api/v1/ai-assist authentication", () => {
  it("returns 401 missing-header without a token", async () => {
    const res = await v1Get(get());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Missing X-API-Key header" });
    expect(mValidate).not.toHaveBeenCalled();
  });

  it("returns 401 invalid-token for a revoked or unknown token", async () => {
    const res = await v1Get(get("pf_nope"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Invalid or revoked API token" });
  });

  it("returns 200 capabilities with the same shape as the session GET", async () => {
    const tokenRes = await v1Get(get("pf_one"));
    expect(tokenRes.status).toBe(200);
    const tokenBody = await tokenRes.json();

    const sessRes = await sessionGet();
    expect(sessRes.status).toBe(200);
    const sessBody = await sessRes.json();

    expect(tokenBody).toEqual(sessBody);
    expect(Object.keys(tokenBody).sort()).toEqual(["enabled", "features", "model", "provider"]);
    expect(tokenBody.enabled).toBe(true);
    expect(tokenBody.provider).toBe("local");
    expect(tokenBody.model).toBe("qwen-local");
  });
});

describe("POST /api/v1/ai-assist authentication", () => {
  it("returns 401 missing-header and never reads the body or calls the provider", async () => {
    const res = await v1Post(post({ prompt: "a todo app" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Missing X-API-Key header" });
    expect(mValidate).not.toHaveBeenCalled();
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("returns 401 invalid-token and never calls the provider", async () => {
    const res = await v1Post(post({ prompt: "a todo app" }, "pf_nope"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Invalid or revoked API token" });
    expect(mGenerate).not.toHaveBeenCalled();
  });

  // Auth runs before the body is read: an unauthenticated caller with an
  // oversized or malformed body gets the 401, not the 413 or the 500.
  it("returns 401 (not 413) for a missing header with an oversized body", async () => {
    const big = JSON.stringify({ mode: "file", fileContent: "x".repeat(AI_ASSIST_MAX_BODY_BYTES + 100) });
    expect(big.length).toBeGreaterThan(AI_ASSIST_MAX_BODY_BYTES);
    const res = await v1Post(rawPost(big));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Missing X-API-Key header" });
  });

  it("returns 401 (not 413) for an invalid token with an oversized body", async () => {
    const big = JSON.stringify({ mode: "file", fileContent: "x".repeat(AI_ASSIST_MAX_BODY_BYTES + 100) });
    const res = await v1Post(rawPost(big, "pf_nope"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Invalid or revoked API token" });
  });

  it("returns 401 (not 400) for a missing header with an empty prompt", async () => {
    const res = await v1Post(post({ prompt: "   " }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Missing X-API-Key header" });
  });
});

describe("POST /api/v1/ai-assist modes and validation", () => {
  it("serves prompt mode for a valid token", async () => {
    const res = await v1Post(post({ prompt: "a todo app" }, "pf_one"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      data: {
        projectName: "extracted-app",
        summary: "Extracted summary.",
        features: ["a", "b"],
        constraints: [],
        targetUsers: ["users"],
      },
      provider: "local",
      model: "qwen-local",
    });
    expect(mGenerate).toHaveBeenCalledTimes(1);
  });

  it("serves file mode for a valid token and prefixes the filename", async () => {
    const res = await v1Post(
      post({ mode: "file", fileName: "arc42.md", fileContent: "# Architecture\n\nWe use Postgres." }, "pf_one"),
    );
    expect(res.status).toBe(200);
    expect(mGenerate).toHaveBeenCalledTimes(1);
    const [, userPrompt, opts] = mGenerate.mock.calls[0] as unknown as [string, string, { temperature: number }];
    expect(userPrompt).toContain("Document filename: arc42.md");
    expect(userPrompt).toContain("We use Postgres.");
    expect(opts.temperature).toBe(0.2);
  });

  it("rejects an empty prompt with 400 (same body as the session route)", async () => {
    const res = await v1Post(post({ mode: "prompt", prompt: "   " }, "pf_one"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "Prompt is required" });
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("rejects a prompt over the char cap with 413 (same body as the session route)", async () => {
    const res = await v1Post(post({ mode: "prompt", prompt: "x".repeat(PROMPT_MODE_MAX_CHARS + 1) }, "pf_one"));
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/prompt/i);
    expect(body.details).toMatch(/10,001/);
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("rejects a raw body over the byte cap with 413 before any provider call", async () => {
    const res = await v1Post(
      post({ mode: "file", fileName: "huge.md", fileContent: "x".repeat(370_000) }, "pf_one"),
    );
    expect(370_000 + 30).toBeGreaterThan(AI_ASSIST_MAX_BODY_BYTES);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error).toMatch(/body too large/i);
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("answers 500 with no provider configured (same body as the session route)", async () => {
    caps.enabled = false;
    const res = await v1Post(post({ prompt: "a todo app" }, "pf_one"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: "No AI provider configured" });
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("rejects file mode with empty fileContent with 400 (same body as the session route)", async () => {
    const res = await v1Post(post({ mode: "file", fileName: "empty.md", fileContent: "  \n " }, "pf_one"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "fileContent is required for mode=file" });
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("rejects file mode over the char cap with 413 before any provider call", async () => {
    const res = await v1Post(
      post({ mode: "file", fileName: "big.md", fileContent: "x".repeat(FILE_MODE_MAX_CHARS + 1) }, "pf_one"),
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, error: "fileContent exceeds size limit" });
    expect(body.details).toContain(`${(FILE_MODE_MAX_CHARS + 1).toLocaleString()} chars`);
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("answers a provider failure with the scrubbed 500 body", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mGenerate.mockRejectedValueOnce(new Error("upstream at /srv/app/secret.ts ghp_leakedToken123"));
      const res = await v1Post(post({ prompt: "a todo app" }, "pf_one"));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe("AI assist failed");
      expect(body.details).toMatch(/^An internal error occurred\. Reference: [0-9a-f]{8}$/);
      expect(JSON.stringify(body)).not.toContain("ghp_");
      expect(JSON.stringify(body)).not.toContain("secret.ts");
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("POST /api/v1/ai-assist when token validation fails", () => {
  it("rejects without calling the provider or spending budget", async () => {
    mValidate.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(v1Post(post({ prompt: "a todo app" }, "pf_one"))).rejects.toThrow("database unavailable");
    expect(mGenerate).not.toHaveBeenCalled();

    // The failed call left the budget untouched: the user still has every call.
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      expect((await v1Post(post({ prompt: "a todo app" }, "pf_one"))).status).toBe(200);
    }
    expect((await v1Post(post({ prompt: "a todo app" }, "pf_one"))).status).toBe(429);
  });
});

describe("shared magic-fill budget across session and API-key routes", () => {
  it("a session call and a token call of the same user draw on one counter", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      const res = i % 2 === 0 ? await sessionPost(sessionPostReq({ prompt: "x" })) : await v1Post(post({ prompt: "x" }, "pf_one"));
      expect(res.status).not.toBe(429);
    }
    vi.clearAllMocks();
    // Whichever route asks next is refused: the counter is shared.
    const viaToken = await v1Post(post({ prompt: "x" }, "pf_one"));
    expect(viaToken.status).toBe(429);
    const retryAfter = Number(viaToken.headers.get("Retry-After"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    const tokenBody = await viaToken.json();
    expect(tokenBody.details).toBe(`${AI_ASSIST_MAX_PER_WINDOW} per hour per user`);

    const viaSession = await sessionPost(sessionPostReq({ prompt: "x" }));
    expect(viaSession.status).toBe(429);
    expect(mGenerate).not.toHaveBeenCalled();
  });

  it("two tokens of the same user share the counter", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      const key = i % 2 === 0 ? "pf_one" : "pf_two";
      expect((await v1Post(post({ prompt: "x" }, key))).status).not.toBe(429);
    }
    expect((await v1Post(post({ prompt: "x" }, "pf_one"))).status).toBe(429);
    expect((await v1Post(post({ prompt: "x" }, "pf_two"))).status).toBe(429);
  });

  it("a different user is unaffected", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      expect((await v1Post(post({ prompt: "x" }, "pf_one"))).status).not.toBe(429);
    }
    expect((await v1Post(post({ prompt: "x" }, "pf_one"))).status).toBe(429);
    expect((await v1Post(post({ prompt: "x" }, "pf_other"))).status).not.toBe(429);
    // The other user's session is also unaffected (same user id as pf_other).
    session.current = { user: { id: "user-2" } };
    expect((await sessionPost(sessionPostReq({ prompt: "x" }))).status).not.toBe(429);
  });

  it("does not count a 400, a 413 or an unconfigured provider", async () => {
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW + 3; i++) {
      expect((await v1Post(post({ prompt: "   " }, "pf_one"))).status).toBe(400);
      expect((await v1Post(post({ prompt: "x".repeat(PROMPT_MODE_MAX_CHARS + 1) }, "pf_one"))).status).toBe(413);
    }
    caps.enabled = false;
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW + 3; i++) {
      expect((await v1Post(post({ prompt: "x" }, "pf_one"))).status).toBe(500);
    }
    caps.enabled = true;
    for (let i = 0; i < AI_ASSIST_MAX_PER_WINDOW; i++) {
      expect((await v1Post(post({ prompt: "x" }, "pf_one"))).status).not.toBe(429);
    }
    expect((await v1Post(post({ prompt: "x" }, "pf_one"))).status).toBe(429);
  });
});
