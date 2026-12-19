import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import * as fs from "fs/promises";
import * as path from "path";

/**
 * Route-level contract for the publish 500 bodies (both
 * `POST /api/publish` and `POST /api/v1/publish`):
 *   - git stderr, temp-dir paths and remote URLs never reach the client;
 *     the body carries a fixed reason sentence or the generic sentence with
 *     a reference id;
 *   - the full secret-scrubbed stderr is logged server-side; only the
 *     generic answer carries a reference id, and it is the same id the
 *     response carries (known cases are logged without one);
 *   - every status code is pinned so the change cannot shift them.
 *
 * Both routes read FORGE_TEMP_DIR at module load; set FORGE_TEMP_DIR to
 * override the default /tmp/project-forge.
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

// subprocess is mocked so tests never spawn real git processes.
vi.mock("@/lib/subprocess", () => ({
  runCommand: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
}));

import { prisma, validateApiToken, reserveUsage, GITHUB_REPO_CREATE_TIMEOUT_MS, GIT_COMMAND_TIMEOUT_MS, GIT_PUSH_TIMEOUT_MS } from "@/lib/db";
import { getServerSession } from "next-auth";
import { POST as legacyPublish } from "@/app/api/publish/route";
import { POST as v1Publish } from "@/app/api/v1/publish/route";
import { encryptGithubPat } from "@/lib/github-pat";
import { encryptGithubPatV1 } from "../helpers/github-pat-v1";
import { runCommand } from "@/lib/subprocess";

const mSession = vi.mocked(getServerSession);
const mFindUnique = vi.mocked(prisma.user.findUnique);
const mValidateToken = vi.mocked(validateApiToken);
const mReserveUsage = vi.mocked(reserveUsage);

const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? "/tmp/project-forge";

const GENERIC = /^An internal error occurred\. Reference: [0-9a-f]{8}$/;

// A throw that matches no known case: the client must see the generic
// sentence only, the log must keep the detail.
const UNKNOWN_THROWABLE =
  "fatal: bogus internal state while exporting /tmp/project-forge/abc123/repo " +
  "to https://github.com/owner/repo.git with token gho_RouteSecret123";

// git's real push rejection for a missing `workflow` OAuth scope.
const WORKFLOW_STDERR = [
  "git exited with code 1",
  "Stdout: ",
  "Stderr: To https://github.com/owner/repo.git",
  " ! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)",
  "error: failed to push some refs to 'https://github.com/owner/repo.git'",
].join("\n");

function req(url: string, body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function v1Req(body: unknown, apiKey = "pf_test"): NextRequest {
  return req("http://test/api/v1/publish", body, { "X-API-Key": apiKey });
}

function legacyReq(body: unknown): NextRequest {
  return req("http://test/api/publish", body);
}

function tokenRecord(githubPat: string | null) {
  return {
    id: "tok-1",
    token: "pf_test",
    userId: "user-1",
    user: { id: "user-1", email: "u@test.com", githubPat },
  };
}

const createdDirs: string[] = [];

/** Session dir with a fresh, owned, unexpired .forge-meta.json. */
async function setupSession(sessionId: string, meta: Record<string, unknown> = {}): Promise<string> {
  const dir = path.join(TEMP_ROOT, sessionId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, ".forge-meta.json"),
    JSON.stringify({
      userId: "user-1",
      projectName: "demo",
      createdAt: new Date().toISOString(),
      ...meta,
    }),
  );
  createdDirs.push(dir);
  return dir;
}

