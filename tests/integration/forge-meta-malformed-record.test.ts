import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import * as fs from "fs/promises";
import * as path from "path";

/**
 * Route postcondition for a malformed session record: every reader of
 * `.forge-meta.json` answers exactly like an unknown session (404
 * "Session not found or expired") and publishes nothing, so a client cannot
 * tell a malformed record from a missing session, and a bad createdAt can no
 * longer keep a session alive forever or turn an unparseable record into a 500.
 *
 * Covered readers: POST /api/publish (legacy), GET /api/v1/preview,
 * POST /api/v1/publish. FORGE_TEMP_DIR is per test file (tests/setup), so each
 * file gets its own session root.
 */

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    prisma: {
      user: { findUnique: vi.fn() },
      usageLog: { create: vi.fn() },
    },
    validateApiToken: vi.fn(),
    reserveUsage: vi.fn(),
    confirmUsage: vi.fn().mockResolvedValue(undefined),
    releaseUsage: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

vi.mock("@/lib/subprocess", () => ({
  runCommand: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
}));

import { prisma, validateApiToken, reserveUsage, releaseUsage } from "@/lib/db";
import { getServerSession } from "next-auth";
import { POST as legacyPublish } from "@/app/api/publish/route";
import { GET as v1Preview } from "@/app/api/v1/preview/route";
import { POST as v1Publish } from "@/app/api/v1/publish/route";

const mSession = vi.mocked(getServerSession);
const mFindUnique = vi.mocked(prisma.user.findUnique);
const mValidateToken = vi.mocked(validateApiToken);
const mReserveUsage = vi.mocked(reserveUsage);
const mReleaseUsage = vi.mocked(releaseUsage);

const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? "/tmp/project-forge";
const UNKNOWN_SESSION = { ok: false, error: "Session not found or expired" };

// A v1-owned session record whose createdAt is a non-empty string that is not
// a date: it used to pass the shape-blind read, match the owner, and read as
// unexpired (Date.now() - NaN > TTL is false), so the session never expired.
const NON_DATE_CREATED_AT = {
  userId: "user-1",
  projectName: "demo",
  createdAt: "not-a-real-date",
};

function legacyReq(sessionId: string): NextRequest {
  return new NextRequest("http://test/api/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, projectName: "demo" }),
  });
}

function v1PublishReq(sessionId: string): NextRequest {
  return new NextRequest("http://test/api/v1/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": "pf_test" },
    body: JSON.stringify({ sessionId }),
  });
}

function v1PreviewReq(sessionId: string): NextRequest {
  return new NextRequest(`http://test/api/v1/preview?sessionId=${sessionId}`, {
    method: "GET",
    headers: { "X-API-Key": "pf_test" },
  });
}

const createdDirs: string[] = [];

async function makeSession(sessionId: string, rawMeta: string): Promise<string> {
  const dir = path.join(TEMP_ROOT, sessionId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, ".forge-meta.json"), rawMeta);
  createdDirs.push(dir);
  return dir;
}

