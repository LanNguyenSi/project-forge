import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { WRAPPED_KEY, WRAPPED_ROW, WRAPPED_V2 } from "../helpers/github-pat-v1";

/**
 * A stored GitHub token belongs to the row it was written to. Everything here
 * runs against a real SQLite file built from the committed migrations: every
 * writer (web sign-in as create, claim and update, the broker as create and
 * update, the dashboard PAT save) stores a v2 value that reads back through
 * readGithubPat for the row's own id, and a value copied from one user's row
 * into another's makes that user "GitHub not connected" on the routes that
 * read it.
 */

const SECRET = "test-secret-for-row-binding";
const ROOT = path.join(__dirname, "..", "..");

// The user the next getServerSession() call answers for.
const current = vi.hoisted(() => ({ userId: null as string | null }));

vi.mock("next-auth", async () => {
  const actual = await vi.importActual<typeof import("next-auth")>("next-auth");
  return {
    ...actual,
    getServerSession: async () => (current.userId ? { user: { id: current.userId }, authAt: Date.now() } : null),
  };
});

let tmpDir: string;
let db: PrismaClient;
let authOptions: typeof import("@/lib/auth").authOptions;
let readGithubPat: typeof import("@/lib/github-pat").readGithubPat;
let decryptGithubPat: typeof import("@/lib/github-pat").decryptGithubPat;
let dashboardGET: typeof import("@/app/api/dashboard/route").GET;
let patGET: typeof import("@/app/api/dashboard/pat/route").GET;
let patPOST: typeof import("@/app/api/dashboard/pat/route").POST;
let brokerPOST: typeof import("@/app/api/auth/register-from-project-pilot/route").POST;

const fetchMock = vi.fn();

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), "pf-github-pat-binding-"));
  const url = `file:${path.join(tmpDir, "binding.db")}`;
  execFileSync(path.join(ROOT, "node_modules", ".bin", "prisma"), ["migrate", "deploy"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  process.env.DATABASE_URL = url;
  process.env.NEXTAUTH_SECRET = SECRET;
  delete process.env.GITHUB_PAT_ENCRYPTION_KEY;
  delete process.env.API_TOKEN_HASH_SECRET;
  delete process.env.NEXTAUTH_URL;
  // The modules read DATABASE_URL when they are first imported.
  ({ prisma: db } = await import("@/lib/db"));
  ({ authOptions } = await import("@/lib/auth"));
  ({ readGithubPat, decryptGithubPat } = await import("@/lib/github-pat"));
  ({ GET: dashboardGET } = await import("@/app/api/dashboard/route"));
  ({ GET: patGET, POST: patPOST } = await import("@/app/api/dashboard/pat/route"));
  ({ POST: brokerPOST } = await import("@/app/api/auth/register-from-project-pilot/route"));
}, 60_000);

afterAll(async () => {
  await db.$disconnect();
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  current.userId = null;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  await db.apiToken.deleteMany();
  await db.user.deleteMany();
  return () => vi.unstubAllEnvs();
});

function githubListsVerified(email: string) {
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify([{ email, primary: true, verified: true }]), { status: 200 }),
  );
}

async function webSignIn(opts: { githubId: string; email: string; accessToken: string }) {
  githubListsVerified(opts.email);
  const user = { id: opts.githubId, email: opts.email };
  const result = await authOptions.callbacks!.signIn!({
    user: user as never,
    account: {
      provider: "github",
      type: "oauth",
      providerAccountId: opts.githubId,
      access_token: opts.accessToken,
    } as never,
    profile: { login: "owner" } as never,
  });
  return { result, user };
}