let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  mSession.mockResolvedValue({ user: { id: "user-1" } } as never);
  mFindUnique.mockResolvedValue({ id: "user-1", githubPat: "ghp_userPatForTests" } as never);
  mValidateToken.mockResolvedValue(tokenRecord("ghp_userPatForTests") as never);
  mReserveUsage.mockResolvedValue({ allowed: true, reservationId: "res-1" } as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of createdDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function loggedBlob(): { prefix: string; blob: string } {
  expect(logSpy).toHaveBeenCalledTimes(1);
  const [prefix, blob] = logSpy.mock.calls[0] as [unknown, unknown];
  return { prefix: String(prefix), blob: String(blob) };
}

/** Assert the body leaked nothing of the raw stderr. */
function expectNoInternals(text: string): void {
  expect(text).not.toContain("/tmp/project-forge/abc123/repo");
  expect(text).not.toContain("github.com/owner/repo.git");
  expect(text).not.toContain("gho_RouteSecret123");
  expect(text).not.toContain("bogus internal state");
}

describe("POST /api/publish (legacy): status codes pinned", () => {
  it("400 when sessionId or projectName is missing", async () => {
    expect((await legacyPublish(legacyReq({}))).status).toBe(400);
  });

  it("400 for a non-UUID sessionId", async () => {
    const res = await legacyPublish(legacyReq({ sessionId: "../../etc", projectName: "demo" }));
    expect(res.status).toBe(400);
  });

  it("401 without a session", async () => {
    mSession.mockResolvedValue(null as never);
    const res = await legacyPublish(legacyReq({ sessionId: "a1111111-0000-4000-8000-000000000001", projectName: "demo" }));
    expect(res.status).toBe(401);
  });

  it("400 when the user has no GitHub PAT", async () => {
    mFindUnique.mockResolvedValue({ id: "user-1", githubPat: null } as never);
    const res = await legacyPublish(legacyReq({ sessionId: "a1111111-0000-4000-8000-000000000002", projectName: "demo" }));
    expect(res.status).toBe(400);
  });

  it("404 when the session dir does not exist", async () => {
    const res = await legacyPublish(legacyReq({ sessionId: "a1111111-0000-4000-8000-000000000003", projectName: "demo" }));
    expect(res.status).toBe(404);
  });

  it("404 when the session belongs to another user (IDOR guard)", async () => {
    await setupSession("a1111111-0000-4000-8000-000000000004", { userId: "user-2" });
    const res = await legacyPublish(legacyReq({ sessionId: "a1111111-0000-4000-8000-000000000004", projectName: "demo" }));
    expect(res.status).toBe(404);
  });

  it("404 when the session is expired", async () => {
    const createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await setupSession("a1111111-0000-4000-8000-000000000005", { createdAt });
    const res = await legacyPublish(legacyReq({ sessionId: "a1111111-0000-4000-8000-000000000005", projectName: "demo" }));
    expect(res.status).toBe(404);
  });

  it("500 with the generic sentence: no stderr, path, URL or token in the body", async () => {
    const sessionId = "a1111111-0000-4000-8000-000000000006";
    await setupSession(sessionId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(UNKNOWN_THROWABLE));
    try {
      const res = await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe("Publish failed");
      expect(body.details).toMatch(GENERIC);
      expectNoInternals(JSON.stringify(body));

      // The reference id in the body is the one that was logged, and the log
      // kept the full detail with the token scrubbed.
      const ref = body.details.match(/Reference: ([0-9a-f]{8})$/)[1];
      const { prefix, blob } = loggedBlob();
      expect(prefix).toBe(`[${ref}] Publish failed:`);
      expect(blob).toContain("/tmp/project-forge/abc123/repo");
      expect(blob).toContain("https://github.com/owner/repo.git");
      expect(blob).not.toContain("gho_RouteSecret123");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("500 with the fixed workflow-scope sentence for a scope rejection", async () => {
    const sessionId = "a1111111-0000-4000-8000-000000000007";
    await setupSession(sessionId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(WORKFLOW_STDERR));
    try {
      const res = await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe("Publish failed");
      expect(body.details).toMatch(/lacks the workflow scope/i);
      expect(body.details).not.toContain("github.com");
      // Known case: logged without a reference id (only the generic answer
      // carries one, and a logged id the client never sees would be noise).
      expect(loggedBlob().prefix).toBe("Publish failed:");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("POST /api/publish (legacy): encrypted githubPat", () => {
  const PLAIN = "ghp_sessionPublishEncrypted";

  it("calls GitHub with the decrypted token", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "session-publish-test-secret");
    const sessionId = "a1111111-0000-4000-8000-000000000008";
    await setupSession(sessionId);
    mFindUnique.mockResolvedValue({ id: "user-1", githubPat: encryptGithubPat(PLAIN, "user-1") } as never);
    // Stop at the first GitHub call: the header it carries is what counts.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("stop"));
    try {
      await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect((init.headers as Record<string, string>).Authorization).toBe(`token ${PLAIN}`);
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("400 not connected when the stored token no longer decrypts", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "session-publish-test-secret");
    const sessionId = "a1111111-0000-4000-8000-000000000009";
    await setupSession(sessionId);
    mFindUnique.mockResolvedValue({
      id: "user-1",
      githubPat: encryptGithubPat(PLAIN, "user-1", { NEXTAUTH_SECRET: "the-previous-secret" }),
    } as never);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const res = await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/GitHub not connected/);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("POST /api/publish (legacy): git calls", () => {
  it("every git call runs with hooks and fsmonitor off, commit and push with --no-verify", async () => {
    const sessionId = "a1111111-0000-4000-8000-000000000010";
    await setupSession(sessionId);
    const repo = {
      html_url: "https://github.com/u/demo",
      clone_url: "https://github.com/u/demo.git",
      default_branch: "main",
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify(repo), { status: 201 }));
    try {
      const res = await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      expect(res.status).toBe(200);
    } finally {
      fetchSpy.mockRestore();
    }
    const calls = vi.mocked(runCommand).mock.calls as unknown as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; timeoutMs?: number },
    ][];
    expect(calls.map(([, args]) => args[0])).toEqual([
      "init", "config", "config", "add", "commit", "push",
    ]);
    const PAT = "ghp_userPatForTests";
    for (const [, args, options] of calls) {
      const isPush = args[0] === "push";
      expect(options.env).toMatchObject({
        GIT_TERMINAL_PROMPT: "0",
        // The push adds two pairs (clear every helper, then the helper for the
        // clone URL's origin); pairs 0 and 1 stay pinned for every call.
        GIT_CONFIG_COUNT: isPush ? "4" : "2",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
        GIT_CONFIG_KEY_1: "core.fsmonitor",
        GIT_CONFIG_VALUE_1: "false",
      });
      if (args[0] === "commit" || isPush) expect(args).toContain("--no-verify");
      expect(options.timeoutMs).toBe(isPush ? GIT_PUSH_TIMEOUT_MS : GIT_COMMAND_TIMEOUT_MS);
      // The token is in no argument, in no GIT_CONFIG_* value, and in the
      // environment of the push only.
      expect(args.join(" ")).not.toContain(PAT);
      const env = (options.env ?? {}) as Record<string, string | undefined>;
      for (const [name, value] of Object.entries(env)) {
        if (name.startsWith("GIT_CONFIG_")) expect(value).not.toContain(PAT);
      }
      expect(Object.values(env).includes(PAT)).toBe(isPush);
      if (isPush) {
        expect(args).toEqual(["push", "--no-verify", "https://x-access-token@github.com/u/demo.git", "main:main"]);
        expect(env.GIT_CONFIG_KEY_2).toBe("credential.helper");
        expect(env.GIT_CONFIG_VALUE_2).toBe("");
        expect(env.GIT_CONFIG_KEY_3).toBe("credential.https://github.com.helper");
      }
    }
  });
});

describe("POST /api/v1/publish: status codes pinned", () => {
  it("401 when the X-API-Key header is missing", async () => {
    const res = await v1Publish(req("http://test/api/v1/publish", { sessionId: "b2222222-0000-4000-8000-000000000001" }));
    expect(res.status).toBe(401);
  });

  it("401 when the token does not validate", async () => {
    mValidateToken.mockResolvedValue(null as never);
    const res = await v1Publish(v1Req({ sessionId: "b2222222-0000-4000-8000-000000000002" }));
    expect(res.status).toBe(401);
  });

  it("429 when the rate limit is exhausted", async () => {
    mReserveUsage.mockResolvedValue({ allowed: false, used: 10 } as never);
    const res = await v1Publish(v1Req({ sessionId: "b2222222-0000-4000-8000-000000000003" }));
    expect(res.status).toBe(429);
  });

  it("404 when the session dir does not exist", async () => {
    const res = await v1Publish(v1Req({ sessionId: "b2222222-0000-4000-8000-000000000004" }));
    expect(res.status).toBe(404);
  });

  it("404 when the session belongs to another user", async () => {
    await setupSession("b2222222-0000-4000-8000-000000000005", { userId: "user-2" });
    const res = await v1Publish(v1Req({ sessionId: "b2222222-0000-4000-8000-000000000005" }));
    expect(res.status).toBe(404);
  });

  it("404 when the session is expired", async () => {
    const createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await setupSession("b2222222-0000-4000-8000-000000000006", { createdAt });
    const res = await v1Publish(v1Req({ sessionId: "b2222222-0000-4000-8000-000000000006" }));
    expect(res.status).toBe(404);
  });

  it("409 when the session is already published", async () => {
    const sessionId = "b2222222-0000-4000-8000-000000000007";
    const dir = await setupSession(sessionId);
    await fs.writeFile(path.join(dir, ".forge-published"), new Date().toISOString());
    const res = await v1Publish(v1Req({ sessionId }));
    expect(res.status).toBe(409);
  });

  it("400 when the user has no GitHub PAT", async () => {
    mValidateToken.mockResolvedValue(tokenRecord(null) as never);
    const sessionId = "b2222222-0000-4000-8000-000000000008";
    await setupSession(sessionId);
    const res = await v1Publish(v1Req({ sessionId }));
    expect(res.status).toBe(400);
  });

  it("500 with the generic sentence: error prefix kept, no internals, ref matches the log", async () => {
    const sessionId = "b2222222-0000-4000-8000-000000000009";
    await setupSession(sessionId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(UNKNOWN_THROWABLE));
    try {
      const res = await v1Publish(v1Req({ sessionId }));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe(`Publish failed: ${body.details}`);
      expect(body.details).toMatch(GENERIC);
      expectNoInternals(JSON.stringify(body));

      const ref = body.details.match(/Reference: ([0-9a-f]{8})$/)[1];
      const { prefix, blob } = loggedBlob();
      expect(prefix).toBe(`[${ref}] Publish failed:`);
      expect(blob).toContain("/tmp/project-forge/abc123/repo");
      expect(blob).not.toContain("gho_RouteSecret123");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("500 with the fixed workflow-scope sentence for a scope rejection", async () => {
    const sessionId = "b2222222-0000-4000-8000-00000000000a";
    await setupSession(sessionId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(WORKFLOW_STDERR));
    try {
      const res = await v1Publish(v1Req({ sessionId }));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toMatch(/^Publish failed: .*workflow scope/i);
      expect(body.details).toMatch(/lacks the workflow scope/i);
      expect(body.details).not.toContain("github.com");
      // Known case: logged without a reference id.
      expect(loggedBlob().prefix).toBe("Publish failed:");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("500 with the credentials sentence and a scrubbed log for an auth failure", async () => {
    const sessionId = "b2222222-0000-4000-8000-00000000000b";
    await setupSession(sessionId);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("fatal: Authentication failed for https://x-access-token:ghp_RouteSecret456@github.com/owner/repo.git"));
    try {
      const res = await v1Publish(v1Req({ sessionId }));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.details).toMatch(/rejected the credentials/i);
      expect(body.details).not.toContain("ghp_RouteSecret456");
      const { blob } = loggedBlob();
      expect(blob).toContain("https://***@");
      expect(blob).not.toContain("ghp_RouteSecret456");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("POST /api/publish (legacy): repo-create call is bounded", () => {
  const TIMEOUT_SENTENCE = "GitHub did not answer in time. Publish again in a few minutes.";

  it("passes AbortSignal.timeout(GITHUB_REPO_CREATE_TIMEOUT_MS) to the repo-create fetch", async () => {
    const sessionId = "a1111111-0000-4000-8000-0000000000a1";
    await setupSession(sessionId);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 500 }));
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.github.com/user/repos");
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(timeoutSpy).toHaveBeenCalledWith(GITHUB_REPO_CREATE_TIMEOUT_MS);
      expect(init.signal).toBe(timeoutSpy.mock.results[0].value);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("500 with the timeout sentence (not the generic one) and the temp dir removed", async () => {
    const sessionId = "a1111111-0000-4000-8000-0000000000a2";
    const dir = await setupSession(sessionId);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    );
    const res = await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.details).toBe(TIMEOUT_SENTENCE);
    expect(body.details).not.toMatch(GENERIC);
    await expect(fs.stat(dir)).rejects.toThrow();
  });
});

describe("publish with a GitHub token in the retired v1 form", () => {
  const SECRET = "retired-v1-publish-test-secret";

  it("POST /api/publish answers 400 not connected and makes no request to GitHub", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    const sessionId = "a1111111-0000-4000-8000-000000000020";
    await setupSession(sessionId);
    mFindUnique.mockResolvedValue({
      id: "user-1",
      githubPat: encryptGithubPatV1("ghp_retiredV1Token", { NEXTAUTH_SECRET: SECRET }),
    } as never);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const res = await legacyPublish(legacyReq({ sessionId, projectName: "demo" }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/GitHub not connected/);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vi.mocked(runCommand)).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("POST /api/v1/publish answers 400 PAT not configured and makes no request to GitHub", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    const sessionId = "b2222222-0000-4000-8000-000000000020";
    await setupSession(sessionId);
    mValidateToken.mockResolvedValue(
      tokenRecord(encryptGithubPatV1("ghp_retiredV1Token", { NEXTAUTH_SECRET: SECRET })) as never,
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const res = await v1Publish(v1Req({ sessionId }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/GitHub PAT not configured/);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vi.mocked(runCommand)).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
