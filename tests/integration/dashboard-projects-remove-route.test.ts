import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * DELETE /api/dashboard/projects: the signed-in user soft-deletes one of their
 * own live entries (DF-1 in specs/dashboard-projects-remove-sync/spec.md). Answers 401 without a session or on a stale
 * session, 400 without an id, 404 for an unknown or foreign id, 409 for an
 * already removed own entry, 200 { ok: true } after setting deletedAt. No row
 * changes on any error, and no request ever leaves through fetch.
 * The usageLog and user mocks apply the `where` they receive to a small
 * in-memory fixture (as in tests/integration/dashboard-projects-route.test.ts),
 * so the owner and live-state conditions are exercised, not just asserted.
 */

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

interface Row {
  id: string;
  userId: string;
  repoUrl: string | null;
  deletedAt: Date | null;
  createdAt: Date;
}

interface UserRow {
  id: string;
  sessionsValidAfter: Date | null;
}

const rows: Row[] = [];
const users: UserRow[] = [];

/** Applies a plain { id?, userId?, repoUrl?, deletedAt? } where to a row. */
function matchesWhere(r: Row, where: Record<string, unknown>): boolean {
  if ("id" in where && r.id !== where.id) return false;
  if ("userId" in where && r.userId !== where.userId) return false;
  if ("repoUrl" in where) {
    const cond = where.repoUrl as { not: unknown };
    if (cond.not === null && r.repoUrl === null) return false;
  }
  if ("deletedAt" in where && where.deletedAt === null && r.deletedAt !== null) return false;
  return true;
}

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    prisma: {
      usageLog: {
        findMany: vi.fn(async (args: { where: never; take: number }) =>
          rows
            .filter((r) => matchesWhere(r, args.where))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .slice(0, args.take),
        ),
        count: vi.fn(async (args: { where: never }) =>
          rows.filter((r) => matchesWhere(r, args.where)).length,
        ),
        findFirst: vi.fn(async (args: { where: never }) => {
          const hit = rows.find((r) => matchesWhere(r, args.where));
          return hit ? { ...hit } : null;
        }),
        updateMany: vi.fn(async (args: { where: never; data: { deletedAt: Date | null } }) => {
          const hits = rows.filter((r) => matchesWhere(r, args.where));
          for (const r of hits) r.deletedAt = args.data.deletedAt;
          return { count: hits.length };
        }),
      },
      user: {
        findUnique: vi.fn(async (args: { where: { id: string } }) =>
          users.find((u) => u.id === args.where.id) ?? null,
        ),
      },
    },
  };
});

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/db";
import { DELETE, GET } from "@/app/api/dashboard/projects/route";

const mGetSession = vi.mocked(getServerSession);
const mFindUnique = vi.mocked(prisma.user.findUnique);
const mFindFirst = vi.mocked(prisma.usageLog.findFirst);
const mUpdateMany = vi.mocked(prisma.usageLog.updateMany);
const fetchSpy = vi.spyOn(globalThis, "fetch");

function req(query = ""): NextRequest {
  return new NextRequest(`http://localhost/api/dashboard/projects${query}`, { method: "DELETE" });
}

function row(id: string, userId: string, over: Partial<Row> = {}, day = 1): Row {
  return {
    id,
    userId,
    repoUrl: `https://github.com/${userId}/${id}`,
    deletedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, day)),
    ...over,
  };
}

/** authAt after the cutoff keeps a session fresh; none is never stale. */
function session(authAt?: number) {
  return { user: { id: "user-1", email: "a@test.com" }, authAt } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
  users.length = 0;
  users.push({ id: "user-1", sessionsValidAfter: null });
  mGetSession.mockResolvedValue(session(Date.UTC(2026, 0, 5)));
});