async function brokerCall(opts: { githubId: number; login: string; email: string; accessToken: string }) {
  fetchMock.mockImplementation(async (url: unknown) => {
    if (String(url) === "https://api.github.com/user/emails") {
      return new Response(JSON.stringify([{ email: opts.email, primary: true, verified: true }]), { status: 200 });
    }
    return new Response(
      JSON.stringify({ id: opts.githubId, login: opts.login, name: null, avatar_url: "", email: opts.email }),
      { status: 200 },
    );
  });
  const res = await brokerPOST(
    new NextRequest("http://localhost/api/auth/register-from-project-pilot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ githubAccessToken: opts.accessToken }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { userId?: string } };
}

/** What the routes read: the row as stored, through readGithubPat for that row. */
async function tokenOf(id: string): Promise<string | null> {
  const row = await db.user.findUniqueOrThrow({ where: { id } });
  return readGithubPat(row, db);
}

async function storedOf(id: string): Promise<string | null> {
  return (await db.user.findUniqueOrThrow({ where: { id } })).githubPat;
}

async function expectBoundTo(id: string, token: string) {
  const stored = await storedOf(id);
  expect(stored).toMatch(/^v2:/);
  expect(stored).not.toContain(token);
  expect(decryptGithubPat(stored, id)).toBe(token);
  expect(decryptGithubPat(stored, `not-${id}`)).toBeNull();
  expect(await tokenOf(id)).toBe(token);
}

describe("every writer binds the token to the row it writes", () => {
  it("web sign-in, new row: the token reads back with the new row's id", async () => {
    const { result, user } = await webSignIn({ githubId: "1001", email: "new@example.com", accessToken: "gho_created" });

    expect(result).toBe(true);
    await expectBoundTo(user.id, "gho_created");
    expect(await db.user.count()).toBe(1);
  });

  it("web sign-in, claim of a legacy row: the token reads back with that row's id", async () => {
    const legacy = await db.user.create({ data: { email: "legacy@example.com", githubPat: "gho_planted" } });

    const { result } = await webSignIn({ githubId: "1002", email: "legacy@example.com", accessToken: "gho_claimed" });

    expect(result).toBe(true);
    await expectBoundTo(legacy.id, "gho_claimed");
  });

  it("web sign-in, existing identity: the refreshed token reads back with that row's id", async () => {
    const first = await webSignIn({ githubId: "1003", email: "again@example.com", accessToken: "gho_first" });
    await expectBoundTo(first.user.id, "gho_first");

    const second = await webSignIn({ githubId: "1003", email: "again@example.com", accessToken: "gho_second" });

    expect(second.user.id).toBe(first.user.id);
    await expectBoundTo(first.user.id, "gho_second");
  });

  it("broker, new row: the token reads back with the new row's id", async () => {
    const { status, body } = await brokerCall({
      githubId: 2001,
      login: "broker",
      email: "broker@example.com",
      accessToken: "gho_broker_new",
    });

    expect(status).toBe(200);
    await expectBoundTo(body.userId!, "gho_broker_new");
  });

  it("broker, existing identity: the refreshed token reads back with that row's id", async () => {
    const first = await brokerCall({ githubId: 2002, login: "broker", email: "b2@example.com", accessToken: "gho_one" });
    const second = await brokerCall({ githubId: 2002, login: "broker", email: "b2@example.com", accessToken: "gho_two" });

    expect(second.body.userId).toBe(first.body.userId);
    await expectBoundTo(first.body.userId!, "gho_two");
  });

  it("dashboard PAT save: the token reads back with the session user's id", async () => {
    const row = await db.user.create({ data: { email: "pat@example.com", passwordHash: "hash" } });
    current.userId = row.id;

    const res = await patPOST(
      new NextRequest("http://localhost/api/dashboard/pat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubPat: "ghp_saved" }),
      }),
    );

    expect(res.status).toBe(200);
    await expectBoundTo(row.id, "ghp_saved");
  });

  it("a create that cannot encrypt leaves no row behind (no key configured)", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "");
    vi.stubEnv("GITHUB_PAT_ENCRYPTION_KEY", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        webSignIn({ githubId: "1004", email: "nokey@example.com", accessToken: "gho_never" }),
      ).rejects.toThrow(/GITHUB_PAT_ENCRYPTION_KEY/);
      expect(await db.user.count()).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("a value copied into another user's row", () => {
  async function twoUsers() {
    const a = await webSignIn({ githubId: "3001", email: "a@example.com", accessToken: "gho_tokenOfA" });
    const b = await db.user.create({ data: { email: "b@example.com", passwordHash: "hash" } });
    expect(await tokenOf(a.user.id)).toBe("gho_tokenOfA");
    // Anyone who can write the database file does exactly this.
    await db.user.update({ where: { id: b.id }, data: { githubPat: await storedOf(a.user.id) } });
    return { a: a.user.id, b: b.id };
  }

  it("GET /api/dashboard: B is not connected, A still is", async () => {
    const { a, b } = await twoUsers();

    current.userId = b;
    const asB = await (await dashboardGET()).json();
    expect(asB.user.githubPatConnected).toBe(false);

    current.userId = a;
    const asA = await (await dashboardGET()).json();
    expect(asA.user.githubPatConnected).toBe(true);
  });

  it("GET /api/dashboard/pat: B is not connected and nothing is written to B's row", async () => {
    const { a, b } = await twoUsers();
    const copied = await storedOf(b);
    expect(copied).toBe(await storedOf(a));

    current.userId = b;
    const res = await patGET();
    const text = await res.text();

    expect(JSON.parse(text)).toEqual({ ok: true, connected: false, kind: null });
    expect(text).not.toMatch(/gho_|v[12]:/);
    expect(await storedOf(b)).toBe(copied);
  });
});

describe("a value a rollback wrapped (v1 of a v2 value) is no longer read", () => {
  const env = () => vi.stubEnv("GITHUB_PAT_ENCRYPTION_KEY", WRAPPED_KEY);

  it("reads as not connected in its own row, and the row is not rewritten", async () => {
    env();
    const row = await db.user.create({
      data: { id: WRAPPED_ROW, email: "wrapped@example.com", githubId: "2100", githubPat: WRAPPED_V2 },
    });

    current.userId = row.id;
    expect((await (await dashboardGET()).json()).user.githubPatConnected).toBe(false);
    expect(await patGET().then((r) => r.json())).toEqual({ ok: true, connected: false, kind: null });
    expect(await storedOf(row.id)).toBe(WRAPPED_V2);
  });

  it("reads as not connected in another row, and the row is not rewritten", async () => {
    env();
    const other = await db.user.create({ data: { id: "user-b", email: "copied@example.com", githubPat: WRAPPED_V2 } });

    current.userId = other.id;
    expect((await (await dashboardGET()).json()).user.githubPatConnected).toBe(false);
    expect(await patGET().then((r) => r.json())).toEqual({ ok: true, connected: false, kind: null });
    expect(await storedOf(other.id)).toBe(WRAPPED_V2);
  });

  it("the broker stores the fresh OAuth token over it, as it does for a user without a readable token", async () => {
    env();
    const row = await db.user.create({
      data: { id: WRAPPED_ROW, email: "refresh@example.com", githubId: "2100", githubPat: WRAPPED_V2 },
    });

    const res = await brokerCall({ githubId: 2100, login: "refresh", email: "refresh@example.com", accessToken: "gho_refreshed" });

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(row.id);
    const stored = await storedOf(row.id);
    expect(stored).toMatch(/^v2:/);
    expect(decryptGithubPat(stored, row.id)).toBe("gho_refreshed");
  });
});