async function assertUnknownSession(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual(UNKNOWN_SESSION);
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not be called"));
  mSession.mockResolvedValue({ user: { id: "user-1" } } as never);
  mFindUnique.mockResolvedValue({ id: "user-1", githubPat: "ghp_userPatForTests" } as never);
  mValidateToken.mockResolvedValue(
    { id: "tok-1", token: "pf_test", userId: "user-1", user: { id: "user-1", githubPat: "ghp_userPatForTests" } } as never,
  );
  mReserveUsage.mockResolvedValue({ allowed: true, reservationId: "res-1" } as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of createdDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("malformed .forge-meta.json → unknown-session 404, publishes nothing", () => {
  describe("POST /api/publish (legacy)", () => {
    it("404 unknown session for a non-date createdAt (previously read as unexpired) and no GitHub call", async () => {
      const sessionId = "d1111111-0000-4000-8000-000000000001";
      const dir = await makeSession(sessionId, JSON.stringify(NON_DATE_CREATED_AT));

      const res = await legacyPublish(legacyReq(sessionId));
      await assertUnknownSession(res);
      expect(fetchSpy).not.toHaveBeenCalled();
      // A refused publish leaves the session dir (no removal, like an unknown
      // session) and writes no publish lock.
      await expect(fs.stat(dir)).resolves.toBeTruthy();
      await expect(fs.stat(path.join(dir, ".forge-published"))).rejects.toThrow();
      // Server-side log names the field, never the value.
      expect(logSpy).toHaveBeenCalledTimes(1);
      const logged = String(logSpy.mock.calls[0][1]);
      expect(logged).toContain("createdAt");
      expect(logged).not.toContain("not-a-real-date");
    });

    it("404 unknown session for unparseable JSON and no GitHub call", async () => {
      const sessionId = "d1111111-0000-4000-8000-000000000002";
      const dir = await makeSession(sessionId, "{ broken json");

      const res = await legacyPublish(legacyReq(sessionId));
      await assertUnknownSession(res);
      expect(fetchSpy).not.toHaveBeenCalled();
      await expect(fs.stat(path.join(dir, ".forge-published"))).rejects.toThrow();
    });

    it("a valid owned record still reaches the GitHub create (no over-rejection)", async () => {
      const sessionId = "d1111111-0000-4000-8000-000000000003";
      await makeSession(sessionId, JSON.stringify({ userId: "user-1", projectName: "demo", createdAt: new Date().toISOString() }));
      fetchSpy.mockRejectedValue(new Error("stop"));

      await legacyPublish(legacyReq(sessionId));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("GET /api/v1/preview", () => {
    it("404 unknown session (not 500) for a non-date createdAt", async () => {
      const sessionId = "e2222222-0000-4000-8000-000000000001";
      await makeSession(sessionId, JSON.stringify(NON_DATE_CREATED_AT));

      const res = await v1Preview(v1PreviewReq(sessionId));
      await assertUnknownSession(res);
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(String(logSpy.mock.calls[0][1])).toContain("createdAt");
    });

    it("404 unknown session (not 500) for unparseable JSON", async () => {
      const sessionId = "e2222222-0000-4000-8000-000000000002";
      await makeSession(sessionId, "{ broken json");

      const res = await v1Preview(v1PreviewReq(sessionId));
      await assertUnknownSession(res);
    });

    it("a valid owned record still returns the preview (no over-rejection)", async () => {
      const sessionId = "e2222222-0000-4000-8000-000000000003";
      await makeSession(sessionId, JSON.stringify({ userId: "user-1", projectName: "demo", createdAt: new Date().toISOString() }));

      const res = await v1Preview(v1PreviewReq(sessionId));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.preview.projectName).toBe("demo");
    });
  });

  describe("POST /api/v1/publish", () => {
    it("404 unknown session for a non-date createdAt, publishes nothing, releases the slot", async () => {
      const sessionId = "f3333333-0000-4000-8000-000000000001";
      const dir = await makeSession(sessionId, JSON.stringify(NON_DATE_CREATED_AT));

      const res = await v1Publish(v1PublishReq(sessionId));
      await assertUnknownSession(res);
      expect(fetchSpy).not.toHaveBeenCalled();
      await expect(fs.stat(path.join(dir, ".forge-published"))).rejects.toThrow();
      expect(mReleaseUsage).toHaveBeenCalledWith("res-1");
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(String(logSpy.mock.calls[0][1])).toContain("createdAt");
    });

    it("404 unknown session (not 500) for unparseable JSON, publishes nothing", async () => {
      const sessionId = "f3333333-0000-4000-8000-000000000002";
      const dir = await makeSession(sessionId, "{ broken json");

      const res = await v1Publish(v1PublishReq(sessionId));
      await assertUnknownSession(res);
      expect(fetchSpy).not.toHaveBeenCalled();
      await expect(fs.stat(path.join(dir, ".forge-published"))).rejects.toThrow();
      expect(mReleaseUsage).toHaveBeenCalledWith("res-1");
    });

    it("a valid owned record still reaches the GitHub create (no over-rejection)", async () => {
      const sessionId = "f3333333-0000-4000-8000-000000000003";
      await makeSession(sessionId, JSON.stringify({ userId: "user-1", projectName: "demo", createdAt: new Date().toISOString() }));
      fetchSpy.mockRejectedValue(new Error("stop"));

      await v1Publish(v1PublishReq(sessionId));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});