describe("DELETE /api/dashboard/projects", () => {
  it("401 without a session, no lookup and no write", async () => {
    rows.push(row("own", "user-1"));
    mGetSession.mockResolvedValue(null);
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Unauthorized" });
    expect(mFindUnique).not.toHaveBeenCalled();
    expect(mFindFirst).not.toHaveBeenCalled();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("401 when the session has no user id, before any user read", async () => {
    mGetSession.mockResolvedValue({ user: {} } as never);
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(401);
    expect(mFindUnique).not.toHaveBeenCalled();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("401 for a stale session, checked before the id is looked up", async () => {
    rows.push(row("own", "user-1"));
    users.length = 0;
    users.push({ id: "user-1", sessionsValidAfter: new Date(Date.UTC(2026, 0, 2)) });
    mGetSession.mockResolvedValue(session(Date.UTC(2026, 0, 1)));
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Unauthorized" });
    expect(mFindFirst).not.toHaveBeenCalled();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("401 when the user row behind the session is gone", async () => {
    rows.push(row("own", "user-1"));
    users.length = 0;
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(401);
    expect(mFindFirst).not.toHaveBeenCalled();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("400 without an id, no lookup and no write", async () => {
    rows.push(row("own", "user-1"));
    const res = await DELETE(req());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "Missing id parameter" });
    expect(mFindFirst).not.toHaveBeenCalled();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("404 for an unknown id, no write", async () => {
    rows.push(row("own", "user-1"));
    const res = await DELETE(req("?id=no-such-row"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "Project not found" });
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("404 for another user's id, no write and no change to that row", async () => {
    rows.push(row("foreign", "user-2"));
    const res = await DELETE(req("?id=foreign"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "Project not found" });
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("409 for an own entry that is already removed, no write and no re-stamp", async () => {
    const stamp = new Date(Date.UTC(2026, 0, 2));
    rows.push(row("gone", "user-1", { deletedAt: stamp }));
    const res = await DELETE(req("?id=gone"));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "Already deleted" });
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBe(stamp);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("200 for an own live entry: only deletedAt is set and the GET stops listing it", async () => {
    rows.push(row("own", "user-1"));
    const before = await (await GET(req())).json();
    expect(before.projects.map((p: { id: string }) => p.id)).toEqual(["own"]);

    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect(rows[0].deletedAt).toBeInstanceOf(Date);
    expect(rows[0].repoUrl).toBe("https://github.com/user-1/own");
    expect(rows[0].id).toBe("own");
    expect(rows[0].userId).toBe("user-1");

    const writeArgs = mUpdateMany.mock.calls[0][0];
    expect(writeArgs.where).toEqual({ id: "own", userId: "user-1", deletedAt: null });
    expect(writeArgs.data.deletedAt).toBeInstanceOf(Date);

    const after = await (await GET(req())).json();
    expect(after.projects).toEqual([]);
    expect(after.total).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("leaves the row list and the other user's rows alone for the errors above", async () => {
    rows.push(row("own", "user-1"), row("foreign", "user-2"));
    mGetSession.mockResolvedValue(null);
    await DELETE(req("?id=own"));
    mGetSession.mockResolvedValue(session(Date.UTC(2026, 0, 5)));
    await DELETE(req("?id=no-such-row"));
    await DELETE(req("?id=foreign"));
    for (const r of rows) expect(r.deletedAt).toBeNull();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers 409 and does not re-stamp when a concurrent removal lands between lookup and write", async () => {
    rows.push(row("own", "user-1"));
    const concurrentStamp = new Date(Date.UTC(2026, 0, 3));
    const looseFindFirst = mFindFirst as unknown as ReturnType<typeof vi.fn>;
    const lookup = looseFindFirst.getMockImplementation() as (args: unknown) => Promise<unknown>;
    looseFindFirst.mockImplementationOnce(async (args: unknown) => {
      const found = await lookup(args);
      rows[0].deletedAt = concurrentStamp;
      return found;
    });
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(409);
    expect(rows[0].deletedAt).toBe(concurrentStamp);
    expect(mUpdateMany).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("200 for a user with a cutoff and a session issued after it", async () => {
    rows.push(row("own", "user-1"));
    users.length = 0;
    users.push({ id: "user-1", sessionsValidAfter: new Date(Date.UTC(2026, 0, 2)) });
    mGetSession.mockResolvedValue(session(Date.UTC(2026, 0, 3)));
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(rows[0].deletedAt).toBeInstanceOf(Date);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("401 for a user with a cutoff and a session without authAt, no write", async () => {
    rows.push(row("own", "user-1"));
    users.length = 0;
    users.push({ id: "user-1", sessionsValidAfter: new Date(Date.UTC(2026, 0, 2)) });
    mGetSession.mockResolvedValue(session(undefined));
    const res = await DELETE(req("?id=own"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Unauthorized" });
    expect(mFindFirst).not.toHaveBeenCalled();
    expect(mUpdateMany).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
